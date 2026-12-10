import { describe, expect, test } from 'vitest';
import {
  type AccountBalance,
  DUPLICATE_WINDOW_SECONDS,
  type Duplicate,
  type ExistingTransaction,
  MAX_IMPORT_ROWS,
  type PlannedRow,
  compareWithBank,
  dayCutoff,
  findDuplicates,
  importInputSchema,
  onOrBefore,
  planRow,
  projectBalances,
  rowAccounts,
  rowEffectCents,
  transactionImportTools,
} from '../../../src/mcp/tools/transactionImport.js';
import { ToolInputError } from '../../../src/mcp/tools/types.js';
import { dateToTimestamp } from '../../../src/mcp/tools/writeTools.js';

const ACCOUNT = 10;
const row = (overrides: Record<string, unknown> = {}) =>
  importInputSchema.shape.rows.element.parse({
    date: '2026-12-01',
    description: 'Coffee',
    amount: 2.5,
    type: 'expense',
    ...overrides,
  });

const parse = (args: unknown) => importInputSchema.safeParse(args);

describe('import tool list', () => {
  test('preview is read-only for every grant, import needs full access and confirmation', () => {
    const [preview, importTool] = transactionImportTools;
    expect(preview.name).toBe('preview_transaction_import');
    expect(preview.access).toBe('read');
    expect(preview.annotations?.readOnlyHint).toBe(true);
    expect(importTool.name).toBe('import_transactions');
    expect(importTool.access).toBe('write');
    expect(importTool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(importTool.description).toMatch(/preview_transaction_import first/);
    expect(importTool.description).toMatch(/explicit confirmation/);
    for (const tool of transactionImportTools) {
      expect(tool.description, tool.name).toMatch(/screenshot/);
      expect(tool.description, tool.name).toMatch(/YYYY-MM-DD/);
      expect(tool.description, tool.name).toMatch(/ask the user/i);
    }
  });
});

describe('import input', () => {
  test('accepts rows with absolute dates, positive amounts and expense or income', () => {
    expect(parse({ account_id: ACCOUNT, rows: [row()] }).success).toBe(true);
    expect(row().include_duplicate).toBe(false);
    expect(row().tag_ids).toEqual([]);
  });

  test('refuses relative dates, negative or zero amounts, more decimals and other types', () => {
    const bad = [
      { date: 'yesterday' },
      { date: '2026-02-30' },
      { date: '01/12/2026' },
      { amount: -2.5 },
      { amount: 0 },
      { amount: 2.555 },
      { type: 'transfer' },
      { description: '   ' },
    ];
    for (const overrides of bad) {
      const result = parse({
        account_id: ACCOUNT,
        rows: [{ date: '2026-12-01', description: 'x', amount: 1, type: 'expense', ...overrides }],
      });
      expect(result.success, JSON.stringify(overrides)).toBe(false);
    }
  });

  test(`takes 1 to ${MAX_IMPORT_ROWS} rows`, () => {
    const rows = (n: number) =>
      Array.from({ length: n }, () => ({
        date: '2026-12-01',
        description: 'x',
        amount: 1,
        type: 'expense',
      }));
    expect(parse({ account_id: ACCOUNT, rows: rows(MAX_IMPORT_ROWS) }).success).toBe(true);
    expect(parse({ account_id: ACCOUNT, rows: rows(MAX_IMPORT_ROWS + 1) }).success).toBe(false);
    expect(parse({ account_id: ACCOUNT, rows: [] }).success).toBe(false);
  });
});

describe('planRow', () => {
  test('uses the rule suggestion like the web import', () => {
    const planned = planRow(
      0,
      ACCOUNT,
      row(),
      {
        matching_rule: 7,
        selectedCategoryID: 3,
        selectedEntityID: 4,
        selectedAccountFromID: ACCOUNT,
        selectedAccountToID: null,
        isEssential: true,
      },
      []
    );
    expect(planned).toMatchObject({
      row: 1,
      type: 'expense',
      accountFromId: ACCOUNT,
      accountToId: null,
      categoryId: 3,
      entityId: 4,
      isEssential: true,
      matchingRuleId: 7,
      dateTimestamp: dateToTimestamp('2026-12-01'),
    });
  });

  test('a rule that assigns a destination account makes it a transfer', () => {
    const planned = planRow(
      0,
      ACCOUNT,
      row({ is_essential: true }),
      { selectedAccountFromID: ACCOUNT, selectedAccountToID: 20 },
      []
    );
    expect(planned).toMatchObject({ type: 'transfer', accountToId: 20, isEssential: false });
  });

  test('row overrides win, and null clears a suggestion', () => {
    const suggestion = {
      selectedCategoryID: 3,
      selectedEntityID: 4,
      selectedAccountFromID: 20,
      selectedAccountToID: ACCOUNT,
    };
    const planned = planRow(
      1,
      ACCOUNT,
      row({ type: 'income', category_id: null, entity_id: 9, transfer_account_id: null }),
      suggestion,
      ['trip']
    );
    expect(planned).toMatchObject({
      row: 2,
      type: 'income',
      accountFromId: null,
      accountToId: ACCOUNT,
      categoryId: null,
      entityId: 9,
      tagNames: ['trip'],
    });

    const transfer = planRow(0, ACCOUNT, row({ transfer_account_id: 30 }), {}, []);
    expect(transfer).toMatchObject({ type: 'transfer', accountFromId: ACCOUNT, accountToId: 30 });
  });

  test('without a suggestion the row goes in or out of the imported account', () => {
    expect(planRow(0, ACCOUNT, row(), {}, [])).toMatchObject({
      type: 'expense',
      accountFromId: ACCOUNT,
      accountToId: null,
    });
    expect(planRow(0, ACCOUNT, row({ type: 'income' }), {}, [])).toMatchObject({
      type: 'income',
      accountFromId: null,
      accountToId: ACCOUNT,
    });
  });

  test('refuses a transfer to the imported account itself', () => {
    expect(() => planRow(0, ACCOUNT, row({ transfer_account_id: ACCOUNT }), {}, [])).toThrow(
      ToolInputError
    );
  });
});

describe('findDuplicates', () => {
  const planned = (
    n: number,
    overrides: Record<string, unknown> = {},
    suggestion = {}
  ): PlannedRow => planRow(n, ACCOUNT, row(overrides), suggestion, []);
  const existing = (
    id: number,
    date: string,
    overrides: Partial<ExistingTransaction> = {}
  ): ExistingTransaction => ({
    transactionId: id,
    dateTimestamp: dateToTimestamp(date),
    amount: 2.5,
    description: 'COFFEE SHOP',
    accountFromId: ACCOUNT,
    accountToId: null,
    ...overrides,
  });
  const matchedTrx = (matches: Map<number, Duplicate>, rowNumber: number) => {
    const match = matches.get(rowNumber);
    return match?.kind === 'existing' ? match.trx.transactionId : undefined;
  };
  const matchedRow = (matches: Map<number, Duplicate>, rowNumber: number) => {
    const match = matches.get(rowNumber);
    return match?.kind === 'row' ? match.row.row : undefined;
  };

  test('matches same account, amount and direction on the same day', () => {
    const matches = findDuplicates([planned(0)], [existing(1, '2026-12-01')]);
    expect(matchedTrx(matches, 1)).toBe(1);
  });

  test('allows for dates stored at local midnight, but not two days away', () => {
    // 2026-12-01 at local midnight in UTC+1 is 2026-11-30 23:00 UTC
    const localMidnight = Date.UTC(2026, 10, 30, 23) / 1000;
    expect(
      findDuplicates([planned(0)], [existing(1, '2026-12-01', { dateTimestamp: localMidnight })])
        .size
    ).toBe(1);
    expect(findDuplicates([planned(0)], [existing(1, '2026-11-29')]).size).toBe(0);
    expect(DUPLICATE_WINDOW_SECONDS).toBeLessThan(2 * 24 * 60 * 60);
  });

  test('ignores a different amount or direction', () => {
    const others = [
      existing(1, '2026-12-01', { amount: 2.51 }),
      existing(2, '2026-12-01', { accountFromId: null, accountToId: ACCOUNT }),
    ];
    expect(findDuplicates([planned(0)], others).size).toBe(0);
    expect(matchedTrx(findDuplicates([planned(0, { type: 'income' })], others), 1)).toBe(2);
  });

  test('each existing transaction matches one row, the closest date first', () => {
    const rows = [planned(0, { date: '2026-12-02' }), planned(1), planned(2)];
    const matches = findDuplicates(rows, [existing(1, '2026-12-01'), existing(2, '2026-12-02')]);
    expect(matchedTrx(matches, 1)).toBe(2);
    expect(matchedTrx(matches, 2)).toBe(1);
    // The third coffee has no transaction left, but repeats the second row of the same day
    expect(matchedRow(matches, 3)).toBe(2);
  });

  test('a row repeated in the same import is flagged once it has been seen', () => {
    const rows = [
      planned(0),
      planned(1, { description: '  coffee ' }),
      planned(2, { description: 'Tea' }),
      planned(3, { date: '2026-12-02' }),
      planned(4, { amount: 3 }),
      planned(5, { type: 'income' }),
      planned(6, { transfer_account_id: 20 }),
      planned(7),
    ];
    const matches = findDuplicates(rows, []);
    expect(matchedRow(matches, 1)).toBeUndefined();
    expect(matchedRow(matches, 2)).toBe(1);
    // Different description, date, amount, direction or accounts: not the same row
    for (const n of [3, 4, 5, 6, 7]) expect(matches.has(n)).toBe(false);
    expect(matchedRow(matches, 8)).toBe(1);
  });

  test('a row the rules send to another account is compared with that account', () => {
    // The rule makes the row an expense of account 30, so the imported account isn't involved
    const moved = planned(0, {}, { selectedAccountFromID: 30 });
    expect(moved).toMatchObject({ accountFromId: 30, accountToId: null });
    const matches = findDuplicates([moved], [existing(1, '2026-12-01', { accountFromId: 30 })]);
    expect(matchedTrx(matches, 1)).toBe(1);
    expect(findDuplicates([moved], [existing(2, '2026-12-01')]).size).toBe(0);
    expect(rowAccounts(ACCOUNT, [moved])).toEqual([ACCOUNT, 30]);
  });

  test('a transfer row matches either side recorded on its own', () => {
    const transfer = planned(0, { transfer_account_id: 20 });
    const asExpense = existing(1, '2026-12-01');
    const asIncome = existing(2, '2026-12-01', { accountFromId: null, accountToId: 20 });
    const elsewhere = existing(3, '2026-12-01', { accountFromId: 20 });
    expect(matchedTrx(findDuplicates([transfer], [asExpense]), 1)).toBe(1);
    expect(matchedTrx(findDuplicates([transfer], [asIncome]), 1)).toBe(2);
    expect(findDuplicates([transfer], [elsewhere]).size).toBe(0);
    // Two transfers: both accounts must be the same, in the same direction
    const toB = existing(4, '2026-12-01', { accountToId: 20 });
    const toC = existing(5, '2026-12-01', { accountToId: 30 });
    const fromB = existing(6, '2026-12-01', { accountFromId: 20, accountToId: ACCOUNT });
    expect(matchedTrx(findDuplicates([transfer], [toB]), 1)).toBe(4);
    expect(findDuplicates([transfer], [toC]).size).toBe(0);
    expect(findDuplicates([transfer], [fromB]).size).toBe(0);
    // A plain expense row still matches a transfer MyFin recorded out of the account
    expect(matchedTrx(findDuplicates([planned(0)], [toC]), 1)).toBe(5);
    expect(rowAccounts(ACCOUNT, [transfer, planned(1)])).toEqual([ACCOUNT, 20]);
  });
});

describe('balance check', () => {
  const planned = (n: number, overrides: Record<string, unknown> = {}): PlannedRow =>
    planRow(n, ACCOUNT, row(overrides), {}, []);
  const account: AccountBalance = { accountId: ACCOUNT, name: 'Checking', currentCents: 100_000 };
  const savings: AccountBalance = { accountId: 20, name: 'Savings', currentCents: 5_000 };
  const none = { effectCents: 0, count: 0 };

  test('rows move money out of or into each account, in cents', () => {
    expect(rowEffectCents(ACCOUNT, planned(0, { amount: 0.1 }))).toBe(-10);
    expect(rowEffectCents(ACCOUNT, planned(0, { amount: 0.2, type: 'income' }))).toBe(20);
    const transfer = planned(0, { amount: 12.34, transfer_account_id: 20 });
    expect(rowEffectCents(ACCOUNT, transfer)).toBe(-1234);
    expect(rowEffectCents(20, transfer)).toBe(1234);
    expect(rowEffectCents(30, transfer)).toBe(0);
  });

  test('projects each touched account without floating point drift', () => {
    // 0.1 + 0.2 in floats is 0.30000000000000004
    const rows = [
      planned(0, { amount: 0.1 }),
      planned(1, { amount: 0.2 }),
      planned(2, { amount: 50, transfer_account_id: 20 }),
    ];
    expect(projectBalances([account, savings], rows)).toEqual([
      {
        account_id: ACCOUNT,
        name: 'Checking',
        current_balance: 1000,
        change: -50.3,
        projected_balance: 949.7,
      },
      { account_id: 20, name: 'Savings', current_balance: 50, change: 50, projected_balance: 100 },
    ]);
  });

  test('matches when the bank shows the balance after the rows', () => {
    const rows = [planned(0, { amount: 20.5 }), planned(1, { amount: 100, type: 'income' })];
    expect(compareWithBank(account, rows, 1079.5, undefined, none)).toMatchObject({
      myfin_balance: 1079.5,
      discrepancy: 0,
      status: 'matches',
    });
  });

  test('reports how much more or less the bank shows', () => {
    const rows = [planned(0, { amount: 20.5 })];
    const more = compareWithBank(account, rows, 1000.01, undefined, none);
    expect(more).toMatchObject({ discrepancy: 20.51, status: 'differs' });
    expect(more.summary).toContain('the bank shows 20.51 more than MyFin');
    const less = compareWithBank(account, rows, 900, undefined, none);
    expect(less).toMatchObject({ discrepancy: -79.5, status: 'differs' });
    expect(less.summary).toContain('79.5 less');
  });

  test('only the rows given are counted, so skipped duplicates are left out', () => {
    // The caller passes the rows that will be imported; a skipped one doesn't change the balance
    const kept = [planned(0, { amount: 10 })];
    expect(compareWithBank(account, kept, 990, undefined, none).status).toBe('matches');
  });

  test('a dated bank balance leaves out later transactions and rows', () => {
    const rows = [
      planned(0, { date: '2026-12-01', amount: 10 }),
      planned(1, { date: '2026-12-02', amount: 5 }),
    ];
    // MyFin has 30 of income and 2 expenses after Dec 1: their net effect is +25
    const later = { effectCents: 2_500, count: 3 };
    const check = compareWithBank(account, rows, 965, '2026-12-01', later);
    // 1000 now, minus 25 added after Dec 1, minus the Dec 1 row of 10
    expect(check).toMatchObject({ as_of: '2026-12-01', myfin_balance: 965, status: 'matches' });
    expect(check.notes.join(' ')).toContain('3 MyFin transaction(s) dated after 2026-12-01');
    expect(check.notes.join(' ')).toContain('1 row(s) dated after 2026-12-01');
  });

  test('a day is cut off the same way for stored transactions and rows', () => {
    const at = (day: number, hour: number) => Date.UTC(2026, 6, day, hour) / 1000;
    const day = '2026-07-10';
    expect(dayCutoff(day)).toBe(at(10, 12));
    // Rows and MCP transactions are stored at noon UTC of their day
    expect(onOrBefore(dateToTimestamp('2026-07-09'), day)).toBe(true);
    expect(onOrBefore(dateToTimestamp(day), day)).toBe(true);
    expect(onOrBefore(dateToTimestamp('2026-07-11'), day)).toBe(false);
    // The web app stores the user's local midnight: Jul 10 in Lisbon (UTC+1) and New York (UTC-4)
    expect(onOrBefore(at(9, 23), day)).toBe(true);
    expect(onOrBefore(at(10, 4), day)).toBe(true);
    // Jul 11 at local midnight is still Jul 10 in UTC for Lisbon, but it is the next day
    expect(onOrBefore(at(10, 23), day)).toBe(false);
    expect(onOrBefore(at(11, 4), day)).toBe(false);
    // The far ends: UTC-12 and UTC+11
    expect(onOrBefore(at(10, 12), day)).toBe(true);
    expect(onOrBefore(at(10, 13), day)).toBe(false);
  });

  test('rows on the bank balance day count, rows the day after do not', () => {
    const rows = [
      planned(0, { date: '2026-07-10', amount: 1 }),
      planned(1, { date: '2026-07-11', amount: 2 }),
    ];
    const check = compareWithBank(account, rows, 999, '2026-07-10', none);
    expect(check).toMatchObject({ myfin_balance: 999, status: 'matches' });
    expect(check.notes).toEqual([expect.stringContaining('1 row(s) dated after 2026-07-10')]);
  });

  test('without a date it says the comparison includes every transaction', () => {
    const check = compareWithBank(account, [], 1000, undefined, { effectCents: 999, count: 9 });
    expect(check).toMatchObject({ as_of: null, myfin_balance: 1000, status: 'matches' });
    expect(check.notes).toEqual([expect.stringContaining('No bank_balance_date was given')]);
  });
});
