import { describe, expect, test } from 'vitest';
import type { TransactionFlowData } from '../../src/utils/ROICalculator.js';
import {
  type ExistingValuation,
  calculateCashValuation,
  getCashBalanceChange,
} from '../../src/utils/cashValuation.js';

const at = (year: number, month: number, day = 15) =>
  new Date(year, month - 1, day, 12).getTime() / 1000;

let nextId = 1;
const trx = (
  year: number,
  month: number,
  type: 'B' | 'S' | 'I' | 'C',
  { price = 0, units = 0, fees = 0, feeUnits = 0, day = 15 } = {}
): TransactionFlowData => ({
  transaction_id: nextId++,
  date_timestamp: at(year, month, day),
  trx_type: type,
  total_price: price * 100,
  units,
  fees_taxes_amount: fees * 100,
  fees_taxes_units: feeUnits,
});

const typed = (
  year: number,
  month: number,
  value: number,
  source: ExistingValuation['valuation_source'] = 'observed'
): ExistingValuation => ({ year, month, current_value: value * 100, valuation_source: source });

const values = (months: ReturnType<typeof calculateCashValuation>) =>
  months.map((month) => month.computed_value);

describe('getCashBalanceChange', () => {
  test('money in, interest net of tax, money out and fees taken from the balance', () => {
    expect(getCashBalanceChange(trx(2025, 1, 'B', { price: 1000, units: 1000 })).change).toBe(
      100_000
    );
    expect(
      getCashBalanceChange(trx(2025, 1, 'I', { units: 10, fees: 2, feeUnits: 2 })).note
    ).toEqual({ interest: 800, money_in: 0, money_out: 0, fees: 0 });
    expect(getCashBalanceChange(trx(2025, 1, 'S', { price: 300, units: 300 })).change).toBe(
      -30_000
    );
    expect(getCashBalanceChange(trx(2025, 1, 'C', { units: 5 })).change).toBe(-500);
  });

  test('amounts paid from elsewhere leave the balance alone', () => {
    // Cash income left the asset, and an amount cost or buy fee was paid from another account.
    expect(getCashBalanceChange(trx(2025, 1, 'I', { price: 20 })).change).toBe(0);
    expect(getCashBalanceChange(trx(2025, 1, 'C', { price: 5 })).change).toBe(0);
    expect(
      getCashBalanceChange(trx(2025, 1, 'B', { price: 1000, units: 1000, fees: 3 })).change
    ).toBe(100_000);
  });

  test('a buy of 0 with units counts as interest', () => {
    expect(getCashBalanceChange(trx(2025, 1, 'B', { units: 4 })).note.interest).toBe(400);
  });
});

describe('calculateCashValuation', () => {
  test('month-end value is the previous value plus money in and interest, less money out and fees', () => {
    const months = calculateCashValuation({
      transactions: [
        trx(2025, 1, 'B', { price: 1000, units: 1000 }),
        trx(2025, 2, 'I', { units: 10, fees: 2, feeUnits: 2 }),
        trx(2025, 3, 'S', { price: 200, units: 200 }),
        trx(2025, 3, 'C', { units: 1 }),
      ],
      existing: [],
      fromMonth: 1,
      fromYear: 2025,
      toMonth: 5,
      toYear: 2025,
    });

    expect(values(months)).toEqual([1000, 1008, 807, 807, 807]);
    expect(months.map((month) => month.result)).toEqual(['add', 'add', 'add', 'add', 'add']);
    expect(months[2].note).toEqual({ interest: 0, money_in: 0, money_out: 200, fees: 1 });
  });

  test('a sale of every unit closes the balance at 0, even when it paid out interest too', () => {
    const months = calculateCashValuation({
      transactions: [
        trx(2025, 1, 'B', { price: 5000, units: 5000 }),
        trx(2025, 6, 'S', { price: 5100, units: 5000 }),
      ],
      existing: [],
      fromMonth: 1,
      fromYear: 2025,
      toMonth: 7,
      toYear: 2025,
    });

    expect(months.at(-2)?.computed_value).toBe(0);
    expect(months.at(-1)?.computed_value).toBe(0);
  });

  test('typed months are kept and the next months carry on from them', () => {
    const months = calculateCashValuation({
      transactions: [
        trx(2025, 1, 'B', { price: 1000, units: 1000 }),
        trx(2025, 3, 'I', { units: 10 }),
        trx(2025, 4, 'I', { units: 10 }),
      ],
      existing: [
        typed(2025, 1, 1000, 'generated'),
        typed(2025, 2, 1050),
        typed(2025, 3, 999, 'carried'),
        typed(2025, 4, 1100, 'legacy'),
      ],
      fromMonth: 1,
      fromYear: 2025,
      toMonth: 5,
      toYear: 2025,
    });

    expect(months.map((month) => month.result)).toEqual([
      'replace',
      'keep',
      'replace',
      'keep',
      'add',
    ]);
    // March carries on from February's €1,050; May from April's €1,100.
    expect(values(months)).toEqual([1000, 1000, 1060, 1070, 1100]);
    expect(months[1]).toMatchObject({ current_value: 1050, current_source: 'observed' });
  });

  test('replaceTyped replaces the typed months too', () => {
    const months = calculateCashValuation({
      transactions: [
        trx(2025, 1, 'B', { price: 1000, units: 1000 }),
        trx(2025, 3, 'I', { units: 10 }),
      ],
      existing: [typed(2025, 2, 1050), typed(2025, 3, 1060, 'legacy')],
      fromMonth: 1,
      fromYear: 2025,
      toMonth: 3,
      toYear: 2025,
      replaceTyped: true,
    });

    expect(months.map((month) => month.result)).toEqual(['add', 'replace', 'replace']);
    expect(values(months)).toEqual([1000, 1000, 1010]);
  });

  test('starts from a given value when recalculating from a later month', () => {
    const months = calculateCashValuation({
      transactions: [
        trx(2025, 1, 'B', { price: 1000, units: 1000 }),
        trx(2025, 6, 'B', { price: 500, units: 500 }),
      ],
      existing: [],
      fromMonth: 6,
      fromYear: 2025,
      toMonth: 6,
      toYear: 2025,
      startValue: 120_000,
    });

    expect(values(months)).toEqual([1700]);
    expect(months[0].note.money_in).toBe(500);
  });

  test('crosses the year end', () => {
    const months = calculateCashValuation({
      transactions: [
        trx(2024, 11, 'B', { price: 100, units: 100 }),
        trx(2025, 1, 'I', { units: 1 }),
      ],
      existing: [],
      fromMonth: 11,
      fromYear: 2024,
      toMonth: 2,
      toYear: 2025,
    });

    expect(months.map((month) => `${month.year}-${month.month}`)).toEqual([
      '2024-11',
      '2024-12',
      '2025-1',
      '2025-2',
    ]);
    expect(values(months)).toEqual([100, 100, 101, 101]);
  });
});
