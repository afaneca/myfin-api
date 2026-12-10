import { describe, expect, test } from 'vitest';
import {
  type AccountBalance,
  DUPLICATE_WINDOW_SECONDS,
  type Duplicate,
  type ExistingTransaction,
  MAX_IMPORT_ROWS,
  type PlannedRow,
  type StoredTransaction,
  balanceUntil,
  compareWithBank,
  endOfDay,
  findDuplicates,
  importInputSchema,
  localDate,
  planRow,
  projectBalances,
  rowAccounts,
  rowEffectCents,
  rowTimestamp,
  startOfDay,
  storedEffectCents,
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
  const planned = (n: number, overrides: Record<string, unknown> = {}, zone = 'UTC'): PlannedRow =>
    planRow(n, ACCOUNT, row(overrides), {}, [], zone);
  const account: AccountBalance = { accountId: ACCOUNT, name: 'Checking', currentCents: 100_000 };
  const utc = (y: number, m: number, d: number, h = 0, min = 0) =>
    Date.UTC(y, m - 1, d, h, min) / 1000;
  const NOW = utc(2026, 12, 10, 15);
  /** A row as the import stores it. */
  const asStored = (r: PlannedRow): StoredTransaction => ({
    dateTimestamp: r.dateTimestamp,
    amountCents: Math.round(r.amount * 100),
    type: r.type === 'expense' ? 'E' : r.type === 'income' ? 'I' : 'T',
    accountFromId: r.accountFromId,
    accountToId: r.accountToId,
  });

  test('rows move money out of or into each account, in cents', () => {
    expect(rowEffectCents(ACCOUNT, planned(0, { amount: 0.1 }))).toBe(-10);
    expect(rowEffectCents(ACCOUNT, planned(0, { amount: 0.2, type: 'income' }))).toBe(20);
    const transfer = planned(0, { amount: 12.34, transfer_account_id: 20 });
    expect(rowEffectCents(ACCOUNT, transfer)).toBe(-1234);
    expect(rowEffectCents(20, transfer)).toBe(1234);
    expect(rowEffectCents(30, transfer)).toBe(0);
  });

  test("stored transactions use MyFin's balance rule, also for stored rows", () => {
    const trx = (type: string, from: number | null, to: number | null): StoredTransaction => ({
      dateTimestamp: 0,
      amountCents: 500,
      type,
      accountFromId: from,
      accountToId: to,
    });
    expect(storedEffectCents(ACCOUNT, trx('E', ACCOUNT, null))).toBe(-500);
    expect(storedEffectCents(ACCOUNT, trx('I', null, ACCOUNT))).toBe(500);
    expect(storedEffectCents(ACCOUNT, trx('T', ACCOUNT, 20))).toBe(-500);
    expect(storedEffectCents(ACCOUNT, trx('T', 20, ACCOUNT))).toBe(500);
    for (const r of [
      planned(0, { amount: 1.23 }),
      planned(1, { amount: 4.56, type: 'income' }),
      planned(2, { amount: 7.89, transfer_account_id: 20 }),
      planned(3, { amount: 7.89, type: 'income', transfer_account_id: 20 }),
    ]) {
      expect(storedEffectCents(ACCOUNT, asStored(r))).toBe(rowEffectCents(ACCOUNT, r));
    }
  });

  test('balances before and after, in cents', () => {
    const savings = { accountId: 20, name: 'Savings', currentCents: 5_000 };
    expect(
      projectBalances(
        [account, savings],
        [
          { ...account, currentCents: 94_970 },
          { ...savings, currentCents: 10_000 },
        ]
      )
    ).toEqual([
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

  // Hand-worked (and checked against the tz database): a day's first and last second, as UTC
  const days: Array<[string, string, number, number]> = [
    ['UTC', '2026-07-10', utc(2026, 7, 10), utc(2026, 7, 11) - 1],
    ['Pacific/Honolulu', '2026-07-10', utc(2026, 7, 10, 10), utc(2026, 7, 11, 10) - 1],
    ['Europe/Lisbon', '2026-07-10', utc(2026, 7, 9, 23), utc(2026, 7, 10, 23) - 1],
    ['Europe/Lisbon', '2026-01-15', utc(2026, 1, 15), utc(2026, 1, 16) - 1],
    // Clocks go forward at 01:00 UTC: a 23 hour day
    ['Europe/Lisbon', '2026-03-29', utc(2026, 3, 29), utc(2026, 3, 29, 23) - 1],
    ['America/New_York', '2026-07-10', utc(2026, 7, 10, 4), utc(2026, 7, 11, 4) - 1],
    ['America/New_York', '2026-01-15', utc(2026, 1, 15, 5), utc(2026, 1, 16, 5) - 1],
    // Clocks go back at 06:00 UTC: a 25 hour day
    ['America/New_York', '2026-11-01', utc(2026, 11, 1, 4), utc(2026, 11, 2, 5) - 1],
    ['Asia/Tokyo', '2026-07-10', utc(2026, 7, 9, 15), utc(2026, 7, 10, 15) - 1],
    ['Pacific/Auckland', '2026-01-15', utc(2026, 1, 14, 11), utc(2026, 1, 15, 11) - 1],
    ['Pacific/Auckland', '2026-07-10', utc(2026, 7, 9, 12), utc(2026, 7, 10, 12) - 1],
    ['Pacific/Kiritimati', '2026-07-10', utc(2026, 7, 9, 10), utc(2026, 7, 10, 10) - 1],
    // Midnight is skipped: Sep 6 starts at 01:00, so Sep 5 runs to 03:59:59 UTC
    ['America/Santiago', '2026-09-05', utc(2026, 9, 5, 4), utc(2026, 9, 6, 4) - 1],
    ['America/Santiago', '2026-09-06', utc(2026, 9, 6, 4), utc(2026, 9, 7, 3) - 1],
    // Clocks go back at midnight: Apr 4 has 23:00 twice, Apr 5 starts once
    ['America/Santiago', '2026-04-04', utc(2026, 4, 4, 3), utc(2026, 4, 5, 4) - 1],
    ['America/Havana', '2026-03-07', utc(2026, 3, 7, 5), utc(2026, 3, 8, 5) - 1],
    ['America/Havana', '2026-03-08', utc(2026, 3, 8, 5), utc(2026, 3, 9, 4) - 1],
    // Midnight happens twice on Nov 1: the day starts at the first one
    ['America/Havana', '2026-11-01', utc(2026, 11, 1, 4), utc(2026, 11, 2, 5) - 1],
    ['Asia/Beirut', '2026-03-28', utc(2026, 3, 27, 22), utc(2026, 3, 28, 22) - 1],
    ['Asia/Beirut', '2026-03-29', utc(2026, 3, 28, 22), utc(2026, 3, 29, 21) - 1],
  ];
  test.each(days)('a day in %s: %s', (zone, date, start, end) => {
    expect(startOfDay(date, zone)).toBe(start);
    expect(endOfDay(date, zone)).toBe(end);
    expect(localDate(start, zone)).toBe(date);
    expect(localDate(start - 1, zone)).not.toBe(date);
    expect(localDate(end, zone)).toBe(date);
    expect(localDate(end + 1, zone)).not.toBe(date);
    // A row for that date is stored on that date there
    expect(localDate(rowTimestamp(date, zone), zone)).toBe(date);
  });

  test('a row is stored at noon of its date in the timezone, noon UTC by default', () => {
    expect(planned(0, { date: '2026-01-10' }).dateTimestamp).toBe(utc(2026, 1, 10, 12));
    // Noon UTC is already Jan 11 in Auckland (UTC+13); noon there is 23:00 UTC on Jan 9
    expect(planned(0, { date: '2026-01-10' }, 'Pacific/Auckland').dateTimestamp).toBe(
      utc(2026, 1, 9, 23)
    );
    expect(planned(0, { date: '2026-07-10' }, 'Pacific/Honolulu').dateTimestamp).toBe(
      utc(2026, 7, 10, 22)
    );
  });

  // The offset from UTC (hours) on the bank day D = 2026-07-10 and the day after
  const zones: Array<[string, number, number]> = [
    ['UTC', 0, 0],
    ['Pacific/Honolulu', -10, -10],
    ['Europe/Lisbon', 1, 1],
    ['America/New_York', -4, -4],
    ['Asia/Tokyo', 9, 9],
    ['Pacific/Auckland', 12, 12],
    ['Pacific/Kiritimati', 14, 14],
  ];
  test.each(zones)('a dated balance in %s counts what that day holds', (zone, offD, offNext) => {
    const midnight = (day: number, offset: number) => utc(2026, 7, day) - offset * 3600;
    const trx = (at: number, cents: number, type: string, from: number | null, to: number | null) =>
      ({
        dateTimestamp: at,
        amountCents: cents,
        type,
        accountFromId: from,
        accountToId: to,
      }) as StoredTransaction;
    const existing = [
      trx(midnight(9, offD), 100_000, 'I', null, ACCOUNT), // the day before: counts
      trx(midnight(10, offD), 2_000, 'E', ACCOUNT, null), // the day, at its start: counts
      trx(midnight(11, offNext) - 1, 555, 'T', ACCOUNT, 20), // the day's last second: counts
      trx(midnight(1, offD), 333, 'T', 20, ACCOUNT), // earlier, transfer in: counts
      trx(midnight(11, offNext), 700, 'E', ACCOUNT, null), // the next day: left out
      trx(utc(2027, 1, 1, 12), 10_000, 'I', null, ACCOUNT), // future-dated: left out
    ];
    // 1000 - 20 - 5.55 + 3.33
    expect(balanceUntil(ACCOUNT, existing, endOfDay('2026-07-10', zone))).toEqual({
      cents: 97_778,
      later: 2,
    });

    const rows = [
      planned(0, { date: '2026-07-10', amount: 1.11 }, zone),
      planned(1, { date: '2026-07-11', amount: 50, type: 'income' }, zone),
      planned(2, { date: '2026-07-09', amount: 20 }, zone),
    ];
    // Row 3 repeats the Jul 10 expense of 20, so it isn't imported
    const duplicates = findDuplicates(rows, [
      {
        transactionId: 1,
        dateTimestamp: midnight(10, offD),
        amount: 20,
        description: 'Shop',
        accountFromId: ACCOUNT,
        accountToId: null,
      },
    ]);
    expect([...duplicates.keys()]).toEqual([3]);
    const stored = [...existing, ...rows.filter((r) => !duplicates.has(r.row)).map(asStored)];
    const check = (bankBalance: number) =>
      compareWithBank({
        accountId: ACCOUNT,
        name: 'Checking',
        stored,
        bankBalance,
        bankDate: '2026-07-10',
        timeZone: zone,
        now: NOW,
      });
    // 977.78 - 1.11; the Jul 11 income row is left out
    expect(check(976.67)).toMatchObject({
      myfin_balance: 976.67,
      discrepancy: 0,
      status: 'matches',
      timezone: zone,
      as_of: '2026-07-10',
    });
    const off = check(980);
    expect(off).toMatchObject({ discrepancy: 3.33, status: 'differs' });
    expect(off.summary).toContain('the bank shows 3.33 more than MyFin');
    expect(off.notes).toEqual([
      '3 transaction(s) dated after 2026-07-10, imported rows included, are left out of this comparison.',
    ]);
  });

  test('without a date it compares with the balance up to now, as MyFin keeps it', () => {
    const stored: StoredTransaction[] = [
      {
        dateTimestamp: utc(2026, 12, 1),
        amountCents: 50_000,
        type: 'I',
        accountFromId: null,
        accountToId: ACCOUNT,
      },
      {
        dateTimestamp: NOW + 1,
        amountCents: 100,
        type: 'E',
        accountFromId: ACCOUNT,
        accountToId: null,
      },
      {
        dateTimestamp: NOW + 2,
        amountCents: 999,
        type: 'E',
        accountFromId: ACCOUNT,
        accountToId: null,
      },
      asStored(planned(0, { date: '2026-12-10', amount: 0.5 })),
      asStored(planned(1, { date: '2026-12-11', amount: 9 })),
    ];
    const check = compareWithBank({
      accountId: ACCOUNT,
      name: 'Checking',
      stored,
      bankBalance: 498.5,
      timeZone: 'UTC',
      now: NOW,
    });
    // 500 - 1 (at now + 1 second, like MyFin's recalculation) - 0.5 (today's row at noon UTC)
    expect(check).toMatchObject({ as_of: null, myfin_balance: 498.5, status: 'matches' });
    expect(check.notes).toEqual([
      '2 transaction(s) dated in the future, imported rows included, are left out of this comparison.',
    ]);
  });

  test('timezone names are checked', () => {
    const base = {
      account_id: 1,
      rows: [{ date: '2026-07-10', description: 'x', amount: 1, type: 'expense' }],
    };
    expect(importInputSchema.safeParse({ ...base, timezone: 'Europe/Lisbon' }).success).toBe(true);
    expect(importInputSchema.safeParse({ ...base, timezone: 'Mars/Base' }).success).toBe(false);
  });
});
