import { describe, expect, test } from 'vitest';
import { MYFIN } from '../../src/consts.js';
import {
  type AnnualReportTransaction,
  buildAnnualReportFromTransactions,
} from '../../src/services/investReportService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';

const timestamp = (year: number, month: number, day: number) =>
  DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, day));

const trx = (
  overrides: Partial<AnnualReportTransaction> & {
    transaction_id: number;
    trx_type: string;
  }
): AnnualReportTransaction => ({
  asset_broker: 'Broker',
  asset_id: 1,
  asset_name: 'Example ETF',
  asset_ticker: 'ETF',
  asset_type: 'etf',
  date_timestamp: timestamp(2025, 1, 1),
  fees_taxes_amount: 0,
  fees_taxes_units: 0,
  note: '',
  total_price: 0,
  units: 0,
  ...overrides,
});

describe('investReportService FIFO annual report', () => {
  test('matches one buy lot to one sell', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
      }),
      trx({
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 600,
        units: 4,
      }),
    ]);

    expect(report.summary.total_invested).toBe(1000);
    expect(report.summary.total_withdrawn).toBe(600);
    expect(report.summary.realized_gain_loss).toBe(200);
    expect(report.assets[0].sells[0].fifo_matches).toMatchObject([
      {
        acquisition_cost: 400,
        gain_loss: 200,
        matched_units: 4,
        proceeds: 600,
      },
    ]);
  });

  test('matches a sell across multiple buy lots', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 500,
        units: 5,
      }),
      trx({
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 750,
        units: 5,
      }),
      trx({
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1200,
        units: 8,
      }),
    ]);

    const matches = report.assets[0].sells[0].fifo_matches;
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      acquisition_cost: 500,
      gain_loss: 250,
      matched_units: 5,
      proceeds: 750,
    });
    expect(matches[1]).toMatchObject({
      acquisition_cost: 450,
      gain_loss: 0,
      matched_units: 3,
      proceeds: 450,
    });
    expect(report.summary.realized_gain_loss).toBe(250);
  });

  test('prior-year sells consume lots before the report year', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2023, 1, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2024, 1, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 480,
        units: 4,
      }),
      trx({
        date_timestamp: timestamp(2025, 1, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 450,
        units: 3,
      }),
    ]);

    expect(report.assets[0].sells).toHaveLength(1);
    expect(report.assets[0].sells[0].fifo_matches[0]).toMatchObject({
      acquisition_cost: 300,
      gain_loss: 150,
      matched_units: 3,
    });
  });

  test('prior-year unmatched sells are consumed silently until report-year data is affected', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2024, 2, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 250,
        units: 3,
      }),
    ]);

    expect(report.assets).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  test('matches a same-day sell to a buy that was entered after it', () => {
    const date = timestamp(2025, 1, 1);
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: date,
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 200,
        units: 2,
      }),
      trx({
        date_timestamp: date,
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 2,
      }),
    ]);

    expect(report.assets[0].sells[0].fifo_matches[0]).toMatchObject({
      buy_transaction: expect.objectContaining({ transaction_id: 2 }),
      gain_loss: 100,
      matched_units: 2,
    });
    expect(report.warnings).toEqual([]);
  });

  test('allocates buy and sell fees proportionally', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
        fees_taxes_amount: 20,
      }),
      trx({
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 600,
        units: 4,
        fees_taxes_amount: 12,
      }),
    ]);

    expect(report.summary.fees).toBe(32);
    expect(report.summary.realized_gain_loss).toBe(180);
    expect(report.assets[0].sells[0].fifo_matches[0]).toMatchObject({
      acquisition_cost: 400,
      acquisition_fees: 8,
      allocated_fees: 20,
      gain_loss: 180,
      proceeds: 600,
      sell_fees: 12,
    });
  });

  test('warns when sell units cannot be fully matched', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 200,
        units: 2,
      }),
      trx({
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 500,
        units: 5,
      }),
    ]);

    expect(report.assets[0].sells[0].unmatched_units).toBe(3);
    expect(report.warnings).toEqual([
      expect.objectContaining({
        asset_id: 1,
        code: 'UNMATCHED_SELL_UNITS',
        transaction_id: 2,
        units: 3,
      }),
    ]);
  });

  test('two sells across the year boundary only report the one inside the selected year', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 2,
      }),
      trx({
        date_timestamp: DateTimeUtils.getUnixTimestampFromDate(new Date(2025, 11, 31, 23, 30)),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 60,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2026, 1, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 70,
        units: 1,
      }),
    ]);

    expect(report.assets[0].sells.map((sell) => sell.transaction_id)).toEqual([2]);
    expect(report.summary.realized_gain_loss).toBe(10);
  });

  test('keeps FIFO queues separate per asset', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        asset_id: 1,
        date_timestamp: timestamp(2024, 1, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        asset_id: 2,
        asset_name: 'Other ETF',
        date_timestamp: timestamp(2023, 1, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 10,
        units: 1,
      }),
      trx({
        asset_id: 1,
        date_timestamp: timestamp(2025, 1, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 150,
        units: 1,
      }),
    ]);

    expect(report.assets).toHaveLength(1);
    expect(report.assets[0].sells[0].fifo_matches[0]).toMatchObject({
      acquisition_cost: 100,
      buy_transaction: expect.objectContaining({ transaction_id: 1 }),
      gain_loss: 50,
    });
  });
});

describe('investReportService FIFO lots follow holdings', () => {
  test('units received as INCOME become a zero-cost lot in date order', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2023, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2023, 6, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.INCOME,
        units: 2,
      }),
      trx({
        date_timestamp: timestamp(2024, 1, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 2400,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 4,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1500,
        units: 12,
      }),
    ]);

    const matches = report.assets[0].sells[0].fifo_matches;
    expect(matches).toEqual([
      expect.objectContaining({
        acquisition_cost: 1000,
        buy_transaction: expect.objectContaining({ transaction_id: 1, trx_type: 'B' }),
        gain_loss: 250,
        matched_units: 10,
      }),
      expect.objectContaining({
        acquisition_cost: 0,
        buy_transaction: expect.objectContaining({ transaction_id: 2, trx_type: 'I' }),
        gain_loss: 250,
        matched_units: 2,
      }),
    ]);
    expect(report.summary.realized_gain_loss).toBe(500);
    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'ZERO_COST_INCOME_LOT', transaction_id: 2, units: 2 }),
    ]);
  });

  test('INCOME units net of fee units are fully sellable without unmatched units', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2024, 6, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.INCOME,
        units: 1,
        fees_taxes_amount: 0.28,
        fees_taxes_units: 0.28,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1290,
        units: 10.72,
      }),
    ]);

    const sell = report.assets[0].sells[0];
    expect(sell.unmatched_units).toBe(0);
    expect(sell.fifo_matches[1]).toMatchObject({ acquisition_cost: 0, matched_units: 0.72 });
    expect(report.summary.realized_gain_loss).toBe(290);
    expect(report.warnings.map((warning) => warning.code)).toEqual(['ZERO_COST_INCOME_LOT']);
  });

  test('cash INCOME (dividends) does not create a lot', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2024, 6, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.INCOME,
        total_price: 5,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 220,
        units: 2,
      }),
    ]);

    expect(report.assets[0].sells[0].unmatched_units).toBe(1);
    expect(report.summary.realized_gain_loss).toBe(10);
  });

  test('COST units are taken from the oldest lot without a gain or loss', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2024, 6, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.COST,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2024, 7, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 2000,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 4,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1900,
        units: 19,
      }),
    ]);

    const sell = report.assets[0].sells[0];
    expect(sell.fifo_matches).toEqual([
      expect.objectContaining({ acquisition_cost: 900, matched_units: 9, proceeds: 900 }),
      expect.objectContaining({ acquisition_cost: 2000, matched_units: 10, proceeds: 1000 }),
    ]);
    expect(sell.unmatched_units).toBe(0);
    expect(report.summary.realized_gain_loss).toBe(-1000);
    // Prior-year COST units adjust lots silently: they do not affect this year's figures directly.
    expect(report.warnings).toEqual([]);
  });

  test('selected-year COST units warn and reduce lots for later sells', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 2,
      }),
      trx({
        date_timestamp: timestamp(2025, 2, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.COST,
        units: 1,
        total_price: 50,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 120,
        units: 2,
      }),
    ]);

    expect(report.assets[0].sells[0]).toMatchObject({ unmatched_units: 1 });
    expect(report.summary.other_costs).toBe(50);
    expect(report.warnings.map((warning) => warning.code)).toEqual([
      'COST_UNITS_REMOVED',
      'UNMATCHED_SELL_UNITS',
    ]);
  });

  test('BUY fees paid in units are folded into the lot cost per unit', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
        fees_taxes_amount: 10,
        fees_taxes_units: 0.1,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1100,
        units: 9.9,
      }),
    ]);

    const sell = report.assets[0].sells[0];
    expect(sell.unmatched_units).toBe(0);
    expect(sell.fifo_matches[0]).toMatchObject({
      acquisition_cost: 1000,
      acquisition_fees: 0,
      gain_loss: 100,
      matched_units: 9.9,
    });
    // Prior-year transaction: no warning, and its unit-fee value is not counted as a cash fee.
    expect(report.summary.transaction_fees).toBe(0);
    expect(report.warnings).toEqual([]);
  });

  test('SELL fees paid in units leave the lots after the sale without a gain or loss', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
      }),
      trx({
        date_timestamp: timestamp(2025, 2, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 600,
        units: 5,
        fees_taxes_amount: 60,
        fees_taxes_units: 0.5,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 600,
        units: 5,
      }),
    ]);

    const [firstSell, secondSell] = report.assets[0].sells;
    expect(firstSell.fifo_matches[0]).toMatchObject({ gain_loss: 100, sell_fees: 0 });
    expect(firstSell.internal_fee_units).toBe(0.5);
    expect(secondSell.fifo_matches[0]).toMatchObject({ acquisition_cost: 450, matched_units: 4.5 });
    expect(secondSell.unmatched_units).toBe(0.5);
    expect(report.summary.internal_fee_units).toBe(0.5);
    expect(report.summary.transaction_fees).toBe(0);
    expect(report.warnings.map((warning) => warning.code)).toEqual([
      'INTERNAL_UNIT_FEES',
      'UNMATCHED_SELL_UNITS',
    ]);
  });

  test('a sell of exactly the units held matches every lot, whatever happened before', () => {
    // Deterministic pseudo-random histories. Holdings are computed with the same rules the app uses
    // for asset units, so a final sell of everything must match fully and leave nothing behind.
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const roundTo6 = (value: number) => Math.round(value * 1e6) / 1e6;

    for (let run = 0; run < 50; run++) {
      const transactions: AnnualReportTransaction[] = [];
      let held = 0;
      let id = 0;
      for (let step = 0; step < 30; step++) {
        const date = timestamp(2020 + Math.floor(step / 6), 1 + (step % 6) * 2, 1);
        const kind = random();
        if (kind < 0.4 || held < 1) {
          const units = roundTo6(1 + random() * 10);
          const feeUnits = random() < 0.2 ? roundTo6(random() * 0.1) : 0;
          transactions.push(
            trx({
              date_timestamp: date,
              transaction_id: ++id,
              trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
              total_price: units * 100,
              units,
              fees_taxes_units: feeUnits,
            })
          );
          held += units - feeUnits;
        } else if (kind < 0.55) {
          const units = roundTo6(random());
          transactions.push(
            trx({
              date_timestamp: date,
              transaction_id: ++id,
              trx_type: MYFIN.INVEST.TRX_TYPE.INCOME,
              units,
            })
          );
          held += units;
        } else if (kind < 0.65) {
          const units = roundTo6(Math.min(held, random() * 0.5));
          transactions.push(
            trx({
              date_timestamp: date,
              transaction_id: ++id,
              trx_type: MYFIN.INVEST.TRX_TYPE.COST,
              units,
            })
          );
          held -= units;
        } else {
          const units = roundTo6(held * random() * 0.6);
          const feeUnits = random() < 0.2 ? roundTo6(Math.min(held - units, 0.05)) : 0;
          transactions.push(
            trx({
              date_timestamp: date,
              transaction_id: ++id,
              trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
              total_price: units * 120,
              units,
              fees_taxes_units: feeUnits,
            })
          );
          held -= units + feeUnits;
        }
      }
      const finalUnits = roundTo6(held);
      transactions.push(
        trx({
          date_timestamp: timestamp(2026, 6, 1),
          transaction_id: ++id,
          trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
          total_price: 1,
          units: finalUnits,
        }),
        trx({
          date_timestamp: timestamp(2026, 7, 1),
          transaction_id: ++id,
          trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
          total_price: 1,
          units: 1,
        })
      );

      const report = buildAnnualReportFromTransactions(2026, transactions);
      const [sellAll, sellExtra] = report.assets[0].sells;
      const matchedUnits = sellAll.fifo_matches.reduce(
        (sum, match) => sum + match.matched_units,
        0
      );
      expect(sellAll.unmatched_units).toBe(0);
      expect(matchedUnits).toBeCloseTo(finalUnits, 5);
      expect(sellExtra.fifo_matches).toEqual([]);
      expect(sellExtra.unmatched_units).toBe(1);
    }
  });
});

describe('investReportService holding period', () => {
  test('flags matches held under 365 days and splits the gain', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 3, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2024, 3, 2),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 300,
        units: 2,
      }),
    ]);

    // 2024 is a leap year: 2024-03-01 to 2025-03-01 is 365 days, 2024-03-02 to 2025-03-01 is 364.
    expect(report.assets[0].sells[0].fifo_matches).toEqual([
      expect.objectContaining({ held_under_one_year: false, holding_days: 365, gain_loss: 50 }),
      expect.objectContaining({ held_under_one_year: true, holding_days: 364, gain_loss: 50 }),
    ]);
    expect(report.summary).toMatchObject({
      realized_gain_loss: 100,
      realized_gain_loss_over_one_year: 50,
      realized_gain_loss_under_one_year: 50,
    });
  });

  test('counts calendar days correctly across daylight saving changes', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2025, 4, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 100,
        units: 1,
      }),
    ]);

    expect(report.assets[0].sells[0].fifo_matches[0].holding_days).toBe(31);
  });

  test('a same-day sell has zero holding days', () => {
    const date = timestamp(2025, 5, 5);
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: date,
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 1,
      }),
      trx({
        date_timestamp: date,
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 90,
        units: 1,
      }),
    ]);

    expect(report.assets[0].sells[0].fifo_matches[0]).toMatchObject({
      gain_loss: -10,
      held_under_one_year: true,
      holding_days: 0,
    });
    expect(report.summary.realized_gain_loss_under_one_year).toBe(-10);
  });
});

describe('investReportService fees and totals', () => {
  test('separates deductible transaction fees from other costs', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2025, 1, 10),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
        fees_taxes_amount: 2,
      }),
      trx({
        date_timestamp: timestamp(2025, 2, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.COST,
        total_price: 10,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1200,
        units: 10,
        fees_taxes_amount: 3,
      }),
    ]);

    expect(report.summary).toMatchObject({
      fees: 15,
      other_costs: 10,
      realized_gain_loss: 195,
      transaction_fees: 5,
    });
    expect(report.assets[0].summary).toMatchObject({
      fees: 15,
      other_costs: 10,
      transaction_fees: 5,
    });
  });

  test('realized gain equals proceeds minus matched costs and allocated fees', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2023, 1, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1000,
        units: 10,
        fees_taxes_amount: 2,
      }),
      trx({
        date_timestamp: timestamp(2024, 2, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 1200,
        units: 10,
        fees_taxes_amount: 2,
      }),
      trx({
        date_timestamp: timestamp(2025, 1, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 1950,
        units: 15,
        fees_taxes_amount: 3,
      }),
      trx({
        date_timestamp: timestamp(2025, 6, 1),
        transaction_id: 4,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 700,
        units: 5,
        fees_taxes_amount: 1,
      }),
    ]);

    const matches = report.assets[0].sells.flatMap((sell) => sell.fifo_matches);
    const sum = (pick: (match: (typeof matches)[number]) => number) =>
      matches.reduce((total, match) => total + pick(match), 0);
    expect(sum((match) => match.proceeds)).toBeCloseTo(2650, 2);
    expect(sum((match) => match.acquisition_cost)).toBeCloseTo(2200, 2);
    expect(sum((match) => match.allocated_fees)).toBeCloseTo(8, 2);
    expect(report.summary.realized_gain_loss).toBe(442);
  });

  test('splitting a lot across sells keeps cent rounding consistent', () => {
    const report = buildAnnualReportFromTransactions(2025, [
      trx({
        date_timestamp: timestamp(2024, 1, 1),
        transaction_id: 1,
        trx_type: MYFIN.INVEST.TRX_TYPE.BUY,
        total_price: 100,
        units: 3,
      }),
      trx({
        date_timestamp: timestamp(2025, 1, 1),
        transaction_id: 2,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 33.34,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2025, 2, 1),
        transaction_id: 3,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 33.33,
        units: 1,
      }),
      trx({
        date_timestamp: timestamp(2025, 3, 1),
        transaction_id: 4,
        trx_type: MYFIN.INVEST.TRX_TYPE.SELL,
        total_price: 33.33,
        units: 1,
      }),
    ]);

    expect(report.summary.realized_gain_loss).toBe(0);
    expect(report.assets[0].sells.every((sell) => sell.unmatched_units === 0)).toBe(true);
  });
});
