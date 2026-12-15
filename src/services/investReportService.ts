import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import type { TransactionFlowData } from '../utils/ROICalculator.js';
import {
  type PeriodReturnMetrics,
  createEmptyReturnMetrics,
} from '../utils/ReturnMetricsCalculator.js';
import InvestAssetService from './investAssetService.js';
import InvestTransactionsService from './investTransactionsService.js';

const INTERNAL_UNIT_FEES_WARNING = 'INTERNAL_UNIT_FEES';
const COST_UNITS_REMOVED_WARNING = 'COST_UNITS_REMOVED';
const ZERO_COST_INCOME_LOT_WARNING = 'ZERO_COST_INCOME_LOT';
const UNMATCHED_SELL_UNITS_WARNING = 'UNMATCHED_SELL_UNITS';
const UNIT_EPSILON = 0.000001;
const SECONDS_PER_DAY = 86400;
// Portuguese IRS treats gains on securities held for less than 365 days differently (englobamento).
const SHORT_TERM_HOLDING_DAYS = 365;

// Same-day transactions are processed in this order, so a sell entered before its same-day buy still matches it.
const TRX_TYPE_ORDER: Record<string, number> = {
  [MYFIN.INVEST.TRX_TYPE.BUY]: 0,
  [MYFIN.INVEST.TRX_TYPE.INCOME]: 1,
  [MYFIN.INVEST.TRX_TYPE.SELL]: 2,
  [MYFIN.INVEST.TRX_TYPE.COST]: 3,
};

export type AnnualReportWarning = {
  amount?: number;
  asset_id?: number;
  code: string;
  message: string;
  transaction_id?: number;
  units?: number;
};

export type AnnualReportTransaction = {
  asset_broker?: string | null;
  asset_id: bigint | number;
  asset_name: string;
  asset_ticker?: string | null;
  asset_type: string;
  date_timestamp: bigint | number;
  fees_taxes_amount?: bigint | number | null;
  fees_taxes_units?: bigint | number | null;
  note?: string | null;
  total_price: bigint | number;
  transaction_id: bigint | number;
  trx_type: string;
  units: bigint | number;
};

export type AnnualReportBaseTransaction = {
  date_timestamp: number;
  fees_amount: number;
  fees_units: number;
  note: string;
  total_price: number;
  transaction_id: number;
  trx_type: string;
  units: number;
};

export type AnnualReportFifoMatch = {
  acquisition_cost: number;
  acquisition_fees: number;
  allocated_fees: number;
  /** The lot's source transaction: a BUY, or an INCOME that added units (zero acquisition cost). */
  buy_transaction: AnnualReportBaseTransaction;
  gain_loss: number;
  held_under_one_year: boolean;
  holding_days: number;
  matched_units: number;
  proceeds: number;
  sell_fees: number;
};

export type AnnualReportSell = AnnualReportBaseTransaction & {
  fifo_matches: AnnualReportFifoMatch[];
  internal_fee_units: number;
  unmatched_units: number;
};

type AnnualReportSummaryTotals = {
  /** transaction_fees + other_costs */
  fees: number;
  internal_fee_units: number;
  /** COST transaction amounts (e.g. custody fees). Not part of FIFO gain/loss. */
  other_costs: number;
  realized_gain_loss: number;
  realized_gain_loss_over_one_year: number;
  realized_gain_loss_under_one_year: number;
  total_invested: number;
  total_withdrawn: number;
  /** External cash fees/taxes recorded on selected-year BUY, SELL and INCOME transactions. */
  transaction_fees: number;
};

export type AnnualReportAsset = {
  asset_id: number;
  broker: string;
  buys: AnnualReportBaseTransaction[];
  name: string;
  sells: AnnualReportSell[];
  summary: AnnualReportSummaryTotals;
  ticker: string;
  type: string;
  warnings: AnnualReportWarning[];
};

export type AnnualInvestmentReport = {
  assets: AnnualReportAsset[];
  generated_at: string;
  summary: AnnualReportSummaryTotals & {
    annual_roi_percentage: number;
    annual_roi_value: number;
    beginning_value: number;
    ending_value: number;
    return_metrics: PeriodReturnMetrics;
  };
  warnings: AnnualReportWarning[];
  year: number;
};

type AnnualReportRoi = {
  beginning_value?: number;
  ending_value?: number;
  roi_percentage?: number;
  roi_value?: number;
  return_metrics?: PeriodReturnMetrics;
};

/**
 * A FIFO lot. `units` and `cost`/`fees` are fixed when the lot is created, so the cost per unit never
 * changes. `remaining_units` goes down as sells match the lot or units leave without a sale.
 */
type FifoLot = {
  cost: number;
  fees: number;
  remaining_units: number;
  transaction: AnnualReportTransaction;
  units: number;
};

const roundMoney = (value: number) => Number(value.toFixed(2));
const roundUnits = (value: number) => Number(value.toFixed(6));
const toNumber = (value: bigint | number | string | null | undefined) => Number(value ?? 0);

const getYearStartTimestamp = (year: number) =>
  DateTimeUtils.getUnixTimestampFromDate(new Date(year, 0, 1, 0, 0, 0));

const getYearEndTimestamp = (year: number) =>
  DateTimeUtils.getUnixTimestampFromDate(new Date(year, 11, 31, 23, 59, 59));

const isInYear = (transaction: AnnualReportTransaction, year: number) => {
  const timestamp = toNumber(transaction.date_timestamp);
  return timestamp >= getYearStartTimestamp(year) && timestamp <= getYearEndTimestamp(year);
};

const getTransactionId = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.transaction_id);

const getAssetId = (transaction: AnnualReportTransaction) => toNumber(transaction.asset_id);

const getTimestamp = (transaction: AnnualReportTransaction) => toNumber(transaction.date_timestamp);

const getTotalPrice = (transaction: AnnualReportTransaction) => toNumber(transaction.total_price);

const getUnits = (transaction: AnnualReportTransaction) => toNumber(transaction.units);

const getFeesAmount = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.fees_taxes_amount);

const getFeesUnits = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.fees_taxes_units);

const hasFeesInUnits = (transaction: AnnualReportTransaction) =>
  getFeesUnits(transaction) > UNIT_EPSILON;

// When fees are deducted in units, fees_taxes_amount is only the value of those units, not extra cash paid.
const getExternalFees = (transaction: AnnualReportTransaction) =>
  hasFeesInUnits(transaction) ? 0 : getFeesAmount(transaction);

const getHoldingDays = (buy: AnnualReportTransaction, sell: AnnualReportTransaction) =>
  Math.max(0, Math.round((getTimestamp(sell) - getTimestamp(buy)) / SECONDS_PER_DAY));

const toBaseTransaction = (transaction: AnnualReportTransaction): AnnualReportBaseTransaction => ({
  date_timestamp: getTimestamp(transaction),
  fees_amount: roundMoney(getFeesAmount(transaction)),
  fees_units: roundUnits(getFeesUnits(transaction)),
  note: transaction.note ?? '',
  total_price: roundMoney(getTotalPrice(transaction)),
  transaction_id: getTransactionId(transaction),
  trx_type: transaction.trx_type,
  units: roundUnits(getUnits(transaction)),
});

const compareTransactions = (a: AnnualReportTransaction, b: AnnualReportTransaction) => {
  const assetDiff = getAssetId(a) - getAssetId(b);
  if (assetDiff !== 0) return assetDiff;

  const timestampDiff = getTimestamp(a) - getTimestamp(b);
  if (timestampDiff !== 0) return timestampDiff;

  const typeDiff = (TRX_TYPE_ORDER[a.trx_type] ?? 99) - (TRX_TYPE_ORDER[b.trx_type] ?? 99);
  if (typeDiff !== 0) return typeDiff;

  return getTransactionId(a) - getTransactionId(b);
};

/**
 * Builds the lot a transaction adds, mirroring how holdings are calculated: units net of any fee units.
 * BUY lots cost the full purchase amount (fees paid in units end up in the cost per unit).
 * INCOME lots (units received for free) have zero acquisition cost.
 */
const createLot = (transaction: AnnualReportTransaction): FifoLot | undefined => {
  const isBuy = transaction.trx_type === MYFIN.INVEST.TRX_TYPE.BUY;
  const isIncome = transaction.trx_type === MYFIN.INVEST.TRX_TYPE.INCOME;
  if (!isBuy && !isIncome) return undefined;

  const units = getUnits(transaction) - getFeesUnits(transaction);
  if (units <= UNIT_EPSILON) return undefined;

  return {
    cost: isBuy ? getTotalPrice(transaction) : 0,
    fees: isBuy ? getExternalFees(transaction) : 0,
    remaining_units: units,
    transaction,
    units,
  };
};

/** Units that leave the holding without being sold: COST units and fee units deducted on a SELL. */
const getUnitsRemovedWithoutSale = (transaction: AnnualReportTransaction) => {
  if (transaction.trx_type === MYFIN.INVEST.TRX_TYPE.COST) return getUnits(transaction);
  if (transaction.trx_type === MYFIN.INVEST.TRX_TYPE.SELL) return getFeesUnits(transaction);
  return 0;
};

/** Takes units from the oldest lots without realizing a gain or loss. Their cost leaves with them. */
const removeUnitsFromLots = (lots: FifoLot[], units: number) => {
  let remaining = units;
  while (remaining > UNIT_EPSILON && lots.length > 0) {
    const lot = lots[0];
    const removed = Math.min(remaining, lot.remaining_units);
    lot.remaining_units -= removed;
    remaining -= removed;
    if (lot.remaining_units <= UNIT_EPSILON) lots.shift();
  }
};

const createEmptySummary = (): AnnualReportSummaryTotals => ({
  fees: 0,
  internal_fee_units: 0,
  other_costs: 0,
  realized_gain_loss: 0,
  realized_gain_loss_over_one_year: 0,
  realized_gain_loss_under_one_year: 0,
  total_invested: 0,
  total_withdrawn: 0,
  transaction_fees: 0,
});

const createAssetReport = (transaction: AnnualReportTransaction): AnnualReportAsset => ({
  asset_id: getAssetId(transaction),
  broker: transaction.asset_broker ?? '',
  buys: [],
  name: transaction.asset_name,
  sells: [],
  summary: createEmptySummary(),
  ticker: transaction.asset_ticker ?? '',
  type: transaction.asset_type,
  warnings: [],
});

const buildWarningKey = (warning: AnnualReportWarning) =>
  `${warning.code}:${warning.asset_id ?? ''}:${warning.transaction_id ?? ''}:${warning.units ?? ''}`;

const addWarning = (
  reportWarnings: AnnualReportWarning[],
  asset: AnnualReportAsset | undefined,
  warning: AnnualReportWarning,
  seenWarningKeys: Set<string>
) => {
  const key = buildWarningKey(warning);
  if (seenWarningKeys.has(key)) return;

  seenWarningKeys.add(key);
  reportWarnings.push(warning);
  asset?.warnings.push(warning);
};

const buildInternalUnitFeesWarning = (
  transaction: AnnualReportTransaction
): AnnualReportWarning => ({
  amount: roundMoney(getFeesAmount(transaction)),
  asset_id: getAssetId(transaction),
  code: INTERNAL_UNIT_FEES_WARNING,
  message:
    'Transaction has fees deducted in units. Those units are taken out of the FIFO lots without a gain or loss.',
  transaction_id: getTransactionId(transaction),
  units: roundUnits(getFeesUnits(transaction)),
});

const buildCostUnitsRemovedWarning = (
  transaction: AnnualReportTransaction
): AnnualReportWarning => ({
  amount: roundMoney(getTotalPrice(transaction)),
  asset_id: getAssetId(transaction),
  code: COST_UNITS_REMOVED_WARNING,
  message:
    'COST transaction removed units. They are taken out of the oldest FIFO lots without a gain or loss.',
  transaction_id: getTransactionId(transaction),
  units: roundUnits(getUnits(transaction)),
});

const buildZeroCostIncomeLotWarning = (
  transaction: AnnualReportTransaction
): AnnualReportWarning => ({
  asset_id: getAssetId(transaction),
  code: ZERO_COST_INCOME_LOT_WARNING,
  message:
    'A sell was matched to units received as INCOME, which have zero acquisition cost. Check this is right for your tax rules.',
  transaction_id: getTransactionId(transaction),
  units: roundUnits(getUnits(transaction) - getFeesUnits(transaction)),
});

const buildUnmatchedSellWarning = (
  transaction: AnnualReportTransaction,
  unmatchedUnits: number
): AnnualReportWarning => ({
  asset_id: getAssetId(transaction),
  code: UNMATCHED_SELL_UNITS_WARNING,
  message:
    'Sell transaction has units that could not be matched to prior buy lots. FIFO data may be incomplete.',
  transaction_id: getTransactionId(transaction),
  units: roundUnits(unmatchedUnits),
});

const roundSummary = <T extends AnnualReportSummaryTotals>(summary: T): T => ({
  ...summary,
  fees: roundMoney(summary.fees),
  internal_fee_units: roundUnits(summary.internal_fee_units),
  other_costs: roundMoney(summary.other_costs),
  realized_gain_loss: roundMoney(summary.realized_gain_loss),
  realized_gain_loss_over_one_year: roundMoney(summary.realized_gain_loss_over_one_year),
  realized_gain_loss_under_one_year: roundMoney(summary.realized_gain_loss_under_one_year),
  total_invested: roundMoney(summary.total_invested),
  total_withdrawn: roundMoney(summary.total_withdrawn),
  transaction_fees: roundMoney(summary.transaction_fees),
});

const finalizeAsset = (asset: AnnualReportAsset): AnnualReportAsset => ({
  ...asset,
  buys: asset.buys.map((buy) => ({ ...buy })),
  sells: asset.sells.map((sell) => ({
    ...sell,
    fifo_matches: sell.fifo_matches.map((match) => ({ ...match })),
    internal_fee_units: roundUnits(sell.internal_fee_units),
    unmatched_units: roundUnits(sell.unmatched_units),
  })),
  summary: roundSummary({
    ...asset.summary,
    fees: asset.summary.transaction_fees + asset.summary.other_costs,
  }),
});

export const buildAnnualReportFromTransactions = (
  year: number,
  transactions: AnnualReportTransaction[],
  roi: AnnualReportRoi = {},
  generatedAt = new Date().toISOString()
): AnnualInvestmentReport => {
  const sortedTransactions = [...transactions].sort(compareTransactions);
  const assetsById = new Map<string, AnnualReportAsset>();
  const lotsByAssetId = new Map<string, FifoLot[]>();
  const warnings: AnnualReportWarning[] = [];
  const seenWarningKeys = new Set<string>();

  const getAsset = (transaction: AnnualReportTransaction) => {
    const assetId = String(getAssetId(transaction));
    let asset = assetsById.get(assetId);
    if (!asset) {
      asset = createAssetReport(transaction);
      assetsById.set(assetId, asset);
    }
    return asset;
  };

  for (const transaction of sortedTransactions) {
    const assetId = String(getAssetId(transaction));
    const selectedYearTransaction = isInYear(transaction, year);
    const lots = lotsByAssetId.get(assetId) ?? [];
    lotsByAssetId.set(assetId, lots);
    const trxType = transaction.trx_type;

    // Lots must follow holdings across every year, so this runs before the selected-year filter.
    const newLot = createLot(transaction);
    if (newLot) lots.push(newLot);

    if (!selectedYearTransaction) {
      if (trxType === MYFIN.INVEST.TRX_TYPE.SELL) {
        removeUnitsFromLots(lots, getUnits(transaction));
      }
      removeUnitsFromLots(lots, getUnitsRemovedWithoutSale(transaction));
      continue;
    }

    const asset = getAsset(transaction);

    if (hasFeesInUnits(transaction)) {
      asset.summary.internal_fee_units += getFeesUnits(transaction);
      addWarning(warnings, asset, buildInternalUnitFeesWarning(transaction), seenWarningKeys);
    } else {
      asset.summary.transaction_fees += getFeesAmount(transaction);
    }

    if (trxType === MYFIN.INVEST.TRX_TYPE.COST) {
      asset.summary.other_costs += getTotalPrice(transaction);
      if (getUnits(transaction) > UNIT_EPSILON) {
        addWarning(warnings, asset, buildCostUnitsRemovedWarning(transaction), seenWarningKeys);
      }
    }

    if (trxType === MYFIN.INVEST.TRX_TYPE.BUY) {
      asset.summary.total_invested += getTotalPrice(transaction);
      asset.buys.push(toBaseTransaction(transaction));
    }

    if (trxType === MYFIN.INVEST.TRX_TYPE.SELL) {
      matchSell(transaction, lots, asset, warnings, seenWarningKeys);
    }

    removeUnitsFromLots(lots, getUnitsRemovedWithoutSale(transaction));
  }

  const assets = [...assetsById.values()]
    .map(finalizeAsset)
    .filter(
      (asset) =>
        asset.buys.length > 0 ||
        asset.sells.length > 0 ||
        asset.summary.fees !== 0 ||
        asset.summary.internal_fee_units !== 0 ||
        asset.warnings.length > 0
    );

  const sumAssets = (key: keyof AnnualReportSummaryTotals) =>
    assets.reduce((total, asset) => total + asset.summary[key], 0);

  return {
    assets,
    generated_at: generatedAt,
    summary: roundSummary({
      annual_roi_percentage: roundMoney(roi.roi_percentage ?? 0),
      annual_roi_value: roundMoney(roi.roi_value ?? 0),
      beginning_value: roundMoney(roi.beginning_value ?? 0),
      ending_value: roundMoney(roi.ending_value ?? 0),
      fees: sumAssets('fees'),
      internal_fee_units: sumAssets('internal_fee_units'),
      other_costs: sumAssets('other_costs'),
      realized_gain_loss: sumAssets('realized_gain_loss'),
      realized_gain_loss_over_one_year: sumAssets('realized_gain_loss_over_one_year'),
      realized_gain_loss_under_one_year: sumAssets('realized_gain_loss_under_one_year'),
      return_metrics: roi.return_metrics ?? createEmptyReturnMetrics(),
      total_invested: sumAssets('total_invested'),
      total_withdrawn: sumAssets('total_withdrawn'),
      transaction_fees: sumAssets('transaction_fees'),
    }),
    warnings,
    year,
  };
};

/** Matches a selected-year sell against the oldest lots and records each match on the asset. */
const matchSell = (
  transaction: AnnualReportTransaction,
  lots: FifoLot[],
  asset: AnnualReportAsset,
  warnings: AnnualReportWarning[],
  seenWarningKeys: Set<string>
) => {
  const sellUnits = getUnits(transaction);
  const sellReport: AnnualReportSell = {
    ...toBaseTransaction(transaction),
    fifo_matches: [],
    internal_fee_units: roundUnits(getFeesUnits(transaction)),
    unmatched_units: 0,
  };
  asset.summary.total_withdrawn += getTotalPrice(transaction);
  asset.sells.push(sellReport);

  let remainingSellUnits = sellUnits;
  while (remainingSellUnits > UNIT_EPSILON && lots.length > 0) {
    const lot = lots[0];
    const matchedUnits = Math.min(remainingSellUnits, lot.remaining_units);
    const lotRatio = matchedUnits / lot.units;
    const sellRatio = matchedUnits / sellUnits;
    const acquisitionCost = lot.cost * lotRatio;
    const acquisitionFees = lot.fees * lotRatio;
    const proceeds = getTotalPrice(transaction) * sellRatio;
    const sellFees = getExternalFees(transaction) * sellRatio;
    const gainLoss = proceeds - sellFees - acquisitionCost - acquisitionFees;
    const holdingDays = getHoldingDays(lot.transaction, transaction);
    const heldUnderOneYear = holdingDays < SHORT_TERM_HOLDING_DAYS;

    if (lot.transaction.trx_type === MYFIN.INVEST.TRX_TYPE.INCOME) {
      addWarning(warnings, asset, buildZeroCostIncomeLotWarning(lot.transaction), seenWarningKeys);
    }

    sellReport.fifo_matches.push({
      acquisition_cost: roundMoney(acquisitionCost),
      acquisition_fees: roundMoney(acquisitionFees),
      allocated_fees: roundMoney(acquisitionFees + sellFees),
      buy_transaction: toBaseTransaction(lot.transaction),
      gain_loss: roundMoney(gainLoss),
      held_under_one_year: heldUnderOneYear,
      holding_days: holdingDays,
      matched_units: roundUnits(matchedUnits),
      proceeds: roundMoney(proceeds),
      sell_fees: roundMoney(sellFees),
    });
    asset.summary.realized_gain_loss += gainLoss;
    if (heldUnderOneYear) {
      asset.summary.realized_gain_loss_under_one_year += gainLoss;
    } else {
      asset.summary.realized_gain_loss_over_one_year += gainLoss;
    }

    lot.remaining_units -= matchedUnits;
    remainingSellUnits -= matchedUnits;
    if (lot.remaining_units <= UNIT_EPSILON) lots.shift();
  }

  if (remainingSellUnits > UNIT_EPSILON) {
    sellReport.unmatched_units = remainingSellUnits;
    addWarning(
      warnings,
      asset,
      buildUnmatchedSellWarning(transaction, remainingSellUnits),
      seenWarningKeys
    );
  }
};

class InvestReportService {
  /**
   * @param assetIds Only include these assets. Leave undefined to include every asset.
   */
  static async getAnnualReportForUser(
    userId: bigint,
    year: number,
    assetIds?: Array<bigint | number>,
    dbClient = prisma
  ) {
    return performDatabaseRequest(async (prismaTx) => {
      const yearEndTimestamp = getYearEndTimestamp(year);
      const transactions = await prismaTx.$queryRaw<AnnualReportTransaction[]>`
        SELECT
          invest_transactions.transaction_id,
          invest_transactions.date_timestamp,
          invest_transactions.type as trx_type,
          (invest_transactions.total_price / 100) as total_price,
          invest_transactions.units,
          (COALESCE(invest_transactions.fees_taxes_amount, 0) / 100) as fees_taxes_amount,
          COALESCE(invest_transactions.fees_taxes_units, 0) as fees_taxes_units,
          invest_transactions.note,
          invest_assets.asset_id,
          invest_assets.name as asset_name,
          invest_assets.ticker as asset_ticker,
          invest_assets.type as asset_type,
          invest_assets.broker as asset_broker
        FROM invest_transactions
          INNER JOIN invest_assets
            ON invest_assets.asset_id = invest_transactions.invest_assets_asset_id
        WHERE invest_assets.users_user_id = ${userId}
          AND invest_transactions.date_timestamp <= ${yearEndTimestamp}
        ORDER BY
          invest_assets.asset_id ASC,
          invest_transactions.date_timestamp ASC,
          invest_transactions.transaction_id ASC
      `;
      if (!assetIds) {
        const roiByYear = await InvestAssetService.getCombinedROIByYear(userId, year, prismaTx);
        return buildAnnualReportFromTransactions(year, transactions, roiByYear[year]);
      }

      // Ids that are not the user's own match nothing: every query here is limited to the user.
      const selectedAssetIds = new Set(assetIds.map(String));
      const isSelected = (assetId: bigint | number) => selectedAssetIds.has(String(assetId));

      // Same inputs getCombinedROIByYear would fetch, limited to the selected assets.
      const roiTransactions = (
        (await InvestTransactionsService.getAllTransactionsForUserBetweenDates(
          userId,
          DateTimeUtils.getUnixTimestampFromDate(new Date(year, 0, 1)),
          DateTimeUtils.getCurrentUnixTimestamp(),
          prismaTx
        )) as Array<TransactionFlowData & { asset_id: bigint | number }>
      ).filter((trx) => isSelected(trx.asset_id));
      const roiSnapshots = (
        await InvestAssetService.getAllAssetSnapshotsForUser(userId, prismaTx)
      ).filter((snapshot) => isSelected(snapshot.asset_id));
      const roiByYear = await InvestAssetService.getCombinedROIByYear(
        userId,
        year,
        prismaTx,
        roiTransactions,
        roiSnapshots
      );
      return buildAnnualReportFromTransactions(
        year,
        transactions.filter((transaction) => isSelected(transaction.asset_id)),
        roiByYear[year]
      );
    }, dbClient);
  }
}

export default InvestReportService;
