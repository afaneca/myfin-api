import { describe, expect, test } from 'vitest';
import {
  DUPLICATE_WINDOW_SECONDS,
  type Duplicate,
  type ExistingTransaction,
  type ImportCandidate,
  accountsTouched,
  matchDuplicates,
} from '../../src/services/transactionImportService.js';

const ACCOUNT = 10;
const at = (date: string) => Date.parse(`${date}T09:00:00Z`) / 1000;

const row = (n: number, overrides: Partial<ImportCandidate> & { date?: string } = {}) => {
  const { date = '2026-12-01', ...rest } = overrides;
  return {
    row: n,
    dateTimestamp: at(date),
    amount: 2.5,
    description: 'Coffee',
    accountFromId: ACCOUNT,
    accountToId: null,
    ...rest,
  };
};
const income = { accountFromId: null, accountToId: ACCOUNT };
const transfer = (to: number) => ({ accountFromId: ACCOUNT, accountToId: to });

const existing = (
  id: number,
  date: string,
  overrides: Partial<ExistingTransaction> = {}
): ExistingTransaction => ({
  transactionId: id,
  dateTimestamp: at(date),
  amount: 2.5,
  description: 'COFFEE SHOP',
  accountFromId: ACCOUNT,
  accountToId: null,
  ...overrides,
});

const matchedTrx = (matches: Map<number, Duplicate>, n: number) => {
  const match = matches.get(n);
  return match?.kind === 'existing' ? match.trx.transactionId : undefined;
};
const matchedRow = (matches: Map<number, Duplicate>, n: number) => {
  const match = matches.get(n);
  return match?.kind === 'earlier_row' ? match.row : undefined;
};

describe('matchDuplicates', () => {
  test('matches same account, amount and direction on the same day', () => {
    expect(matchedTrx(matchDuplicates([row(1)], [existing(1, '2026-12-01')]), 1)).toBe(1);
  });

  test('allows for dates stored at local midnight, but not two days away', () => {
    // 2026-12-01 at local midnight in UTC+1 is 2026-11-30 23:00 UTC
    const localMidnight = Date.UTC(2026, 10, 30, 23) / 1000;
    expect(
      matchDuplicates([row(1)], [existing(1, '2026-12-01', { dateTimestamp: localMidnight })]).size
    ).toBe(1);
    expect(matchDuplicates([row(1)], [existing(1, '2026-11-29')]).size).toBe(0);
    expect(DUPLICATE_WINDOW_SECONDS).toBeLessThan(2 * 24 * 60 * 60);
  });

  test('ignores a different amount or direction', () => {
    const others = [
      existing(1, '2026-12-01', { amount: 2.51 }),
      existing(2, '2026-12-01', { accountFromId: null, accountToId: ACCOUNT }),
    ];
    expect(matchDuplicates([row(1)], others).size).toBe(0);
    expect(matchedTrx(matchDuplicates([row(1, income)], others), 1)).toBe(2);
  });

  test('each existing transaction matches one row, the closest date first', () => {
    const rows = [row(1, { date: '2026-12-02' }), row(2), row(3)];
    const matches = matchDuplicates(rows, [existing(1, '2026-12-01'), existing(2, '2026-12-02')]);
    expect(matchedTrx(matches, 1)).toBe(2);
    expect(matchedTrx(matches, 2)).toBe(1);
    // The third coffee has no transaction left, but repeats the second row of the same day
    expect(matchedRow(matches, 3)).toBe(2);
  });

  test('a row repeated in the same batch is flagged once it has been seen', () => {
    const rows = [
      row(1),
      row(2, { description: '  coffee ' }),
      row(3, { description: 'Tea' }),
      row(4, { date: '2026-12-02' }),
      row(5, { amount: 3 }),
      row(6, income),
      row(7, transfer(20)),
      row(8),
    ];
    const matches = matchDuplicates(rows, []);
    expect(matchedRow(matches, 1)).toBeUndefined();
    expect(matchedRow(matches, 2)).toBe(1);
    // Different description, date, amount, direction or accounts: not the same row
    for (const n of [3, 4, 5, 6, 7]) expect(matches.has(n)).toBe(false);
    expect(matchedRow(matches, 8)).toBe(1);
  });

  test("a row is compared with its own accounts, even when it isn't the imported one's", () => {
    // A rule made the row an expense of account 30
    const moved = row(1, { accountFromId: 30 });
    expect(
      matchedTrx(matchDuplicates([moved], [existing(1, '2026-12-01', { accountFromId: 30 })]), 1)
    ).toBe(1);
    expect(matchDuplicates([moved], [existing(2, '2026-12-01')]).size).toBe(0);
    expect(accountsTouched(ACCOUNT, [moved])).toEqual([ACCOUNT, 30]);
  });

  test('a transfer row matches either side recorded on its own', () => {
    const toSavings = row(1, transfer(20));
    const asExpense = existing(1, '2026-12-01');
    const asIncome = existing(2, '2026-12-01', { accountFromId: null, accountToId: 20 });
    const elsewhere = existing(3, '2026-12-01', { accountFromId: 20 });
    expect(matchedTrx(matchDuplicates([toSavings], [asExpense]), 1)).toBe(1);
    expect(matchedTrx(matchDuplicates([toSavings], [asIncome]), 1)).toBe(2);
    expect(matchDuplicates([toSavings], [elsewhere]).size).toBe(0);
    // Two transfers: both accounts must be the same, in the same direction
    const toB = existing(4, '2026-12-01', { accountToId: 20 });
    const toC = existing(5, '2026-12-01', { accountToId: 30 });
    const fromB = existing(6, '2026-12-01', { accountFromId: 20, accountToId: ACCOUNT });
    expect(matchedTrx(matchDuplicates([toSavings], [toB]), 1)).toBe(4);
    expect(matchDuplicates([toSavings], [toC]).size).toBe(0);
    expect(matchDuplicates([toSavings], [fromB]).size).toBe(0);
    // A plain expense row still matches a transfer MyFin recorded out of the account
    expect(matchedTrx(matchDuplicates([row(1)], [toC]), 1)).toBe(5);
    expect(accountsTouched(ACCOUNT, [toSavings, row(2)])).toEqual([ACCOUNT, 20]);
  });

  test('confirmed differences only set aside the matches they name', () => {
    const coffee = existing(1, '2026-12-01');
    const savedByFirstImport = existing(2, '2026-12-01');
    // The user said row 1 isn't transaction 1: it is imported
    expect(matchDuplicates([row(1, { notDuplicateOf: [1] })], [coffee]).size).toBe(0);
    // Retrying the same import: it now matches the copy the first call saved
    const retry = matchDuplicates([row(1, { notDuplicateOf: [1] })], [coffee, savedByFirstImport]);
    expect(matchedTrx(retry, 1)).toBe(2);

    // Two identical coffees the user confirmed are both real
    const twice = [row(1), row(2, { keepRepeatedRow: true })];
    expect(matchDuplicates(twice, []).size).toBe(0);
    // Retried after both were saved: each matches one of the saved copies
    const replay = matchDuplicates(twice, [coffee, savedByFirstImport]);
    expect([matchedTrx(replay, 1), matchedTrx(replay, 2)].sort()).toEqual([1, 2]);
  });

  test('a retried import finds every row it saved, even next to a similar transaction', () => {
    // Row 1 matches transaction 1 (30 hours earlier) and is skipped; row 2 has none and is saved
    const rows = [row(1, { date: '2026-12-02' }), row(2, { date: '2026-12-03' })];
    const old = existing(1, '2026-12-02', { dateTimestamp: at('2026-12-02') - 30 * 60 * 60 });
    const first = matchDuplicates(rows, [old]);
    expect(matchedTrx(first, 1)).toBe(1);
    expect(first.has(2)).toBe(false);
    // On a retry row 1 is closer to row 2's saved copy than to transaction 1, but the copy goes
    // back to row 2 (same date) and row 1 keeps transaction 1: nothing is imported again
    const copy = existing(2, '2026-12-03');
    const retry = matchDuplicates(rows, [old, copy]);
    expect(matchedTrx(retry, 1)).toBe(1);
    expect(matchedTrx(retry, 2)).toBe(2);
  });

  test('a saved row goes back to the row with the same accounts, not one that only shares one', () => {
    // Row 1 is an expense, row 2 a transfer to Brokerage (40); MyFin has a transfer to Savings (30)
    const rows = [row(1), row(2, transfer(40))];
    const savings = existing(1, '2026-12-01', transfer(30));
    const first = matchDuplicates(rows, [savings]);
    expect(matchedTrx(first, 1)).toBe(1);
    expect(first.has(2)).toBe(false);
    // Both rows are as close to row 2's saved copy, which goes back to row 2 (same accounts)
    const copy = existing(2, '2026-12-01', transfer(40));
    const retry = matchDuplicates(rows, [copy, savings]);
    expect(matchedTrx(retry, 1)).toBe(1);
    expect(matchedTrx(retry, 2)).toBe(2);
  });
});
