import { describe, expect, test } from 'vitest';
import type { TransactionFlowData } from '../../src/utils/ROICalculator.js';
import {
  calculateMarketValuation,
  getMonthClose,
  monthEndDate,
  priceToValueCents,
} from '../../src/utils/marketValuation.js';

const at = (year: number, month: number, day = 15) =>
  new Date(year, month - 1, day, 12).getTime() / 1000;

let nextId = 1;
const trx = (year: number, month: number, type: 'B' | 'S', units: number): TransactionFlowData => ({
  transaction_id: nextId++,
  date_timestamp: at(year, month),
  trx_type: type,
  total_price: 0,
  units,
  fees_taxes_amount: 0,
  fees_taxes_units: 0,
  asset_id: 1,
});

const closes = [
  { date: '2026-01-30', close: 10 },
  { date: '2026-02-27', close: 20 },
  { date: '2026-03-31', close: 30 },
  { date: '2026-05-29', close: 50 },
];

describe('Market valuation', () => {
  test('month end dates', () => {
    expect(monthEndDate(2026, 2)).toBe('2026-02-28');
    expect(monthEndDate(2028, 2)).toBe('2028-02-29');
    expect(monthEndDate(2026, 12)).toBe('2026-12-31');
  });

  test('a month uses its last close, and has none when the gap is too long', () => {
    expect(getMonthClose(closes, 2026, 1)).toBe(10);
    expect(getMonthClose(closes, 2026, 3)).toBe(30);
    // April has no close and March 31 is within 10 days of April 1.
    expect(getMonthClose(closes, 2026, 4)).toBe(30);
    expect(getMonthClose(closes, 2025, 12)).toBeNull();
    expect(getMonthClose([{ date: '2026-01-02', close: 1 }], 2026, 3)).toBeNull();
  });

  test('a price in another currency has no value yet', () => {
    expect(priceToValueCents(2, 10.005, 'EUR', 'EUR')).toBe(2001);
    expect(priceToValueCents(2, 10, 'USD', 'EUR')).toBeNull();
    expect(priceToValueCents(0, 10, 'USD', 'EUR')).toBeNull();
    expect(priceToValueCents(0, 10, 'EUR', 'EUR')).toBe(0);
  });

  test('values units held × close, keeps typed months and marks months without a price', () => {
    const months = calculateMarketValuation({
      transactions: [trx(2026, 1, 'B', 10), trx(2026, 3, 'B', 5), trx(2026, 5, 'S', 15)],
      existing: [
        { month: 2, year: 2026, current_value: 22_200, valuation_source: 'observed' },
        { month: 3, year: 2026, current_value: 100, valuation_source: 'carried' },
      ],
      closes,
      priceCurrency: 'EUR',
      mainCurrency: 'EUR',
      fromMonth: 1,
      fromYear: 2026,
      toMonth: 6,
      toYear: 2026,
    });
    expect(
      months.map((month) => [month.month, month.units, month.computed_value, month.result])
    ).toEqual([
      [1, 10, 100, 'add'],
      [2, 10, 200, 'keep'],
      [3, 15, 450, 'replace'],
      [4, 15, 450, 'add'],
      // Sold out: worth nothing, even without a price.
      [5, 0, 0, 'add'],
      [6, 0, 0, 'add'],
    ]);

    const noPrice = calculateMarketValuation({
      transactions: [trx(2026, 1, 'B', 10)],
      existing: [],
      closes: [],
      priceCurrency: 'EUR',
      mainCurrency: 'EUR',
      fromMonth: 1,
      fromYear: 2026,
      toMonth: 1,
      toYear: 2026,
    });
    expect(noPrice[0]).toMatchObject({ result: 'missing', computed_value: null, price: null });
  });

  test('replaceTyped replaces typed months', () => {
    const [month] = calculateMarketValuation({
      transactions: [trx(2026, 2, 'B', 1)],
      existing: [{ month: 2, year: 2026, current_value: 5000, valuation_source: 'legacy' }],
      closes,
      priceCurrency: 'EUR',
      mainCurrency: 'EUR',
      fromMonth: 2,
      fromYear: 2026,
      toMonth: 2,
      toYear: 2026,
      replaceTyped: true,
    });
    expect(month).toMatchObject({ computed_value: 20, result: 'replace' });
  });
});
