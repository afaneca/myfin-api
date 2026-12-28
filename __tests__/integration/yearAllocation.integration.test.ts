import { expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import StatsService from '../../src/services/statsService.js';
import TagService from '../../src/services/tagService.js';
import UserService from '../../src/services/userService.js';
import {
  compareYearAllocations,
  getAllocationTransactions as list,
} from '../../src/services/yearAllocationService.js';

test('annual allocation reconciles to filtered, paged transactions for the owner', async () => {
  const create = (username: string) =>
    UserService.createUser({ username, password: '123', email: `${username}@myfinbudget.com` });
  const { user_id: user } = await create('allocation-user');
  const other = await create('allocation-other');
  const account = async (name: string, type: string, owner = user) =>
    (
      await prisma.accounts.create({
        data: {
          name,
          type,
          users_user_id: owner,
          current_balance: 0n,
          status: MYFIN.ACCOUNT_STATUS.ACTIVE,
          exclude_from_budgets: type === 'INVAC',
        },
      })
    ).account_id;
  const empty = await StatsService.getYearByYearIncomeExpenseDistribution(user, 2026);
  expect(empty.year_of_first_trx).toBe(new Date().getUTCFullYear());
  expect(empty.allocation).toMatchObject({ remaining: 0, investments: { items: [], net: 0 } });
  const checking = await account('Checking', 'CHEAC');
  const saving = await account('Saving', 'SAVAC');
  const broker = await account('Broker', 'INVAC');
  const second = await account('Second', 'INVAC');
  const foreign = await account('Foreign', 'INVAC', other.user_id);
  const category = await prisma.categories.create({
    data: {
      name: 'Investimentos',
      type: 'E',
      users_user_id: user,
      status: MYFIN.CATEGORY_STATUS.ACTIVE,
      exclude_from_budgets: 1,
    },
  });
  const date_timestamp = BigInt(Date.UTC(2026, 11, 31, 23, 59, 59) / 1000);
  const transfer = (src: bigint, dst: bigint, amount: bigint) => ({
    type: 'T',
    date_timestamp,
    accounts_account_from_id: src,
    accounts_account_to_id: dst,
    amount,
    categories_category_id: category.category_id,
  });
  await prisma.transactions.createMany({
    data: [
      // Interest on savings and a broker fee belong to those accounts, not to remaining cash.
      { type: 'I', amount: 10000n, date_timestamp, accounts_account_to_id: saving },
      { type: 'E', amount: 1000n, date_timestamp, accounts_account_from_id: broker },
      { type: 'I', amount: 100000n, date_timestamp, accounts_account_to_id: checking },
      { type: 'E', amount: 30000n, date_timestamp, accounts_account_from_id: checking },
      transfer(checking, saving, 25000n),
      transfer(saving, broker, 10000n),
      transfer(checking, broker, 5001n),
      transfer(broker, second, 99999n),
      { ...transfer(checking, foreign, 88888n), date_timestamp: 1n },
      transfer(foreign, checking, 9999n),
      { ...transfer(checking, broker, 54321n), date_timestamp: date_timestamp + 1n },
    ],
  });
  const withdrawal = await prisma.transactions.create({ data: transfer(broker, checking, 2002n) });
  await TagService.addTagToTransactionByName(user, withdrawal.transaction_id, 'Test', true);
  const { allocation, year_of_first_trx } =
    await StatsService.getYearByYearIncomeExpenseDistribution(user, 2026);
  expect(year_of_first_trx).toBe(2026);
  expect(allocation).toMatchObject({
    income: { net: 1100 },
    spending: { net: 310 },
    saved: 790,
    savings: { net: 250, deposits: 350, withdrawals: 100 },
    investments: {
      net: 119.99,
      deposits: 150.01,
      withdrawals: 30.02,
      items: [{ name: 'Broker', net: 119.99 }],
    },
    remaining: 420.01,
    allocated: 369.99,
  });
  expect(await compareYearAllocations(other.user_id)).toEqual([]);
  expect(await compareYearAllocations(user)).toEqual([
    {
      year: 2027,
      income: 0,
      spending: 0,
      savings: 0,
      investments: 543.21,
      allocated: 543.21,
      saved: 0,
      remaining: -543.21,
    },
    {
      year: 2026,
      income: 1100,
      spending: 310,
      savings: 250,
      investments: 119.99,
      allocated: 369.99,
      saved: 790,
      remaining: 420.01,
    },
  ]);
  const filter = {
    year: 2026,
    kind: 'investments',
    id: Number(broker),
    direction: 'all',
    page: 0,
    page_size: 1,
  } as const;
  expect(await list(user, filter)).toMatchObject({
    total: 119.99,
    count: 4,
    results: [{ signed_amount: -20.02, amount: 20.02, tags: [{ name: 'Test' }] }],
  });
  expect(await list(user, { ...filter, page: 1 })).toMatchObject({
    total: 119.99,
    results: [{ signed_amount: 50.01 }],
  });
  expect(await list(user, { ...filter, direction: 'withdrawals' })).toMatchObject({
    count: 2,
    total: -30.02,
  });
  expect(await list(user, { ...filter, direction: 'deposits' })).toMatchObject({
    count: 2,
    total: 150.01,
  });
  expect(await list(user, { ...filter, kind: 'spending', id: 0 })).toMatchObject({
    count: 2,
    total: 310,
  });
  expect(await list(user, { ...filter, kind: 'savings', id: Number(saving) })).toMatchObject({
    count: 3,
    total: 250,
  });
  expect(
    await list(user, { ...filter, kind: 'savings', id: Number(saving), direction: 'deposits' })
  ).toMatchObject({ count: 2, total: 350 });
  expect(await list(user, { ...filter, kind: 'income', id: undefined })).toMatchObject({
    count: 2,
    total: 1100,
  });
  expect(await list(user, { ...filter, page: 4 })).toMatchObject({
    count: 4,
    total: 119.99,
    results: [],
  });
  await expect(list(other.user_id, filter)).rejects.toMatchObject({ code: 401 });
  await expect(
    list(other.user_id, { ...filter, kind: 'spending', id: Number(category.category_id) })
  ).rejects.toMatchObject({ code: 401 });
});
