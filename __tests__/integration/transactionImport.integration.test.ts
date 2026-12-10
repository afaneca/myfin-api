import { beforeEach, describe, expect, test } from 'vitest';
import { MYFIN } from '../../src/consts.js';
import { createInternalApi } from '../../src/mcp/internalApi.js';
import AccountService from '../../src/services/accountService.js';
import TransactionImportService, {
  type ImportRow,
} from '../../src/services/transactionImportService.js';
import TransactionService from '../../src/services/transactionService.js';
import UserService from '../../src/services/userService.js';

const DAY = Date.UTC(2026, 10, 3, 9) / 1000;

const createUserWithAccount = async (username: string) => {
  const user = await UserService.createUser({
    username,
    password: '123',
    email: `${username}@myfinbudget.com`,
  });
  const account = await AccountService.createAccount(
    {
      name: `${username} checking`,
      type: MYFIN.ACCOUNT_TYPES.CHECKING,
      description: '',
      status: MYFIN.ACCOUNT_STATUS.ACTIVE,
      exclude_from_budgets: false,
      current_balance: 0,
      users_user_id: user.user_id,
    },
    user.user_id
  );
  return { user, accountId: Number(account.account_id) };
};

const addExpense = (userId: bigint, accountId: number, amount: number) =>
  TransactionService.createTransaction(userId, {
    account_from_id: BigInt(accountId),
    account_to_id: null,
    amount,
    category_id: null,
    date_timestamp: DAY,
    description: 'Coffee shop',
    entity_id: null,
    is_essential: false,
    tags: [],
    type: MYFIN.TRX_TYPES.EXPENSE,
  });

const countTransactions = async (userId: bigint) =>
  (await TransactionService.getFilteredTransactionsByForUser(userId, 0, 100, '')).results.length;

describe('Transaction import', () => {
  let me: Awaited<ReturnType<typeof createUserWithAccount>>;
  let other: Awaited<ReturnType<typeof createUserWithAccount>>;

  beforeEach(async () => {
    me = await createUserWithAccount('demo');
    other = await createUserWithAccount('other');
  });

  test("step1 flags rows MyFin already has, or that repeat an earlier row, only in the user's own data", async () => {
    await addExpense(me.user.user_id, me.accountId, 2.5);
    // The same transaction in another user's account must never be matched
    await addExpense(other.user.user_id, other.accountId, 7);
    const rows = [
      { date: DAY, description: 'COFFEE', amount: 2.5, type: MYFIN.TRX_TYPES.EXPENSE },
      { date: DAY, description: 'COFFEE', amount: 2.5, type: MYFIN.TRX_TYPES.EXPENSE },
      { date: DAY, description: 'Coffee shop', amount: 7, type: MYFIN.TRX_TYPES.EXPENSE },
    ];
    const api = createInternalApi(
      { userId: me.user.user_id, username: 'demo' },
      { allowWrites: false }
    );
    const step1 = await api.call<{ fillData: Array<{ possibleDuplicate: unknown }> }>(
      'POST /trxs/import/step1',
      { body: { account_id: me.accountId, trx_list: JSON.stringify(rows) } }
    );
    const flags = step1.fillData.map((fill) => fill.possibleDuplicate);
    expect(flags[0]).toMatchObject({ amount: 2.5, date_timestamp: DAY });
    expect(flags[1]).toEqual({ same_as_index: 0 });
    expect(flags[2]).toBeNull();
  });

  test('a dry run changes nothing and reports what the import then does', async () => {
    await addExpense(me.user.user_id, me.accountId, 2.5);
    const row = (n: number, amount: number): ImportRow => ({
      row: n,
      dateTimestamp: DAY,
      amount,
      description: 'Coffee',
      accountFromId: me.accountId,
      accountToId: null,
      categoryId: null,
      entityId: null,
      isEssential: false,
      tagNames: [],
    });
    const rows = [row(1, 2.5), row(2, 10)];

    const preview = await TransactionImportService.importTransactions(
      me.user.user_id,
      me.accountId,
      rows,
      { dryRun: true }
    );
    expect(preview.toImport.map((r) => r.row)).toEqual([2]);
    expect(preview.after[0].balanceCents).toBe(-1250);
    expect(await countTransactions(me.user.user_id)).toBe(1);

    const imported = await TransactionImportService.importTransactions(
      me.user.user_id,
      me.accountId,
      rows
    );
    expect(imported.createdIds).toHaveLength(1);
    expect(imported.after).toEqual(preview.after);
    expect(await countTransactions(me.user.user_id)).toBe(2);
  });

  test('importing the same rows again saves nothing', async () => {
    // Recorded elsewhere 30 hours before row 1, as another import with a time of day might
    await TransactionService.createTransaction(me.user.user_id, {
      account_from_id: BigInt(me.accountId),
      account_to_id: null,
      amount: 2.5,
      category_id: null,
      date_timestamp: DAY - 30 * 60 * 60,
      description: 'Coffee shop',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.EXPENSE,
    });
    const row = (n: number, dateTimestamp: number): ImportRow => ({
      row: n,
      dateTimestamp,
      amount: 2.5,
      description: 'Coffee',
      accountFromId: me.accountId,
      accountToId: null,
      categoryId: null,
      entityId: null,
      isEssential: false,
      tagNames: [],
    });
    const rows = [row(1, DAY), row(2, DAY + 24 * 60 * 60)];

    const first = await TransactionImportService.importTransactions(
      me.user.user_id,
      me.accountId,
      rows
    );
    expect(first.toImport.map((r) => r.row)).toEqual([2]);
    const retry = await TransactionImportService.importTransactions(
      me.user.user_id,
      me.accountId,
      rows
    );
    expect(retry.createdIds).toEqual([]);
    expect(await countTransactions(me.user.user_id)).toBe(2);
  });

  test('importing an expense and a transfer again saves nothing', async () => {
    const addAccount = async (name: string) =>
      Number(
        (
          await AccountService.createAccount(
            {
              name,
              type: MYFIN.ACCOUNT_TYPES.SAVINGS,
              description: '',
              status: MYFIN.ACCOUNT_STATUS.ACTIVE,
              exclude_from_budgets: false,
              current_balance: 0,
              users_user_id: me.user.user_id,
            },
            me.user.user_id
          )
        ).account_id
      );
    const savings = await addAccount('Savings');
    const brokerage = await addAccount('Brokerage');
    await TransactionService.createTransaction(me.user.user_id, {
      account_from_id: BigInt(me.accountId),
      account_to_id: BigInt(savings),
      amount: 50,
      category_id: null,
      date_timestamp: DAY,
      description: 'To savings',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.TRANSFER,
    });
    const row = (n: number, accountToId: number | null): ImportRow => ({
      row: n,
      dateTimestamp: DAY,
      amount: 50,
      description: accountToId ? 'To brokerage' : 'Groceries',
      accountFromId: me.accountId,
      accountToId,
      categoryId: null,
      entityId: null,
      isEssential: false,
      tagNames: [],
    });
    const rows = [row(1, null), row(2, brokerage)];

    const first = await TransactionImportService.importTransactions(
      me.user.user_id,
      me.accountId,
      rows
    );
    expect(first.toImport.map((r) => r.row)).toEqual([2]);
    const retry = await TransactionImportService.importTransactions(
      me.user.user_id,
      me.accountId,
      rows
    );
    expect(retry.createdIds).toEqual([]);
    expect(await countTransactions(me.user.user_id)).toBe(2);
  });

  test("refuses to import into another user's account", async () => {
    await expect(
      TransactionImportService.importTransactions(me.user.user_id, other.accountId, [
        {
          row: 1,
          dateTimestamp: DAY,
          amount: 1,
          description: 'x',
          accountFromId: other.accountId,
          accountToId: null,
          categoryId: null,
          entityId: null,
          isEssential: false,
          tagNames: [],
        },
      ])
    ).rejects.toThrow();
    expect(await countTransactions(other.user.user_id)).toBe(0);
  });
});
