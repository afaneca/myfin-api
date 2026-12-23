import type { invest_transactions_type } from '../../src/generated/prisma/client.js';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import InvestAssetService from '../../src/services/investAssetService.js';
import InvestTransactionsService from '../../src/services/investTransactionsService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';
import BackupManager from '../../src/utils/backupManager.js';

const day = (year: number, month: number, date: number) =>
  BigInt(DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, date, 12)));

describe('Cash-like asset valuation', () => {
  let user: { user_id: bigint };
  let assetId: bigint;

  const addTrx = (
    date: bigint,
    type: 'B' | 'S' | 'I' | 'C',
    price: number,
    units: number,
    feesAmount = 0,
    feesUnits = 0
  ) =>
    InvestTransactionsService.createTransaction(
      user.user_id,
      assetId,
      date,
      'test',
      price,
      units,
      feesAmount,
      feesUnits,
      type as invest_transactions_type
    );

  const setMode = (valuationMode: 'manual' | 'cash') =>
    InvestAssetService.updateAsset(user.user_id, {
      assetId,
      name: 'Savings',
      type: MYFIN.INVEST.ASSET_TYPE.FIXED_INCOME,
      ticker: 'EUR',
      broker: 'Bank',
      valuation_mode: valuationMode,
    });

  const valuesByMonth = async () => {
    const rows = await prisma.invest_asset_evo_snapshot.findMany({
      where: { invest_assets_asset_id: assetId, year: 2026, month: { lte: 6 } },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
    return Object.fromEntries(
      rows.map((row) => [row.month, [Number(row.current_value) / 100, row.valuation_source]])
    );
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 18, 0, 0));

    user = await UserService.createUser({
      username: 'cash',
      password: '123',
      email: 'cash@myfinbudget.com',
    });
    const asset = await InvestAssetService.createAsset(user.user_id, {
      name: 'Savings',
      type: MYFIN.INVEST.ASSET_TYPE.FIXED_INCOME,
      ticker: 'EUR',
      units: 0,
      broker: 'Bank',
    });
    assetId = asset.asset_id;

    // €1,000 in, €10 interest with €2 tax withheld, €200 out.
    await addTrx(day(2026, 1, 10), 'B', 1000, 1000);
    await addTrx(day(2026, 3, 5), 'I', 0, 10, 2, 2);
    await addTrx(day(2026, 4, 20), 'S', 200, 200);
    // A value typed for February.
    await InvestAssetService.updateAssetValue(user.user_id, assetId, 1050, 2, 2026, false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('leaves a manual asset untouched', async () => {
    await addTrx(day(2026, 5, 2), 'B', 100, 100);

    const after = await valuesByMonth();
    expect(Object.values(after).some(([, source]) => source === 'auto')).toBe(false);
    expect(after[2]).toEqual([1050, 'observed']);
    await expect(InvestAssetService.applyCashValuation(user.user_id, assetId)).rejects.toThrow();
  });

  test('preview keeps typed months unless asked to replace them', async () => {
    const before = await valuesByMonth();
    const preview = await InvestAssetService.getCashValuationPreview(user.user_id, assetId);

    expect(preview).toMatchObject({ first_month: 1, first_year: 2026, typed_count: 1 });
    expect(
      preview.months.map((month) => [month.month, month.computed_value, month.result])
    ).toEqual([
      [1, 1000, 'replace'],
      [2, 1000, 'keep'],
      [3, 1058, 'replace'],
      [4, 858, 'replace'],
      [5, 858, 'replace'],
      [6, 858, 'replace'],
    ]);
    expect(preview.months[2].note).toEqual({ interest: 8, money_in: 0, money_out: 0, fees: 0 });

    const replacing = await InvestAssetService.getCashValuationPreview(user.user_id, assetId, true);
    expect(replacing.keep_count).toBe(0);
    expect(replacing.months.map((month) => month.computed_value)).toEqual([
      1000, 1000, 1008, 808, 808, 808,
    ]);

    // The preview writes nothing.
    expect(await valuesByMonth()).toEqual(before);
  });

  test('apply writes computed months and later months carry on from a typed one', async () => {
    await setMode('cash');
    const result = await InvestAssetService.applyCashValuation(user.user_id, assetId);

    expect(result.months_written).toBe(5);
    expect(await valuesByMonth()).toEqual({
      1: [1000, 'auto'],
      2: [1050, 'observed'],
      3: [1058, 'auto'],
      4: [858, 'auto'],
      5: [858, 'auto'],
      6: [858, 'auto'],
    });
    // Months past the current one carry the latest value and are not computed.
    const future = await prisma.invest_asset_evo_snapshot.findFirst({
      where: { invest_assets_asset_id: assetId, year: 2026, month: 7 },
    });
    expect([Number(future?.current_value) / 100, future?.valuation_source]).toEqual([
      858,
      'carried',
    ]);

    const assets = await InvestAssetService.getAllAssetsForUser(user.user_id);
    expect(assets[0]).toMatchObject({
      valuation_mode: 'cash',
      current_value: 858,
      last_valuation_month: '2026-06',
    });
  });

  test('apply with replaceTyped replaces typed months', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId, true);

    const values = await valuesByMonth();
    expect(values[2]).toEqual([1000, 'auto']);
    expect(values[6]).toEqual([808, 'auto']);
  });

  test('recalculates from the changed month when a transaction is edited, added or deleted', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);

    const sell = await prisma.invest_transactions.findFirstOrThrow({
      where: { invest_assets_asset_id: assetId, type: 'S' },
    });
    await InvestTransactionsService.updateTransaction(
      user.user_id,
      sell.transaction_id,
      assetId,
      day(2026, 5, 3),
      'test',
      300,
      300,
      0,
      0,
      'S' as invest_transactions_type
    );
    let values = await valuesByMonth();
    expect(values[4]).toEqual([1058, 'auto']);
    expect(values[5]).toEqual([758, 'auto']);
    expect(values[2]).toEqual([1050, 'observed']);

    await addTrx(day(2026, 6, 1), 'B', 42, 42);
    values = await valuesByMonth();
    expect(values[6]).toEqual([800, 'auto']);

    await InvestTransactionsService.deleteTransaction(user.user_id, sell.transaction_id);
    values = await valuesByMonth();
    expect(values[5]).toEqual([1058, 'auto']);
    expect(values[6]).toEqual([1100, 'auto']);
  });

  test('a value typed for a month is kept by later recalculations', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    await InvestAssetService.updateAssetValue(user.user_id, assetId, 900, 4, 2026, false);

    await addTrx(day(2026, 3, 20), 'B', 100, 100);

    const values = await valuesByMonth();
    expect(values[3]).toEqual([1158, 'auto']);
    expect(values[4]).toEqual([900, 'observed']);
    expect(values[5]).toEqual([900, 'auto']);
  });

  test('turning it off keeps the values', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    await setMode('manual');

    await addTrx(day(2026, 6, 1), 'B', 42, 42);
    expect((await valuesByMonth())[6]).toEqual([858, 'auto']);
  });
  const rowsOf = () =>
    prisma.invest_asset_evo_snapshot.findMany({
      where: { invest_assets_asset_id: assetId },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
      select: {
        month: true,
        year: true,
        units: true,
        invested_amount: true,
        withdrawn_amount: true,
        income_amount: true,
        cost_amount: true,
        fees_taxes: true,
        current_value: true,
        valuation_source: true,
        observed_units: true,
      },
    });

  test('another user can neither preview nor apply', async () => {
    await setMode('cash');
    const other = await UserService.createUser({
      username: 'other',
      password: '123',
      email: 'other@myfinbudget.com',
    });
    const before = await rowsOf();

    await expect(
      InvestAssetService.getCashValuationPreview(other.user_id, assetId)
    ).rejects.toThrow();
    await expect(
      InvestAssetService.applyCashValuation(other.user_id, assetId, true)
    ).rejects.toThrow();
    expect(await rowsOf()).toEqual(before);
  });

  test('applying twice changes nothing the second time', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    const once = (await rowsOf()).map(({ current_value, valuation_source, units }) => ({
      current_value,
      valuation_source,
      units,
    }));
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    const twice = (await rowsOf()).map(({ current_value, valuation_source, units }) => ({
      current_value,
      valuation_source,
      units,
    }));
    expect(twice).toEqual(once);
  });

  test('a manual asset gets exactly the rows it got before', async () => {
    // Same steps on a manual and on a cash-like asset that is switched back: rows must match.
    const manualRows = await rowsOf();
    expect(await InvestAssetService.recalculateCashValuationFrom(assetId, day(2026, 1, 1))).toBe(0);
    expect(await rowsOf()).toEqual(manualRows);
  });

  test('a full sale, then a new purchase', async () => {
    await setMode('cash');
    await addTrx(day(2026, 5, 10), 'S', 858, 808);
    await addTrx(day(2026, 6, 2), 'B', 300, 300);
    await InvestAssetService.applyCashValuation(user.user_id, assetId);

    const values = await valuesByMonth();
    expect(values[5]).toEqual([0, 'auto']);
    expect(values[6]).toEqual([300, 'auto']);
  });

  test('a backdated transaction before the first month', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    await addTrx(day(2025, 11, 20), 'B', 500, 500);

    const rows = await prisma.invest_asset_evo_snapshot.findMany({
      where: { invest_assets_asset_id: assetId, year: 2025, month: { in: [11, 12] } },
      orderBy: { month: 'asc' },
    });
    expect(rows.map((row) => [Number(row.current_value) / 100, row.valuation_source])).toEqual([
      [500, 'auto'],
      [500, 'auto'],
    ]);
    const values = await valuesByMonth();
    expect(values[1]).toEqual([1500, 'auto']);
    // February is typed, so March onwards still carry on from €1,050.
    expect(values[2]).toEqual([1050, 'observed']);
    expect(values[3]).toEqual([1058, 'auto']);
  });

  test('deleting every transaction brings computed months back to zero', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    const transactions = await prisma.invest_transactions.findMany({
      where: { invest_assets_asset_id: assetId },
      orderBy: { date_timestamp: 'desc' },
    });
    for (const trx of transactions) {
      await InvestTransactionsService.deleteTransaction(user.user_id, trx.transaction_id);
    }
    const values = await valuesByMonth();
    expect(values[1]).toEqual([0, 'auto']);
    expect(values[2]).toEqual([1050, 'observed']);
    expect(values[6]).toEqual([1050, 'auto']);
    const preview = await InvestAssetService.getCashValuationPreview(user.user_id, assetId);
    expect(preview.months).toEqual([]);
  });

  test('a future transaction is left out until its month', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    await addTrx(day(2026, 8, 1), 'B', 1000, 1000);

    expect((await valuesByMonth())[6]).toEqual([858, 'auto']);
    const preview = await InvestAssetService.getCashValuationPreview(user.user_id, assetId);
    expect(preview.months.at(-1)).toMatchObject({ month: 6, computed_value: 858 });
  });

  test('cash, manual and cash again', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    await setMode('manual');
    await InvestAssetService.updateAssetValue(user.user_id, assetId, 870, 6, 2026, false);
    await setMode('cash');

    const preview = await InvestAssetService.getCashValuationPreview(user.user_id, assetId);
    expect(preview.months.at(-1)).toMatchObject({ result: 'keep', current_value: 870 });
    expect(preview.typed_count).toBe(2);
  });

  test('returns of a cash-like asset have no data warnings', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId, true);
    const stats = await InvestAssetService.getAssetStatsForUser(user.user_id);

    expect(stats.monthly_snapshots.every((snap) => snap.validation_status === 'valid')).toBe(true);
    expect(stats.return_metrics.global.portfolio_return.data_issues).toEqual([]);
    expect(stats.return_metrics.global.portfolio_return.status).toBe('ok');
    expect(stats.total_current_value).toBe(808);
  });

  test('backups keep the valuation mode and the value sources', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    const backup = JSON.parse(JSON.stringify(await BackupManager.createBackup(user.user_id)));
    // An older backup has no valuation mode for its assets.
    const oldBackup = JSON.parse(JSON.stringify(backup));
    for (const asset of oldBackup.invest_assets) asset.valuation_mode = undefined;
    for (const snap of oldBackup.invest_asset_evo_snapshot) snap.valuation_source = undefined;

    await UserService.restoreUser(user.user_id, backup);
    let asset = await prisma.invest_assets.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });
    assetId = asset.asset_id;
    expect(asset.valuation_mode).toBe('cash');
    expect((await valuesByMonth())[2]).toEqual([1050, 'observed']);
    expect((await valuesByMonth())[3]).toEqual([1058, 'auto']);

    await UserService.restoreUser(user.user_id, oldBackup);
    asset = await prisma.invest_assets.findFirstOrThrow({ where: { users_user_id: user.user_id } });
    assetId = asset.asset_id;
    expect(asset.valuation_mode).toBe('manual');
    expect((await valuesByMonth())[3]).toEqual([1058, 'legacy']);
  });

  test('ten years of monthly interest apply quickly', async () => {
    await setMode('cash');
    for (let index = 0; index < 120; index++) {
      const year = 2016 + Math.floor(index / 12);
      const month = (index % 12) + 1;
      await prisma.invest_transactions.create({
        data: {
          date_timestamp: day(year, month, 28),
          units: 1,
          fees_taxes_amount: 0,
          fees_taxes_units: 0,
          total_price: 0,
          note: 'interest',
          type: 'I',
          invest_assets_asset_id: assetId,
          created_at: 0,
          updated_at: 0,
        },
      });
    }
    const started = Date.now();
    const result = await InvestAssetService.applyCashValuation(user.user_id, assetId);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(result.months.length).toBeGreaterThan(120);
    expect(
      result.months.find((month) => month.year === 2025 && month.month === 12)?.computed_value
    ).toBe(120);
    // February 2026 is typed (€1,050), so the end still carries on from it.
    expect(result.months.at(-1)?.computed_value).toBe(858);
  }, 60_000);
  test('a typed month can go back to its calculated value', async () => {
    await setMode('cash');
    await InvestAssetService.applyCashValuation(user.user_id, assetId);
    expect((await valuesByMonth())[2]).toEqual([1050, 'observed']);

    await InvestAssetService.useCalculatedValue(user.user_id, assetId, 2, 2026);

    const values = await valuesByMonth();
    expect(values[2]).toEqual([1000, 'auto']);
    expect(values[3]).toEqual([1008, 'auto']);
    expect(values[6]).toEqual([808, 'auto']);
  });

  test('only the owner can go back to the calculated value, and only on cash-like assets', async () => {
    const other = await UserService.createUser({
      username: 'other',
      password: '123',
      email: 'other@myfinbudget.com',
    });
    await expect(
      InvestAssetService.useCalculatedValue(user.user_id, assetId, 2, 2026)
    ).rejects.toThrow();
    await setMode('cash');
    const before = await rowsOf();
    await expect(
      InvestAssetService.useCalculatedValue(other.user_id, assetId, 2, 2026)
    ).rejects.toThrow();
    await expect(
      InvestAssetService.useCalculatedValue(user.user_id, assetId, 2, 2020)
    ).rejects.toThrow();
    expect(await rowsOf()).toEqual(before);
  });
});
