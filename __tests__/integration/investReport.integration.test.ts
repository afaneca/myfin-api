import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import app from '../../src/app.js';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import type { invest_transactions_type } from '../../src/generated/prisma/client.js';
import InvestAssetService from '../../src/services/investAssetService.js';
import InvestTransactionsService from '../../src/services/investTransactionsService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';

describe('Invest annual report endpoint', () => {
  let baseUrl: string;
  let server: Server;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 31, 18, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  test('returns annual FIFO report data for authenticated user', async () => {
    const user = await UserService.createUser({
      username: 'report-user',
      password: '123',
      email: 'report@myfinbudget.com',
    });
    const login = await UserService.attemptLogin('report-user', '123', false);
    const asset = await InvestAssetService.createAsset(user.user_id, {
      name: 'World ETF',
      type: MYFIN.INVEST.ASSET_TYPE.ETF,
      ticker: 'WRLD',
      units: 0,
      broker: 'BROKER1',
    });

    await InvestTransactionsService.createTransaction(
      user.user_id,
      asset.asset_id,
      DateTimeUtils.getUnixTimestampFromDate(new Date(2024, 0, 15)),
      'prior buy',
      1000,
      10,
      10,
      0,
      MYFIN.INVEST.TRX_TYPE.BUY as invest_transactions_type
    );
    await InvestAssetService.updateAssetValue(user.user_id, asset.asset_id, 1200, 12, 2024);

    await InvestTransactionsService.createTransaction(
      user.user_id,
      asset.asset_id,
      DateTimeUtils.getUnixTimestampFromDate(new Date(2025, 1, 15)),
      'selected buy',
      750,
      5,
      5,
      0,
      MYFIN.INVEST.TRX_TYPE.BUY as invest_transactions_type
    );
    await InvestTransactionsService.createTransaction(
      user.user_id,
      asset.asset_id,
      DateTimeUtils.getUnixTimestampFromDate(new Date(2025, 2, 15)),
      'selected sell',
      1400,
      8,
      14,
      0,
      MYFIN.INVEST.TRX_TYPE.SELL as invest_transactions_type
    );
    await InvestAssetService.updateAssetValue(user.user_id, asset.asset_id, 2000, 12, 2025);

    const response = await fetch(`${baseUrl}/invest/reports/annual/2025`, {
      headers: {
        authusername: 'report-user',
        sessionkey: login.sessionkey,
      },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.year).toBe(2025);
    expect(body.summary.total_invested).toBe(750);
    expect(body.summary.total_withdrawn).toBe(1400);
    expect(body.summary.fees).toBe(19);
    expect(body.summary.realized_gain_loss).toBe(578);
    expect(body.summary.beginning_value).toBe(1200);
    expect(body.summary.ending_value).toBe(2000);
    expect(body.assets[0]).toMatchObject({
      asset_id: Number(asset.asset_id),
      name: 'World ETF',
      ticker: 'WRLD',
      type: MYFIN.INVEST.ASSET_TYPE.ETF,
    });
    expect(body.assets[0].buys).toHaveLength(1);
    expect(body.assets[0].sells[0].fifo_matches).toEqual([
      expect.objectContaining({
        acquisition_cost: 800,
        acquisition_fees: 8,
        buy_transaction: expect.objectContaining({ transaction_id: expect.any(Number) }),
        gain_loss: 578,
        matched_units: 8,
        proceeds: 1400,
        sell_fees: 14,
      }),
    ]);
  });

  test('keeps FIFO lots in line with the asset units the app calculates', async () => {
    const user = await UserService.createUser({
      username: 'report-lots-user',
      password: '123',
      email: 'report-lots@myfinbudget.com',
    });
    const login = await UserService.attemptLogin('report-lots-user', '123', false);
    const asset = await InvestAssetService.createAsset(user.user_id, {
      name: 'Lots ETF',
      type: MYFIN.INVEST.ASSET_TYPE.ETF,
      ticker: 'LOTS',
      units: 0,
      broker: 'BROKER1',
    });
    const addTrx = (
      date: Date,
      type: string,
      totalPrice: number,
      units: number,
      feesAmount = 0,
      feesUnits = 0
    ) =>
      InvestTransactionsService.createTransaction(
        user.user_id,
        asset.asset_id,
        DateTimeUtils.getUnixTimestampFromDate(date),
        '',
        totalPrice,
        units,
        feesAmount,
        feesUnits,
        type as invest_transactions_type
      );

    await addTrx(new Date(2024, 0, 10), MYFIN.INVEST.TRX_TYPE.BUY, 1000, 10, 2);
    // Units received with tax withheld in units: 1 received, 0.25 deducted.
    await addTrx(new Date(2024, 5, 1), MYFIN.INVEST.TRX_TYPE.INCOME, 0, 1, 0.25, 0.25);
    // Platform fee charged in units.
    await addTrx(new Date(2024, 8, 1), MYFIN.INVEST.TRX_TYPE.COST, 0, 0.5);
    // Same-day sell entered before its buy.
    await addTrx(new Date(2025, 1, 3), MYFIN.INVEST.TRX_TYPE.SELL, 1500, 10, 3);
    await addTrx(new Date(2025, 1, 3), MYFIN.INVEST.TRX_TYPE.BUY, 600, 4);
    // Custody fee: an other cost, not part of gain/loss.
    await addTrx(new Date(2025, 5, 1), MYFIN.INVEST.TRX_TYPE.COST, 5, 0);

    const heldUnits = Number(
      (
        await prisma.invest_assets.findUniqueOrThrow({
          where: { asset_id: asset.asset_id },
          select: { units: true },
        })
      ).units
    );
    expect(heldUnits).toBeCloseTo(4.25, 6);
    await addTrx(new Date(2025, 10, 1), MYFIN.INVEST.TRX_TYPE.SELL, 850, heldUnits);

    const response = await fetch(`${baseUrl}/invest/reports/annual/2025`, {
      headers: { authusername: 'report-lots-user', sessionkey: login.sessionkey },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    const [firstSell, lastSell] = body.assets[0].sells;
    // Lot 1 has 9.5 units left after the COST, then the 0.75 income units, then 4 units from the same-day buy.
    expect(firstSell.fifo_matches).toEqual([
      expect.objectContaining({
        acquisition_cost: 950,
        acquisition_fees: 1.9,
        held_under_one_year: false,
        matched_units: 9.5,
        proceeds: 1425,
      }),
      expect.objectContaining({
        acquisition_cost: 0,
        buy_transaction: expect.objectContaining({ trx_type: 'I' }),
        held_under_one_year: true,
        matched_units: 0.5,
        proceeds: 75,
      }),
    ]);
    expect(firstSell.unmatched_units).toBe(0);
    expect(lastSell.unmatched_units).toBe(0);
    expect(lastSell.fifo_matches).toEqual([
      expect.objectContaining({ acquisition_cost: 0, matched_units: 0.25 }),
      expect.objectContaining({ acquisition_cost: 600, matched_units: 4, holding_days: 271 }),
    ]);
    expect(body.summary).toMatchObject({
      fees: 8,
      other_costs: 5,
      realized_gain_loss: 795.1,
      realized_gain_loss_over_one_year: 520.25,
      realized_gain_loss_under_one_year: 274.85,
      transaction_fees: 3,
    });
    expect(body.warnings.map((warning: { code: string }) => warning.code)).toEqual([
      'ZERO_COST_INCOME_LOT',
    ]);
  });
});
