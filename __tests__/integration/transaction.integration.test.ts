import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import AccountService from '../../src/services/accountService.js';
import TransactionService from '../../src/services/transactionService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';
import ConvertUtils from '../../src/utils/convertUtils.js';
import {
  assertAccountBalanceAtMonth,
  assertCurrentAccountBalance,
  expectThrowErrorCode,
} from './utils/testUtils.js';

describe('Transaction tests', () => {
  let user: { user_id: bigint; username: string };
  let account1: { account_id: bigint; name: string };
  let account2: { account_id: bigint; name: string };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    user = await UserService.createUser({
      username: 'demo',
      password: '123',
      email: 'demo@myfinbudget.com',
    });

    account1 = await AccountService.createAccount(
      {
        name: 'test',
        type: MYFIN.ACCOUNT_TYPES.CHECKING,
        description: '',
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        exclude_from_budgets: false,
        current_balance: 0,
        users_user_id: user.user_id,
      },
      user.user_id
    );

    account2 = await AccountService.createAccount(
      {
        name: 'test2',
        type: MYFIN.ACCOUNT_TYPES.CHECKING,
        description: '',
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        exclude_from_budgets: false,
        current_balance: 0,
        users_user_id: user.user_id,
      },
      user.user_id
    );
  });

  test.each([
    [12, 2025],
    [2, 2024],
  ])(
    'monthly transaction pages include every type and exclude adjacent months (%i/%i)',
    async (month, year) => {
      const start = DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1));
      const end = DateTimeUtils.getUnixTimestampFromDate(new Date(year, month, 1));
      const entries = [
        [start - 1, MYFIN.TRX_TYPES.INCOME],
        [start, MYFIN.TRX_TYPES.INCOME],
        [start + 1, MYFIN.TRX_TYPES.EXPENSE],
        [end - 1, MYFIN.TRX_TYPES.TRANSFER],
        [end, MYFIN.TRX_TYPES.INCOME],
      ] as const;
      for (const [date, type] of entries) {
        await TransactionService.createTransaction(user.user_id, {
          account_from_id: type === MYFIN.TRX_TYPES.INCOME ? null : account1.account_id,
          account_to_id: type === MYFIN.TRX_TYPES.EXPENSE ? null : account2.account_id,
          amount: 10,
          category_id: null,
          date_timestamp: date,
          description: 'Monthly test',
          entity_id: null,
          is_essential: false,
          tags: [],
          type,
        });
      }

      const first = await TransactionService.getFilteredTransactionsByForUser(
        user.user_id,
        0,
        2,
        '',
        month,
        year
      );
      const second = await TransactionService.getFilteredTransactionsByForUser(
        user.user_id,
        1,
        2,
        '',
        month,
        year
      );
      expect(Number(first.filtered_count)).toBe(3);
      expect(Number(second.filtered_count)).toBe(3);
      const results = [...first.results, ...second.results];
      expect(results.map((trx) => Number(trx.date_timestamp))).toEqual([end - 1, start + 1, start]);
      expect(results.map((trx) => trx.type)).toEqual(['T', 'E', 'I']);

      const searched = await TransactionService.getFilteredTransactionsByForUser(
        user.user_id,
        0,
        10,
        'missing',
        month,
        year
      );
      expect(Number(searched.filtered_count)).toBe(0);
      expect(searched.results).toEqual([]);
      const unfiltered = await TransactionService.getFilteredTransactionsByForUser(
        user.user_id,
        0,
        10,
        ''
      );
      expect(Number(unfiltered.filtered_count)).toBe(5);
    }
  );

  test('When transactions are added, updated or removed, account balance is recalculated accordingly', async () => {
    // Create income transaction
    const trx1 = await TransactionService.createTransaction(user.user_id, {
      account_from_id: null,
      account_to_id: account1.account_id,
      amount: 10,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'test 1',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.INCOME,
    });

    // Assert balance is 10
    await assertCurrentAccountBalance(account1.account_id, 10.0);

    // Create income transaction
    const trx2 = await TransactionService.createTransaction(user.user_id, {
      account_from_id: null,
      account_to_id: account1.account_id,
      amount: 125.5,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'test 2',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.INCOME,
    });

    // Assert balance is 10 + 125.5 = 135.5
    await assertCurrentAccountBalance(account1.account_id, 135.5);

    // Create expense transaction
    const trx3 = await TransactionService.createTransaction(user.user_id, {
      account_from_id: account1.account_id,
      account_to_id: null,
      amount: 253.35,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'test 3',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.EXPENSE,
    });

    // Assert balance is 10 + 125.5 - 253.35 = -117.85
    await assertCurrentAccountBalance(account1.account_id, -117.85);

    // Create transfer from account1 to account2
    const trx4 = await TransactionService.createTransaction(user.user_id, {
      account_from_id: account1.account_id,
      account_to_id: account2.account_id,
      amount: 29,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'test 4',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.EXPENSE,
    });

    // Assert balance is 10 + 125.5 - 253.35 -29 = -146.85
    await assertCurrentAccountBalance(account1.account_id, -146.85);

    const requestAccountId = Number(account1.account_id) as unknown as bigint;
    const recalculateBalanceSpy = vi.spyOn(
      AccountService,
      'recalculateBalanceForAccountIncrementally'
    );

    // Update trx3 to be income and change amount
    await TransactionService.updateTransaction(user.user_id, {
      new_amount: 254.35,
      new_account_from_id: null,
      new_account_to_id: requestAccountId,
      new_entity_id: null,
      new_category_id: null,
      new_type: MYFIN.TRX_TYPES.INCOME,
      new_description: trx3.description,
      new_date_timestamp: Number(trx3.date_timestamp),
      new_is_essential: trx3.isEssential,
      tags: trx3.tags,
      is_split: false,
      split_tags: null,
      transaction_id: trx3.transaction_id,
    });

    expect(recalculateBalanceSpy).toHaveBeenCalledTimes(1);

    // Assert balance is 10 + 125.5 - 253.35 -29 + 253.35 + 254.35 = 360.85
    await assertCurrentAccountBalance(account1.account_id, 360.85);

    // Delete trx4
    await TransactionService.deleteTransaction(user.user_id, trx4.transaction_id);

    // Assert balance is 10 + 125.5 - 253.35 -29 + 253.35 + 254.35 +29 = 389.85
    await assertCurrentAccountBalance(account1.account_id, 389.85);
  });

  test('A transaction in the current year keeps the balance carried over from earlier years', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 15, 12));

    // One yearly deposit, always in June
    for (const year of [2024, 2025, 2026]) {
      await TransactionService.createTransaction(user.user_id, {
        account_from_id: null,
        account_to_id: account1.account_id,
        amount: 1000,
        category_id: null,
        date_timestamp: DateTimeUtils.getUnixTimestampFromDate(new Date(year, 5, 10, 12)),
        description: `deposit ${year}`,
        entity_id: null,
        is_essential: false,
        tags: [],
        type: MYFIN.TRX_TYPES.INCOME,
      });
    }

    await assertCurrentAccountBalance(account1.account_id, 3000);
  });

  test('When transfer transactions accounts are changed, all affected account balances are recalculated accordingly', async () => {
    // Create a 3rd account
    const account3: { account_id: bigint; name: string } = await AccountService.createAccount(
      {
        name: 'test3',
        type: MYFIN.ACCOUNT_TYPES.CREDIT,
        description: '',
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        exclude_from_budgets: false,
        current_balance: 0,
        users_user_id: user.user_id,
      },
      user.user_id
    );

    // Create income transaction for account 1: 1000€
    await TransactionService.createTransaction(user.user_id, {
      account_from_id: null,
      account_to_id: account1.account_id,
      amount: 1000_00,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'test 1',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.INCOME,
    });

    await assertCurrentAccountBalance(account1.account_id, 1000_00);

    // Create transfer from account 1 to account 2: 500€
    const trx2 = await TransactionService.createTransaction(user.user_id, {
      account_from_id: account1.account_id,
      account_to_id: account2.account_id,
      amount: 500_00,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'test 2',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.TRANSFER,
    });

    await assertCurrentAccountBalance(account1.account_id, 500_00);
    await assertCurrentAccountBalance(account2.account_id, 500_00);

    const recalculateBalanceSpy = vi.spyOn(
      AccountService,
      'recalculateBalanceForAccountIncrementally'
    );

    // Update last transaction; change destination account from account 2 to account 3
    await TransactionService.updateTransaction(user.user_id, {
      new_amount: 500_00,
      new_account_from_id: account1.account_id,
      new_account_to_id: account3.account_id,
      new_entity_id: trx2.entity_id,
      new_category_id: trx2.category_id,
      new_type: MYFIN.TRX_TYPES.TRANSFER,
      new_description: trx2.description,
      new_date_timestamp: Number(trx2.date_timestamp),
      new_is_essential: trx2.isEssential,
      tags: trx2.tags,
      is_split: false,
      split_tags: null,
      split_type: 'E',
      transaction_id: trx2.transaction_id,
    });

    expect(recalculateBalanceSpy).toHaveBeenCalledTimes(3);

    /**
     * Check final balances:
     *
     * Account 1: 500€
     * Account 2: 0€
     * Account 3: 500€
     */
    await assertCurrentAccountBalance(account1.account_id, 500_00);
    await assertCurrentAccountBalance(account2.account_id, 0.0);
    await assertCurrentAccountBalance(account3.account_id, 500_00);
  });

  test('A partial update keeps the fields it leaves out and follows the type rules', async () => {
    const trx = await TransactionService.createTransaction(user.user_id, {
      account_from_id: account1.account_id,
      account_to_id: account2.account_id,
      amount: 40,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'rent share',
      entity_id: null,
      is_essential: false,
      tags: ['home'],
      type: MYFIN.TRX_TYPES.TRANSFER,
    });
    const id = trx.transaction_id;

    // Turning a transfer into an expense clears its destination account
    await TransactionService.patchTransaction(user.user_id, id, {
      type: MYFIN.TRX_TYPES.EXPENSE,
      amount: 12.5,
    });
    const updated = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: id },
      include: { transaction_has_tags: { include: { tags: true } } },
    });
    expect(updated).toMatchObject({
      type: MYFIN.TRX_TYPES.EXPENSE,
      amount: 1250n,
      description: 'rent share',
      accounts_account_from_id: account1.account_id,
      accounts_account_to_id: null,
    });
    expect(updated.transaction_has_tags.map((link) => link.tags.name)).toEqual(['home']);
    await assertCurrentAccountBalance(account1.account_id, -12.5);
    await assertCurrentAccountBalance(account2.account_id, 0);

    // An income needs a destination account
    await expect(
      TransactionService.patchTransaction(user.user_id, id, { type: MYFIN.TRX_TYPES.INCOME })
    ).rejects.toMatchObject({ code: 400 });

    // Another user's transaction reads as missing
    const other = await UserService.createUser({
      username: 'other',
      password: '123',
      email: 'other@myfinbudget.com',
    });
    await expect(
      TransactionService.patchTransaction(other.user_id, id, { description: 'mine now' })
    ).rejects.toMatchObject({ code: 404 });
  });

  const addIncome = (accountId: bigint, amount: number, date: Date) =>
    TransactionService.createTransaction(user.user_id, {
      account_from_id: null,
      account_to_id: accountId,
      amount,
      category_id: null,
      date_timestamp: DateTimeUtils.getUnixTimestampFromDate(date),
      description: 'income',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.INCOME,
    });

  const storedBalance = async (accountId: bigint) =>
    ConvertUtils.convertBigIntegerToFloat(
      (await prisma.accounts.findUniqueOrThrow({ where: { account_id: accountId } })).current_balance
    );

  test('Deleting an account recalculates the other account of its transfers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12));

    await addIncome(account1.account_id, 100, new Date(2026, 9, 1, 12));
    await TransactionService.createTransaction(user.user_id, {
      account_from_id: account1.account_id,
      account_to_id: account2.account_id,
      amount: 30,
      category_id: null,
      date_timestamp: DateTimeUtils.getUnixTimestampFromDate(new Date(2026, 9, 2, 12)),
      description: 'transfer',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.TRANSFER,
    });
    await assertCurrentAccountBalance(account1.account_id, 70);

    await AccountService.deleteAccount(user.user_id, account2.account_id);

    await assertCurrentAccountBalance(account1.account_id, 100);
    await assertAccountBalanceAtMonth(account1.account_id, 10, 2026, 100);
  });

  test('A transaction dated next month counts right away and stays counted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 2, 15, 12));

    await addIncome(account1.account_id, 100, new Date(2026, 1, 10, 12));
    await addIncome(account1.account_id, 50, new Date(2026, 2, 10, 12));
    await addIncome(account1.account_id, 10, new Date(2026, 3, 10, 12));
    expect(await storedBalance(account1.account_id)).toBeCloseTo(160);

    // The account sits idle for a few months before the next transaction
    vi.setSystemTime(new Date(2026, 7, 15, 12));
    await addIncome(account1.account_id, 1, new Date(2026, 7, 10, 12));

    await assertCurrentAccountBalance(account1.account_id, 161);
    await assertAccountBalanceAtMonth(account1.account_id, 3, 2026, 150);
    await assertAccountBalanceAtMonth(account1.account_id, 6, 2026, 160);
  });

  test('Emptying a month keeps the months after it right', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12));

    await addIncome(account1.account_id, 100, new Date(2026, 0, 10, 12));
    await addIncome(account1.account_id, 40, new Date(2026, 1, 10, 12));
    const onlyMarchTrx = await addIncome(account1.account_id, 5, new Date(2026, 2, 10, 12));
    await addIncome(account1.account_id, 7, new Date(2026, 8, 10, 12));

    await TransactionService.deleteTransaction(user.user_id, Number(onlyMarchTrx.transaction_id));
    await assertCurrentAccountBalance(account1.account_id, 147);
    await assertAccountBalanceAtMonth(account1.account_id, 5, 2026, 140);

    // A later transaction starts from the months that the delete rebuilt
    await addIncome(account1.account_id, 1, new Date(2026, 6, 10, 12));
    await assertCurrentAccountBalance(account1.account_id, 148);
  });

  test('Each type keeps only the accounts it uses, and bad types or accounts are refused', async () => {
    const base = {
      amount: 10,
      category_id: null,
      date_timestamp: DateTimeUtils.getUnixTimestampFromDate(new Date(2025, 5, 10, 9)),
      description: 'Type check',
      entity_id: null,
      is_essential: false,
      tags: [],
    };
    const expense = await TransactionService.createTransaction(user.user_id, {
      ...base,
      type: MYFIN.TRX_TYPES.EXPENSE,
      account_from_id: account1.account_id,
      account_to_id: account2.account_id,
    });
    expect(expense.accounts_account_to_id).toBeNull();
    await assertCurrentAccountBalance(account1.account_id, -10);
    await assertCurrentAccountBalance(account2.account_id, 0);

    await TransactionService.updateTransaction(user.user_id, {
      transaction_id: expense.transaction_id,
      new_type: MYFIN.TRX_TYPES.INCOME,
      new_amount: 10,
      new_description: 'Type check',
      new_date_timestamp: base.date_timestamp,
      new_account_from_id: account1.account_id,
      new_account_to_id: account2.account_id,
      new_category_id: undefined,
      new_entity_id: undefined,
      new_is_essential: false,
      is_split: false,
      split_tags: [],
    });
    const income = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: expense.transaction_id },
    });
    expect(income.accounts_account_from_id).toBeNull();
    await assertCurrentAccountBalance(account1.account_id, 0);
    await assertCurrentAccountBalance(account2.account_id, 10);

    const refused = [
      { type: 'X', account_from_id: account1.account_id, account_to_id: account2.account_id },
      { type: MYFIN.TRX_TYPES.EXPENSE, account_from_id: null, account_to_id: account2.account_id },
      { type: MYFIN.TRX_TYPES.INCOME, account_from_id: account1.account_id, account_to_id: null },
      { type: MYFIN.TRX_TYPES.TRANSFER, account_from_id: account1.account_id, account_to_id: null },
      {
        type: MYFIN.TRX_TYPES.TRANSFER,
        account_from_id: account1.account_id,
        account_to_id: account1.account_id,
      },
    ];
    for (const fields of refused) {
      await expectThrowErrorCode(
        () => TransactionService.createTransaction(user.user_id, { ...base, ...fields }),
        400
      );
    }
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransactionsInBulk(user.user_id, [
          { ...base, type: MYFIN.TRX_TYPES.EXPENSE, account_from_id: account1.account_id },
          { ...base, ...refused[0] },
        ]),
      400
    );
    expect(await prisma.transactions.count()).toBe(1);
  });

  test('A split that fails leaves the original transaction and its tags as they were', async () => {
    const date = DateTimeUtils.getUnixTimestampFromDate(new Date(2025, 5, 10, 9));
    const original = await TransactionService.createTransaction(user.user_id, {
      type: MYFIN.TRX_TYPES.EXPENSE,
      amount: 100,
      account_from_id: account1.account_id,
      account_to_id: null,
      category_id: null,
      entity_id: null,
      date_timestamp: date,
      description: 'Groceries',
      is_essential: false,
      tags: ['food'],
    });

    await expectThrowErrorCode(
      () =>
        TransactionService.updateTransaction(user.user_id, {
          transaction_id: original.transaction_id,
          new_type: MYFIN.TRX_TYPES.EXPENSE,
          new_amount: 60,
          new_description: 'Groceries',
          new_date_timestamp: date,
          new_account_from_id: account1.account_id,
          new_account_to_id: undefined,
          new_category_id: undefined,
          new_entity_id: undefined,
          new_is_essential: false,
          tags: ['home'],
          is_split: true,
          split_amount: 40,
          split_type: MYFIN.TRX_TYPES.TRANSFER,
          split_account_from: account1.account_id,
          split_description: 'Split part',
          split_tags: [],
        }),
      400
    );

    const stored = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: original.transaction_id },
      include: { transaction_has_tags: { include: { tags: true } } },
    });
    expect(Number(stored.amount)).toBe(100_00);
    expect(stored.transaction_has_tags.map((link) => link.tags.name)).toEqual(['food']);
    expect(await prisma.transactions.count()).toBe(1);
    await assertCurrentAccountBalance(account1.account_id, -100);
  });
});
