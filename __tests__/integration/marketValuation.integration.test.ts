import type { invest_transactions_type } from '../../src/generated/prisma/client.js';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import InvestAssetService from '../../src/services/investAssetService.js';
import InvestTransactionsService from '../../src/services/investTransactionsService.js';
import {
  MarketDataError,
  type MarketDataProvider,
  type MarketHistory,
  type MarketSplit,
  setMarketDataProvider,
} from '../../src/services/marketData/index.js';
import { YahooProvider } from '../../src/services/marketData/yahooProvider.js';
import MarketValuationService from '../../src/services/marketValuationService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';

const day = (year: number, month: number, date: number) =>
  BigInt(DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, date, 12)));

/**
 * A made-up market: every weekday of month m in 2026 closes at 10 × m (and 2025 months at 5).
 * TEST.DE is priced in EUR, TEST.L in USD. No test calls a real provider.
 */
class FakeProvider implements MarketDataProvider {
  readonly id = 'fake';
  historyCalls: Array<{ symbol: string; from: string }> = [];
  splits: MarketSplit[] = [];
  missing = new Set<string>();

  async search() {
    return [{ symbol: 'TEST.DE', name: 'Test World ETF', exchange: 'XETRA', type: 'ETF' }];
  }

  async getQuote(symbol: string) {
    if (this.missing.has(symbol)) throw new MarketDataError('not_found', 'gone');
    return {
      symbol,
      currency: symbol.endsWith('.L') ? 'USD' : 'EUR',
      price: 60,
      date: '2026-06-15',
      exchange: 'XETRA',
      name: 'Test World ETF',
    };
  }

  async getDailyHistory(symbol: string, from: string): Promise<MarketHistory> {
    this.historyCalls.push({ symbol, from });
    if (this.missing.has(symbol)) throw new MarketDataError('not_found', 'gone');
    const closes = [];
    for (
      let date = new Date(`${from}T00:00:00Z`);
      date <= new Date('2026-06-15T00:00:00Z');
      date = new Date(date.getTime() + 86_400_000)
    ) {
      if (date.getUTCDay() === 0 || date.getUTCDay() === 6) continue;
      const close = date.getUTCFullYear() === 2026 ? 10 * (date.getUTCMonth() + 1) : 5;
      closes.push({ date: date.toISOString().slice(0, 10), close });
    }
    return {
      symbol,
      currency: 'EUR',
      closes,
      splits: this.splits.filter((split) => split.date >= from),
    };
  }
}

describe('Market price valuation', () => {
  let provider: FakeProvider;
  let user: { user_id: bigint };
  let assetId: bigint;

  const addTrx = (date: bigint, type: 'B' | 'S', price: number, units: number, owner = user) =>
    InvestTransactionsService.createTransaction(
      owner.user_id,
      assetId,
      date,
      'test',
      price,
      units,
      0,
      0,
      type as invest_transactions_type
    );

  /** What the web app does when an asset is saved as "Market price". */
  const linkToSymbol = async (symbol: string, owner = user, id = assetId) => {
    const quote = await MarketValuationService.validateLink(
      owner.user_id,
      symbol,
      MYFIN.INVEST.ASSET_TYPE.ETF
    );
    const previous = await InvestAssetService.getPriceLink(owner.user_id, id);
    await InvestAssetService.updateAsset(owner.user_id, {
      assetId: id,
      name: 'World ETF',
      type: MYFIN.INVEST.ASSET_TYPE.ETF,
      ticker: 'TEST',
      broker: 'Broker',
      valuation_mode: 'price',
      ...MarketValuationService.getLinkData(quote, previous),
    });
    await MarketValuationService.afterLink(id);
  };

  const valuesByMonth = async (id = assetId) => {
    const rows = await prisma.invest_asset_evo_snapshot.findMany({
      where: { invest_assets_asset_id: id, year: 2026, month: { lte: 6 } },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
    return Object.fromEntries(
      rows.map((row) => [row.month, [Number(row.current_value) / 100, row.valuation_source]])
    );
  };

  const createUser = (name: string) =>
    UserService.createUser({ username: name, password: '123', email: `${name}@myfinbudget.com` });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 15, 18, 0, 0));
    provider = new FakeProvider();
    setMarketDataProvider(provider);

    user = await createUser('market');
    const asset = await InvestAssetService.createAsset(user.user_id, {
      name: 'World ETF',
      type: MYFIN.INVEST.ASSET_TYPE.ETF,
      ticker: 'TEST',
      units: 0,
      broker: 'Broker',
    });
    assetId = asset.asset_id;

    // 10 units in January, 5 more in March, 3 sold in May.
    await addTrx(day(2026, 1, 10), 'B', 100, 10);
    await addTrx(day(2026, 3, 5), 'B', 150, 5);
    await addTrx(day(2026, 5, 20), 'S', 150, 3);
    // A value typed for February.
    await InvestAssetService.updateAssetValue(user.user_id, assetId, 222, 2, 2026, false);
  });

  afterEach(() => {
    vi.useRealTimers();
    setMarketDataProvider(new YahooProvider());
    process.env.MARKET_DATA_ENABLED = undefined;
  });

  test('linking checks the currency and the asset type', async () => {
    await expect(
      MarketValuationService.validateLink(user.user_id, 'TEST.L', MYFIN.INVEST.ASSET_TYPE.ETF)
    ).rejects.toMatchObject({ rationale: 'currency_mismatch' });
    await expect(
      MarketValuationService.validateLink(
        user.user_id,
        'TEST.DE',
        MYFIN.INVEST.ASSET_TYPE.FIXED_INCOME
      )
    ).rejects.toMatchObject({ rationale: 'type_not_eligible' });

    process.env.MARKET_DATA_ENABLED = 'false';
    await expect(
      MarketValuationService.validateLink(user.user_id, 'TEST.DE', MYFIN.INVEST.ASSET_TYPE.ETF)
    ).rejects.toMatchObject({ rationale: 'market_disabled' });
  });

  test('a linked asset can be edited while the provider is down or prices are off', async () => {
    await linkToSymbol('TEST.DE');
    const previous = await InvestAssetService.getPriceLink(user.user_id, assetId);
    provider.missing.add('TEST.DE');

    const sameSymbol = { valuation_mode: 'price', type: MYFIN.INVEST.ASSET_TYPE.ETF };
    expect(await MarketValuationService.resolveLink(user.user_id, sameSymbol, previous)).toEqual({
      relinked: false,
      data: {},
    });
    process.env.MARKET_DATA_ENABLED = 'false';
    expect(
      await MarketValuationService.resolveLink(
        user.user_id,
        { ...sameSymbol, price_symbol: 'TEST.DE' },
        previous
      )
    ).toEqual({ relinked: false, data: {} });

    // A new symbol, or a type that can't follow a price, is still checked.
    await expect(
      MarketValuationService.resolveLink(
        user.user_id,
        { ...sameSymbol, price_symbol: 'OTHER.DE' },
        previous
      )
    ).rejects.toMatchObject({ rationale: 'market_disabled' });
    await expect(
      MarketValuationService.resolveLink(
        user.user_id,
        { ...sameSymbol, type: MYFIN.INVEST.ASSET_TYPE.FIXED_INCOME },
        previous
      )
    ).rejects.toMatchObject({ rationale: 'type_not_eligible' });
  });

  test('linking stores the prices once and values the current month only', async () => {
    await linkToSymbol('TEST.DE');

    expect(provider.historyCalls).toEqual([{ symbol: 'TEST.DE', from: '2025-12-31' }]);
    const asset = await prisma.invest_assets.findUniqueOrThrow({ where: { asset_id: assetId } });
    expect(asset).toMatchObject({
      valuation_mode: 'price',
      price_symbol: 'TEST.DE',
      price_currency: 'EUR',
      price_status: 'ok',
    });
    const values = await valuesByMonth();
    // June: 12 units × 60.
    expect(values[6]).toEqual([720, 'auto']);
    expect(values[2]).toEqual([222, 'observed']);
    expect(values[1][1]).not.toBe('auto');
  });

  test('preview and apply value each month at units × month-end close, keeping typed months', async () => {
    await linkToSymbol('TEST.DE');
    const preview = await MarketValuationService.getPreview(user.user_id, assetId);

    expect(preview).toMatchObject({ first_month: 1, first_year: 2026, typed_count: 1 });
    expect(
      preview.months.map((month) => [month.month, month.units, month.price, month.result])
    ).toEqual([
      [1, 10, 10, 'replace'],
      [2, 10, 20, 'keep'],
      [3, 15, 30, 'replace'],
      [4, 15, 40, 'replace'],
      [5, 12, 50, 'replace'],
      [6, 12, 60, 'replace'],
    ]);

    const result = await MarketValuationService.apply(user.user_id, assetId);
    expect(result.months_written).toBe(5);
    expect(await valuesByMonth()).toEqual({
      1: [100, 'auto'],
      2: [222, 'observed'],
      3: [450, 'auto'],
      4: [600, 'auto'],
      5: [600, 'auto'],
      6: [720, 'auto'],
    });
    // The typed month remembers the market price, so both values can be shown.
    const february = await prisma.invest_asset_evo_snapshot.findFirstOrThrow({
      where: { invest_assets_asset_id: assetId, year: 2026, month: 2 },
    });
    expect(Number(february.price_used)).toBe(20);

    await MarketValuationService.apply(user.user_id, assetId, true);
    expect((await valuesByMonth())[2]).toEqual([200, 'auto']);
    // No new provider call: the prices were stored when the asset was linked.
    expect(provider.historyCalls).toHaveLength(1);
  });

  test("a buy this month updates this month's value right away from the stored price", async () => {
    await linkToSymbol('TEST.DE');
    expect((await valuesByMonth())[6]).toEqual([720, 'auto']);

    await addTrx(day(2026, 6, 15), 'B', 120, 2);

    // 14 units × 60, with no new request to the provider.
    expect((await valuesByMonth())[6]).toEqual([840, 'auto']);
    expect(provider.historyCalls).toHaveLength(1);
  });

  test('a late transaction values the months again from stored prices', async () => {
    await linkToSymbol('TEST.DE');
    await MarketValuationService.apply(user.user_id, assetId);

    await addTrx(day(2026, 2, 3), 'B', 40, 2);

    const values = await valuesByMonth();
    expect(values[2]).toEqual([222, 'observed']);
    expect(values[3]).toEqual([510, 'auto']);
    expect(values[6]).toEqual([840, 'auto']);
    expect(provider.historyCalls).toHaveLength(1);
  });

  test("a transaction before the stored prices fetches that month's prices once", async () => {
    await linkToSymbol('TEST.DE');
    await MarketValuationService.apply(user.user_id, assetId);

    await addTrx(day(2025, 11, 5), 'B', 20, 4);

    expect(provider.historyCalls).toHaveLength(2);
    expect(provider.historyCalls[1].from < '2025-11-01').toBe(true);
    const november = await prisma.invest_asset_evo_snapshot.findFirstOrThrow({
      where: { invest_assets_asset_id: assetId, year: 2025, month: 11 },
    });
    // 4 units × 5.
    expect([Number(november.current_value) / 100, november.valuation_source]).toEqual([20, 'auto']);
    expect((await valuesByMonth())[6]).toEqual([960, 'auto']);

    await addTrx(day(2025, 12, 5), 'B', 10, 2);
    expect(provider.historyCalls).toHaveLength(2);
  });

  test('"use market value" brings a typed month back to units × price', async () => {
    await linkToSymbol('TEST.DE');
    await MarketValuationService.apply(user.user_id, assetId);

    await MarketValuationService.useMarketValue(user.user_id, assetId, 2, 2026);

    expect((await valuesByMonth())[2]).toEqual([200, 'auto']);
  });

  test("another user can't read or change a market-priced asset", async () => {
    await linkToSymbol('TEST.DE');
    const other = await createUser('other');
    const before = await valuesByMonth();

    await expect(MarketValuationService.getPreview(other.user_id, assetId)).rejects.toThrow();
    await expect(MarketValuationService.apply(other.user_id, assetId, true)).rejects.toThrow();
    await expect(
      MarketValuationService.useMarketValue(other.user_id, assetId, 2, 2026)
    ).rejects.toThrow();
    await expect(MarketValuationService.dismissSplit(other.user_id, assetId)).rejects.toThrow();
    await expect(InvestAssetService.getPriceLink(other.user_id, assetId)).rejects.toThrow();

    expect(await valuesByMonth()).toEqual(before);
  });

  test('manual and cash-like assets are not market-valued', async () => {
    expect(await MarketValuationService.recalculateFrom(assetId, day(2026, 1, 1))).toBe(0);
    await expect(MarketValuationService.getPreview(user.user_id, assetId)).rejects.toMatchObject({
      rationale: 'not_price_asset',
    });
    await expect(
      MarketValuationService.useMarketValue(user.user_id, assetId, 2, 2026)
    ).rejects.toThrow();
    expect(provider.historyCalls).toHaveLength(0);
  });

  test('the nightly sync fetches each symbol once, whatever the number of users', async () => {
    await linkToSymbol('TEST.DE');
    const other = await createUser('other');
    const otherAsset = await InvestAssetService.createAsset(other.user_id, {
      name: 'Same ETF',
      type: MYFIN.INVEST.ASSET_TYPE.ETF,
      ticker: 'TEST',
      units: 0,
      broker: 'Broker',
    });
    await linkToSymbol('TEST.DE', other, otherAsset.asset_id);
    // The second link found the prices already stored.
    expect(provider.historyCalls).toHaveLength(1);

    provider.historyCalls = [];
    const result = await MarketValuationService.syncAll({ pauseMs: 0 });

    expect(result).toEqual({ symbols: 1, failed: 0 });
    expect(provider.historyCalls).toHaveLength(1);

    provider.missing.add('TEST.DE');
    await prisma.market_prices.deleteMany({ where: { date: { gte: '2026-06-10' } } });
    const failed = await MarketValuationService.syncAll({ pauseMs: 0 });
    expect(failed).toEqual({ symbols: 1, failed: 1 });
    const asset = await prisma.invest_assets.findUniqueOrThrow({ where: { asset_id: assetId } });
    expect(asset.price_status).toBe('not_found');
    // The last value stays.
    expect((await valuesByMonth())[6]).toEqual([720, 'auto']);
  });

  test('the nightly sync does nothing when market prices are off', async () => {
    await linkToSymbol('TEST.DE');
    provider.historyCalls = [];
    process.env.MARKET_DATA_ENABLED = 'false';

    expect(await MarketValuationService.syncAll({ pauseMs: 0 })).toEqual({ symbols: 0, failed: 0 });
    expect(provider.historyCalls).toHaveLength(0);
  });

  test('a split after linking warns until the new units are recorded', async () => {
    vi.setSystemTime(new Date(2026, 5, 5, 18, 0, 0));
    await linkToSymbol('TEST.DE');
    vi.setSystemTime(new Date(2026, 5, 15, 18, 0, 0));
    provider.splits = [{ date: '2026-06-10', numerator: 2, denominator: 1 }];

    await MarketValuationService.syncAll({ pauseMs: 0 });

    let [asset] = await MarketValuationService.withPriceWarnings(
      await InvestAssetService.getAllAssetsForUser(user.user_id)
    );
    expect(asset).toMatchObject({
      price_status: 'split',
      price_split: { date: '2026-06-10', numerator: 2, denominator: 1 },
    });

    // The split's extra units, recorded on the split day.
    await addTrx(day(2026, 6, 10), 'B', 0, 12);
    [asset] = await InvestAssetService.getAllAssetsForUser(user.user_id);
    expect(asset.price_status).toBe('ok');
  });

  test('a split warning can be dismissed', async () => {
    await linkToSymbol('TEST.DE');
    await prisma.invest_assets.update({
      where: { asset_id: assetId },
      data: { price_status: 'split' },
    });
    await MarketValuationService.dismissSplit(user.user_id, assetId);
    const asset = await prisma.invest_assets.findUniqueOrThrow({ where: { asset_id: assetId } });
    expect(asset.price_status).toBe('ok');
  });

  test('a split known before linking is not a warning', async () => {
    provider.splits = [{ date: '2026-01-20', numerator: 2, denominator: 1 }];
    await linkToSymbol('TEST.DE');
    const asset = await prisma.invest_assets.findUniqueOrThrow({ where: { asset_id: assetId } });
    expect(asset.price_status).toBe('ok');
    const preview = await MarketValuationService.getPreview(user.user_id, assetId);
    expect(preview.splits).toEqual([{ date: '2026-01-20', numerator: 2, denominator: 1 }]);
  });

  test('the assets list shows the link, and an old price as out of date', async () => {
    await linkToSymbol('TEST.DE');
    let [asset] = await MarketValuationService.withPriceWarnings(
      await InvestAssetService.getAllAssetsForUser(user.user_id)
    );
    expect(asset).toMatchObject({
      valuation_mode: 'price',
      price_symbol: 'TEST.DE',
      price_stale: false,
      last_valuation_month: '2026-06',
    });

    vi.setSystemTime(new Date(2026, 5, 20, 18, 0, 0));
    [asset] = await MarketValuationService.withPriceWarnings(
      await InvestAssetService.getAllAssetsForUser(user.user_id)
    );
    expect(asset).toMatchObject({ price_stale: true });
  });

  test('backups keep the market link and the price behind each month', async () => {
    await linkToSymbol('TEST.DE');
    await MarketValuationService.apply(user.user_id, assetId);
    const backup = JSON.parse(
      JSON.stringify(
        await (await import('../../src/utils/backupManager.js')).default.createBackup(user.user_id)
      )
    );
    const oldBackup = JSON.parse(JSON.stringify(backup));
    for (const asset of oldBackup.invest_assets) {
      asset.valuation_mode = undefined;
      asset.price_symbol = undefined;
    }
    for (const snap of oldBackup.invest_asset_evo_snapshot) snap.price_used = undefined;

    await UserService.restoreUser(user.user_id, backup);
    let asset = await prisma.invest_assets.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });
    assetId = asset.asset_id;
    expect(asset).toMatchObject({ valuation_mode: 'price', price_symbol: 'TEST.DE' });
    const february = await prisma.invest_asset_evo_snapshot.findFirstOrThrow({
      where: { invest_assets_asset_id: assetId, year: 2026, month: 2 },
    });
    expect(Number(february.price_used)).toBe(20);

    await UserService.restoreUser(user.user_id, oldBackup);
    asset = await prisma.invest_assets.findFirstOrThrow({ where: { users_user_id: user.user_id } });
    expect(asset).toMatchObject({ valuation_mode: 'manual', price_symbol: null });
  });
});
