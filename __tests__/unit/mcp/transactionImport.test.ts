import { describe, expect, test } from 'vitest';
import {
  DUPLICATE_WINDOW_SECONDS,
  type Duplicate,
  type ExistingTransaction,
  MAX_IMPORT_ROWS,
  type PlannedRow,
  findDuplicates,
  importInputSchema,
  planRow,
  rowAccounts,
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
    expect(rowAccounts(ACCOUNT, [transfer, planned(1)])).toEqual([ACCOUNT, 20]);
  });
});
