import type { invest_transactions_type } from '../../src/generated/prisma/client.js';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import InvestAssetService from '../../src/services/investAssetService.js';
import InvestTransactionsService from '../../src/services/investTransactionsService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';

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
});
