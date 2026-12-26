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
