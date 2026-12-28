import { beforeEach, describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import AccountService from '../../src/services/accountService.js';
import TransactionService from '../../src/services/transactionService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';

describe('Account tests', () => {
  let user: { user_id: bigint; username: string };
  beforeEach(async () => {
    user = await UserService.createUser({
      username: 'demo',
      password: '123',
      email: 'demo@afaneca.com',
    });
  });

  test('Pages matching accounts by status, absolute balance and id for one user', async () => {
    const other = await UserService.createUser({
      username: 'other',
      password: '123',
      email: 'other@example.com',
    });
    const add = (
      name: string,
      balance: number,
      type = 'CHEAC',
      status = 'Ativa',
      owner = user.user_id,
      description = ''
    ) =>
      AccountService.createAccount(
        {
          name,
          type,
          status,
          description,
          exclude_from_budgets: false,
          current_balance: balance,
          users_user_id: owner,
        },
        owner
      );
    await add('Bank% closed', 500, 'CHEAC', 'Inativa');
    await add('Bank% first', -25.25);
    await add('Bank% second', 25.25, 'SAVAC');
    await add('Bank% small', 10);
    await add('Bank% credit', 500, 'CREAC');
    await add('Bank other', 500, 'CHEAC', 'Ativa', user.user_id, 'My Bank% notes');
    await add('Bank% private', 500, 'CHEAC', 'Ativa', other.user_id);

    const options = { search: 'BANK%', types: ['CHEAC', 'SAVAC'], page_size: 2 };
    const getPage = (page: number) =>
      AccountService.getAccountPage(user.user_id, { ...options, page });
    expect(await getPage(0)).toMatchObject({
      count: 4,
      results: [{ name: 'Bank% first' }, { name: 'Bank% second' }],
    });
    expect(await getPage(1)).toMatchObject({
      count: 4,
      results: [{ name: 'Bank% small' }, { name: 'Bank% closed' }],
    });
    expect(await getPage(2)).toEqual({ count: 4, results: [] });
    const withNotes = await AccountService.getAccountPage(user.user_id, {
      ...options,
      search_description: true,
    });
    expect(withNotes).toMatchObject({
      count: 5,
      results: [{ name: 'Bank other' }, { name: 'Bank% first' }],
    });
    const activePage = await AccountService.getAccountPage(user.user_id, {
      ...options,
      page: 1,
      include_inactive: false,
    });
    expect(activePage).toMatchObject({ count: 3, results: [{ name: 'Bank% small' }] });
  });

  test('Balance is zero when account is created', async () => {
    await AccountService.createAccount(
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

    const accounts = await AccountService.getAllAccountsForUserWithAmounts(user.user_id, false);
    expect(accounts).not.toBeNull();
    expect((accounts as Array<any>).length).toBe(1);

    const account = accounts[0];
    expect(account.balance).toBeCloseTo(0);
  });

  test('An account can be deleted when its transactions have tags and a goal uses it', async () => {
    const createAccount = (name: string) =>
      AccountService.createAccount(
        {
          name,
          type: MYFIN.ACCOUNT_TYPES.CHECKING,
          description: '',
          status: MYFIN.ACCOUNT_STATUS.ACTIVE,
          exclude_from_budgets: false,
          current_balance: 0,
          users_user_id: user.user_id,
        },
        user.user_id
      );
    const account = await createAccount('Old');
    const otherAccount = await createAccount('Kept');
    const trx = { amount: 10, category_id: null, entity_id: null, is_essential: false };
    const date = DateTimeUtils.getUnixTimestampFromDate(new Date(2025, 5, 10, 9));
    await TransactionService.createTransaction(user.user_id, {
      ...trx,
      type: MYFIN.TRX_TYPES.EXPENSE,
      account_from_id: account.account_id,
      date_timestamp: date,
      description: 'Tagged',
      tags: ['travel'],
    });
    const keptTrx = await TransactionService.createTransaction(user.user_id, {
      ...trx,
      type: MYFIN.TRX_TYPES.INCOME,
      account_to_id: otherAccount.account_id,
      date_timestamp: date,
      description: 'Kept',
      tags: ['travel'],
    });
    const goal = await prisma.goals.create({
      data: {
        name: 'Trip',
        priority: 1,
        amount: 1000_00n,
        created_at: date,
        users_user_id: user.user_id,
      },
    });
    for (const accountId of [account.account_id, otherAccount.account_id]) {
      await prisma.goal_has_account.create({
        data: {
          goals_goal_id: goal.goal_id,
          accounts_account_id: accountId,
          match_type: 'absolute',
          match_value: 100,
        },
      });
    }

    await AccountService.deleteAccount(user.user_id, account.account_id);

    expect(await prisma.accounts.count({ where: { account_id: account.account_id } })).toBe(0);
    const remainingLinks = await prisma.goal_has_account.findMany({
      where: { goals_goal_id: goal.goal_id },
    });
    expect(remainingLinks.map((link) => link.accounts_account_id)).toEqual([
      otherAccount.account_id,
    ]);
    const remainingTags = await prisma.transaction_has_tags.findMany();
    expect(remainingTags.map((link) => link.transactions_transaction_id)).toEqual([
      keptTrx.transaction_id,
    ]);
  });
});
