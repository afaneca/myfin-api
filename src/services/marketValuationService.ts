import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import Logger from '../utils/Logger.js';
import type { TransactionFlowData } from '../utils/ROICalculator.js';
import type { ExistingValuation, ValuationSource } from '../utils/cashValuation.js';
import { type MarketValuationMonth, calculateMarketValuation } from '../utils/marketValuation.js';
import InvestAssetService, { type ComputedValuationMonth } from './investAssetService.js';
import {
  MarketDataError,
  type MarketQuote,
  getQuote,
  isMarketDataEnabled,
  searchSymbols,
} from './marketData/index.js';
import MarketPriceService from './marketPriceService.js';

/** Asset types whose value can follow a market price. */
export const PRICE_ELIGIBLE_TYPES: ReadonlyArray<string> = [
  MYFIN.INVEST.ASSET_TYPE.ETF,
  MYFIN.INVEST.ASSET_TYPE.STOCKS,
  MYFIN.INVEST.ASSET_TYPE.CRYPTO,
  MYFIN.INVEST.ASSET_TYPE.INDEX_FUNDS,
  MYFIN.INVEST.ASSET_TYPE.INVESTMENT_FUNDS,
];

export const isPriceEligibleType = (type: string | null | undefined) =>
  PRICE_ELIGIBLE_TYPES.includes(type ?? '');

/** A price older than this is shown as not updated. */
const STALE_AFTER_SECONDS = 3 * 86_400;
/** Pause between symbols in the nightly sync, to stay well below the provider's limits. */
const SYNC_PAUSE_MS = 1_000;

const monthIndex = (year: number, month: number) => year * 12 + month;
const timestampDate = (timestamp: bigint | number) =>
  new Date(Number(timestamp) * 1000).toISOString().slice(0, 10);

export interface MarketValuationPreview {
  asset_id: bigint;
  symbol: string;
  currency: string;
  first_month: number | null;
  first_year: number | null;
  months: MarketValuationMonth[];
  add_count: number;
  replace_count: number;
  keep_count: number;
  missing_count: number;
  typed_count: number;
  current_value: number | null;
  /** Splits while the asset was held: the units recorded may need checking. */
  splits: Array<{ date: string; numerator: number; denominator: number }>;
}

const toMarketError = (err: unknown) => {
  if (err instanceof MarketDataError) {
    return err.kind === 'not_found'
      ? APIError.notFound('The market data provider does not know this symbol.', 'symbol_not_found')
      : APIError.badRequest(
          'The market data provider is not answering. Try again later.',
          'provider_unavailable'
        );
  }
  return err;
};

const assertEnabled = () => {
  if (!isMarketDataEnabled()) {
    throw APIError.notAcceptable('Market prices are turned off on this server.', 'market_disabled');
  }
};

const getMainCurrency = async (userId: bigint, dbClient = prisma) =>
  (
    await dbClient.users.findUnique({
      where: { user_id: userId },
      select: { currency: true },
    })
  )?.currency ?? 'EUR';

const search = async (query: string) => {
  assertEnabled();
  try {
    return await searchSymbols(query);
  } catch (err) {
    throw toMarketError(err);
  }
};

/** The latest price of a symbol and whether it is in the user's main currency. */
const getQuoteForUser = async (userId: bigint, symbol: string) => {
  assertEnabled();
  let quote: MarketQuote;
  try {
    quote = await getQuote(symbol);
  } catch (err) {
    throw toMarketError(err);
  }
  const mainCurrency = await getMainCurrency(userId);
  return {
    ...quote,
    main_currency: mainCurrency,
    currency_matches: quote.currency.toUpperCase() === mainCurrency.toUpperCase(),
  };
};

/**
 * Checks a symbol before an asset is linked to it: market prices are on, the asset type can follow
 * a price, and the symbol is priced in the user's main currency. Returns the quote.
 */
const validateLink = async (userId: bigint, symbol: string, type: string) => {
  assertEnabled();
  if (!isPriceEligibleType(type)) {
    throw APIError.notAcceptable(
      'Only ETFs, stocks, crypto, index funds and investment funds can follow a market price.',
      'type_not_eligible'
    );
  }
  const quote = await getQuoteForUser(userId, symbol);
  if (!quote.currency_matches) {
    throw APIError.notAcceptable(
      `This listing is priced in ${quote.currency}, and your currency is ${quote.main_currency}.`,
      'currency_mismatch'
    );
  }
  return quote;
};

/** The asset columns to save when an asset is linked to a symbol. */
const getLinkData = (
  quote: MarketQuote,
  previous: { price_symbol?: string | null; price_linked_at?: bigint | null } | null
) => {
  const now = DateTimeUtils.getCurrentUnixTimestamp();
  const sameSymbol = previous?.price_symbol === quote.symbol;
  return {
    price_symbol: quote.symbol,
    price_currency: quote.currency,
    price_status: 'ok',
    price_synced_at: now,
    price_linked_at: sameSymbol && previous?.price_linked_at ? previous.price_linked_at : now,
  };
};

/**
 * The market link columns to save. An asset that already follows the same symbol keeps its link
 * without asking the provider again, so it can still be edited while the provider is down or
 * market prices are turned off. `relinked` says whether prices must be fetched for it.
 */
const resolveLink = async (
  userId: bigint,
  input: { valuation_mode?: string; price_symbol?: string | null; type: string },
  previous: {
    valuation_mode?: string | null;
    price_symbol?: string | null;
    price_linked_at?: bigint | null;
  } | null
) => {
  if (input.valuation_mode !== 'price') return { relinked: false, data: {} };
  const symbol = input.price_symbol || previous?.price_symbol;
  if (!symbol) {
    throw APIError.badRequest('Pick a market symbol for this asset.', 'symbol_required');
  }
  if (previous?.valuation_mode === 'price' && previous.price_symbol === symbol) {
    if (!isPriceEligibleType(input.type)) {
      throw APIError.notAcceptable(
        'Only ETFs, stocks, crypto, index funds and investment funds can follow a market price.',
        'type_not_eligible'
      );
    }
    return { relinked: false, data: {} };
  }
  const quote = await validateLink(userId, symbol, input.type);
  return { relinked: true, data: getLinkData(quote, previous) };
};

const getValuationData = async (assetId: bigint, dbClient = prisma) => {
  const transactions = (
    await InvestAssetService.getAllTransactionsForAssetBetweenDates(
      assetId,
      0,
      DateTimeUtils.getCurrentUnixTimestamp() + 1,
      dbClient
    )
  ).map(
    (trx): TransactionFlowData => ({
      transaction_id: trx.transaction_id,
      asset_id: trx.invest_assets_asset_id,
      date_timestamp: trx.date_timestamp,
      trx_type: trx.type,
      total_price: trx.total_price,
      units: Number(trx.units ?? 0),
      fees_taxes_amount: trx.fees_taxes_amount,
      fees_taxes_units: Number(trx.fees_taxes_units ?? 0),
    })
  );
  const existing: ExistingValuation[] = (
    await dbClient.invest_asset_evo_snapshot.findMany({
      where: { invest_assets_asset_id: assetId },
      select: { month: true, year: true, current_value: true, valuation_source: true },
    })
  ).map((row) => ({
    month: row.month,
    year: row.year,
    current_value: Number(row.current_value),
    valuation_source: row.valuation_source as ValuationSource,
  }));
  return { transactions, existing };
};

const getPricedAsset = async (assetId: bigint, dbClient = prisma) => {
  const asset = await dbClient.invest_assets.findUnique({ where: { asset_id: assetId } });
  if (asset?.valuation_mode !== 'price' || !asset.price_symbol) return null;
  return { ...asset, main_currency: await getMainCurrency(asset.users_user_id, dbClient) };
};

/** Months from `from` to the current month, valued from the stored closes. Nothing is fetched. */
const buildMonths = async (
  assetId: bigint,
  from: { month: number; year: number } | null,
  replaceTyped: boolean,
  dbClient = prisma
) => {
  const asset = await getPricedAsset(assetId, dbClient);
  if (!asset) return null;
  const { transactions, existing } = await getValuationData(assetId, dbClient);
  const firstTimestamp = transactions[0]?.date_timestamp;
  if (firstTimestamp == null) return { asset, months: [] as MarketValuationMonth[], transactions };
  const firstMonth = DateTimeUtils.getMonthNumberFromTimestamp(Number(firstTimestamp));
  const firstYear = DateTimeUtils.getYearFromTimestamp(Number(firstTimestamp));
  const start =
    from && monthIndex(from.year, from.month) > monthIndex(firstYear, firstMonth)
      ? from
      : { month: firstMonth, year: firstYear };
  const closes = await MarketPriceService.getStoredCloses(
    asset.price_symbol,
    `${start.year}-${String(start.month).padStart(2, '0')}-01`,
    dbClient
  );
  const months = calculateMarketValuation({
    transactions,
    existing,
    closes,
    priceCurrency: asset.price_currency ?? asset.main_currency,
    mainCurrency: asset.main_currency,
    fromMonth: start.month,
    fromYear: start.year,
    toMonth: DateTimeUtils.getMonthNumberFromTimestamp(),
    toYear: DateTimeUtils.getYearFromTimestamp(),
    replaceTyped,
  });
  return { asset, months, transactions };
};

const toComputedMonths = (months: MarketValuationMonth[]): ComputedValuationMonth[] =>
  months
    .filter((month) => month.result !== 'missing' && month.computed_value != null)
    .map((month) => ({
      month: month.month,
      year: month.year,
      current_value: month.current_value,
      current_source: month.current_source,
      computed_value: month.computed_value as number,
      result: month.result as ComputedValuationMonth['result'],
      price_used: month.price,
    }));

/** Typed months keep their value, but remember the market close so both can be shown. */
const storeTypedMonthPrices = async (
  assetId: bigint,
  months: MarketValuationMonth[],
  dbClient = prisma
) => {
  for (const month of months) {
    if (month.result !== 'keep' || month.price == null) continue;
    await dbClient.invest_asset_evo_snapshot.updateMany({
      where: { invest_assets_asset_id: assetId, month: month.month, year: month.year },
      data: { price_used: month.price },
    });
  }
};

/**
 * Values a market-priced asset again from a month to the current month, from stored prices only.
 * Called after a transaction is added, edited or deleted. Does nothing for other assets.
 * Returns how many months were written.
 */
const recalculateFrom = async (
  assetId: bigint,
  fromTimestamp: bigint | number,
  dbClient = prisma
) => {
  const from = {
    month: DateTimeUtils.getMonthNumberFromTimestamp(Number(fromTimestamp)),
    year: DateTimeUtils.getYearFromTimestamp(Number(fromTimestamp)),
  };
  const built = await buildMonths(assetId, from, false, dbClient);
  if (!built || built.months.length === 0) return 0;
  await storeTypedMonthPrices(assetId, built.months, dbClient);
  return InvestAssetService.writeComputedValuation(
    assetId,
    toComputedMonths(built.months),
    { onlyChanged: true },
    dbClient
  );
};

/**
 * After a transaction change, outside the database transaction: fetches once the prices of months
 * that have none yet (e.g. a purchase dated before the stored prices), clears a split warning when
 * a transaction on or after the split was recorded, and values the months again.
 */
const afterTransactionChange = async (assetId: bigint, fromTimestamp: bigint | number) => {
  try {
    const built = await buildMonths(assetId, null, false);
    if (!built) return;
    const { asset, months, transactions } = built;
    const missing = months.filter((month) => month.result === 'missing');
    if (missing.length > 0 && isMarketDataEnabled()) {
      const first = missing[0];
      await MarketPriceService.ensureHistory(
        asset.price_symbol,
        `${first.year}-${String(first.month).padStart(2, '0')}-01`
      );
      await recalculateFrom(assetId, fromTimestamp);
    }
    if (asset.price_status === 'split') {
      const [latestSplit] = await MarketPriceService.getSplits(
        asset.price_symbol,
        timestampDate(asset.price_linked_at ?? 0)
      ).then((splits) => splits.reverse());
      if (
        latestSplit &&
        transactions.some((trx) => timestampDate(trx.date_timestamp) >= latestSplit.date)
      ) {
        await prisma.invest_assets.update({
          where: { asset_id: assetId },
          data: { price_status: 'ok' },
        });
      }
    }
  } catch (err) {
    Logger.addLog(`Market prices: couldn't update asset ${assetId}: ${String(err)}`);
  }
};

/**
 * Right after an asset is linked to a symbol: stores the prices from its first transaction and
 * values the current month. Past months are left for the user to fill in. A provider failure is
 * logged and left to the nightly job.
 */
const afterLink = async (assetId: bigint) => {
  try {
    const asset = await prisma.invest_assets.findUnique({ where: { asset_id: assetId } });
    if (asset?.valuation_mode !== 'price' || !asset.price_symbol) return;
    await ensureAssetHistory(assetId, asset.price_symbol);
    await performDatabaseRequest(
      (prismaTx) =>
        recalculateFrom(
          assetId,
          DateTimeUtils.getUnixTimestampFromDate(
            new Date(new Date().getFullYear(), new Date().getMonth(), 1)
          ),
          prismaTx
        ),
      undefined,
      { timeout: 60_000 }
    );
  } catch (err) {
    Logger.addLog(`Market prices: couldn't value asset ${assetId} after linking: ${String(err)}`);
  }
};

const getOwnedPricedAsset = async (userId: bigint, assetId: bigint, dbClient = prisma) => {
  const asset = await dbClient.invest_assets.findFirst({
    where: { users_user_id: userId, asset_id: assetId },
  });
  if (!asset) throw APIError.notAuthorized();
  if (asset.valuation_mode !== 'price' || !asset.price_symbol) {
    throw APIError.notAcceptable('This asset does not follow a market price.', 'not_price_asset');
  }
  return asset;
};

/** Makes sure the prices from the asset's first transaction are stored. */
const ensureAssetHistory = async (assetId: bigint, symbol: string) => {
  const first = await prisma.invest_transactions.findFirst({
    where: { invest_assets_asset_id: assetId },
    orderBy: { date_timestamp: 'asc' },
    select: { date_timestamp: true },
  });
  const from = first
    ? timestampDate(first.date_timestamp)
    : MarketPriceService.daysBefore(MarketPriceService.today(), 30);
  try {
    await MarketPriceService.ensureHistory(symbol, from);
  } catch (err) {
    throw toMarketError(err);
  }
};

const buildPreview = async (
  assetId: bigint,
  replaceTyped: boolean,
  dbClient = prisma
): Promise<MarketValuationPreview> => {
  const built = await buildMonths(assetId, null, replaceTyped, dbClient);
  const months = built?.months ?? [];
  const count = (result: MarketValuationMonth['result']) =>
    months.filter((month) => month.result === result).length;
  const firstTimestamp = built?.transactions[0]?.date_timestamp;
  const splits = built?.asset
    ? await MarketPriceService.getSplits(
        built.asset.price_symbol,
        firstTimestamp == null ? '9999-12-31' : timestampDate(firstTimestamp),
        dbClient
      )
    : [];
  return {
    asset_id: assetId,
    symbol: built?.asset.price_symbol ?? '',
    currency: built?.asset.price_currency ?? '',
    first_month: months[0]?.month ?? null,
    first_year: months[0]?.year ?? null,
    months,
    add_count: count('add'),
    replace_count: count('replace'),
    keep_count: count('keep'),
    missing_count: count('missing'),
    typed_count: months.filter(
      (month) => month.current_source === 'observed' || month.current_source === 'legacy'
    ).length,
    current_value: months.at(-1)?.computed_value ?? null,
    splits,
  };
};

/** The month-end values a market-priced asset gets from prices, next to what it has now. */
const getPreview = async (userId: bigint, assetId: bigint, replaceTyped = false) => {
  const asset = await getOwnedPricedAsset(userId, assetId);
  if (isMarketDataEnabled()) await ensureAssetHistory(assetId, asset.price_symbol);
  return buildPreview(assetId, replaceTyped);
};

/** Writes the months shown by the preview. Typed months are kept unless replaceTyped is set. */
const apply = async (userId: bigint, assetId: bigint, replaceTyped = false) => {
  const asset = await getOwnedPricedAsset(userId, assetId);
  if (isMarketDataEnabled()) await ensureAssetHistory(assetId, asset.price_symbol);
  return performDatabaseRequest(
    async (prismaTx) => {
      const preview = await buildPreview(assetId, replaceTyped, prismaTx);
      await storeTypedMonthPrices(assetId, preview.months, prismaTx);
      const written = await InvestAssetService.writeComputedValuation(
        assetId,
        toComputedMonths(preview.months),
        { replaceTyped },
        prismaTx
      );
      return { ...preview, months_written: written };
    },
    undefined,
    { timeout: 120_000 }
  );
};

/**
 * Drops the value the user typed for a month of a market-priced asset: the month goes back to the
 * units held × the month's close.
 */
const useMarketValue = async (userId: bigint, assetId: bigint, month: number, year: number) =>
  performDatabaseRequest(
    async (prismaTx) => {
      await getOwnedPricedAsset(userId, assetId, prismaTx);
      const updated = await prismaTx.invest_asset_evo_snapshot.updateMany({
        where: { invest_assets_asset_id: assetId, month, year },
        data: {
          valuation_source: 'auto',
          observed_units: null,
          updated_at: DateTimeUtils.getCurrentUnixTimestamp(),
        },
      });
      if (updated.count === 0) {
        throw APIError.notFound('Investment value snapshot not found.');
      }
      await recalculateFrom(
        assetId,
        DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1)),
        prismaTx
      );
    },
    undefined,
    { timeout: 60_000 }
  );

/** Hides the split warning of an asset, e.g. when the units were already right. */
const dismissSplit = async (userId: bigint, assetId: bigint) => {
  await getOwnedPricedAsset(userId, assetId);
  await prisma.invest_assets.update({
    where: { asset_id: assetId },
    data: { price_status: 'ok' },
  });
};

/** The latest split behind a split warning, for the assets list. */
const getSplitWarning = async (asset: {
  price_symbol?: string | null;
  price_linked_at?: bigint | number | null;
}) => {
  if (!asset.price_symbol) return null;
  const splits = await MarketPriceService.getSplits(
    asset.price_symbol,
    timestampDate(asset.price_linked_at ?? 0)
  );
  return splits.at(-1) ?? null;
};

const isStale = (syncedAt: bigint | number | null | undefined) =>
  syncedAt != null &&
  DateTimeUtils.getCurrentUnixTimestamp() - Number(syncedAt) > STALE_AFTER_SECONDS;

/**
 * Adds to market-priced assets whether their price is out of date and the split behind a split
 * warning, for the assets list.
 */
const withPriceWarnings = async <
  T extends {
    asset_id?: bigint;
    valuation_mode?: string;
    price_symbol?: string | null;
    price_status?: string | null;
    price_synced_at?: number | null;
  },
>(
  assets: T[]
) => {
  const priced = assets.filter((asset) => asset.valuation_mode === 'price' && asset.price_symbol);
  if (priced.length === 0) return assets;
  const links = await prisma.invest_assets.findMany({
    where: { asset_id: { in: priced.map((asset) => asset.asset_id as bigint) } },
    select: { asset_id: true, price_linked_at: true },
  });
  const linkedAt = new Map(links.map((link) => [String(link.asset_id), link.price_linked_at]));
  return Promise.all(
    assets.map(async (asset) => {
      if (asset.valuation_mode !== 'price' || !asset.price_symbol) return asset;
      const split =
        asset.price_status === 'split'
          ? await getSplitWarning({
              price_symbol: asset.price_symbol,
              price_linked_at: linkedAt.get(String(asset.asset_id)),
            })
          : null;
      return { ...asset, price_stale: isStale(asset.price_synced_at), price_split: split };
    })
  );
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The nightly job: fetches the recent closes of each symbol in use once, whatever the number of
 * users, then values the current month (and the previous one, whose last close may have come in
 * late) of every linked asset. A failure leaves the last values in place.
 */
const syncAll = async ({ pauseMs = SYNC_PAUSE_MS }: { pauseMs?: number } = {}) => {
  if (!isMarketDataEnabled()) return { symbols: 0, failed: 0 };
  const assets = await prisma.invest_assets.findMany({
    where: { valuation_mode: 'price', price_symbol: { not: null } },
    select: { asset_id: true, price_symbol: true },
  });
  const bySymbol = new Map<string, bigint[]>();
  for (const asset of assets) {
    const ids = bySymbol.get(asset.price_symbol as string) ?? [];
    ids.push(asset.asset_id);
    bySymbol.set(asset.price_symbol as string, ids);
  }

  const now = DateTimeUtils.getCurrentUnixTimestamp();
  const fromTimestamp = DateTimeUtils.getUnixTimestampFromDate(
    new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)
  );
  let failed = 0;
  let first = true;
  for (const [symbol, assetIds] of bySymbol) {
    if (!first && pauseMs > 0) await sleep(pauseMs);
    first = false;
    try {
      await MarketPriceService.fetchRecent(symbol);
      await prisma.invest_assets.updateMany({
        where: { asset_id: { in: assetIds } },
        data: { price_synced_at: now },
      });
      await prisma.invest_assets.updateMany({
        where: { asset_id: { in: assetIds }, price_status: { in: ['not_found'] } },
        data: { price_status: 'ok' },
      });
      for (const assetId of assetIds) {
        await performDatabaseRequest(
          (prismaTx) => recalculateFrom(assetId, fromTimestamp, prismaTx),
          undefined,
          { timeout: 60_000 }
        );
      }
    } catch (err) {
      failed++;
      if (err instanceof MarketDataError && err.kind === 'not_found') {
        await prisma.invest_assets.updateMany({
          where: { asset_id: { in: assetIds } },
          data: { price_status: 'not_found' },
        });
      }
      Logger.addLog(`Market prices: couldn't update ${symbol}: ${String(err)}`);
    }
  }
  return { symbols: bySymbol.size, failed };
};

export default {
  isEnabled: isMarketDataEnabled,
  search,
  getQuoteForUser,
  validateLink,
  getLinkData,
  resolveLink,
  ensureAssetHistory,
  afterLink,
  recalculateFrom,
  afterTransactionChange,
  getPreview,
  apply,
  useMarketValue,
  dismissSplit,
  getSplitWarning,
  isStale,
  withPriceWarnings,
  syncAll,
};
