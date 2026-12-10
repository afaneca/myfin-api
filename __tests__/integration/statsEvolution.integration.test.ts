import { describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import StatsService from '../../src/services/statsService.js';
import TagService from '../../src/services/tagService.js';
import UserService from '../../src/services/userService.js';

const createUserWithData = async (username: string) => {
  const user = await UserService.createUser({
    username,
    password: '123',
    email: `${username}@myfinbudget.com`,
  });
  const account = await prisma.accounts.create({
    data: {
      name: 'Checking',
      type: MYFIN.ACCOUNT_TYPES.CHECKING,
      description: '',
      exclude_from_budgets: false,
      status: MYFIN.ACCOUNT_STATUS.ACTIVE,
      users_user_id: user.user_id,
      current_balance: 0n,
    },
  });
  const category = await prisma.categories.create({
    data: {
      name: 'Groceries',
      type: MYFIN.TRX_TYPES.EXPENSE,
      users_user_id: user.user_id,
      status: MYFIN.CATEGORY_STATUS.ACTIVE,
      exclude_from_budgets: 0,
    },
  });
  const entity = await prisma.entities.create({
    data: { name: 'Supermarket', users_user_id: user.user_id },
  });
  // A past budget makes the month show up in the evolution charts.
  await prisma.budgets.create({
    data: { month: 6, year: 2025, is_open: false, users_user_id: user.user_id },
  });

  return { user, account, category, entity };
};

describe('stats evolution endpoints only expose the caller data', () => {
  test("another user cannot read the owner's category, entity or tag totals", async () => {
    const owner = await createUserWithData('evolution-owner');
    const intruder = await createUserWithData('evolution-intruder');

    const juneTimestamp = BigInt(new Date(2025, 5, 15).getTime() / 1000);
    const ownerTransactions = [
      {
        type: MYFIN.TRX_TYPES.EXPENSE,
        amount: 123_45n,
        accounts_account_from_id: owner.account.account_id,
      },
      {
        type: MYFIN.TRX_TYPES.INCOME,
        amount: 50_00n,
        accounts_account_to_id: owner.account.account_id,
      },
    ];
    for (const transaction of ownerTransactions) {
      const created = await prisma.transactions.create({
        data: {
          ...transaction,
          date_timestamp: juneTimestamp,
          categories_category_id: owner.category.category_id,
          entities_entity_id: owner.entity.entity_id,
        },
      });
      await TagService.addTagToTransactionByName(
        owner.user.user_id,
        created.transaction_id,
        'Food',
        true
      );
    }
    const ownerTag = await prisma.tags.findFirstOrThrow({
      where: { users_user_id: owner.user.user_id, name: 'Food' },
    });

    // A transaction on another user's account must not count towards the owner's totals,
    // even if it points to the owner's category, entity or tag.
    const foreignTransaction = await prisma.transactions.create({
      data: {
        type: MYFIN.TRX_TYPES.EXPENSE,
        amount: 999_00n,
        accounts_account_from_id: intruder.account.account_id,
        date_timestamp: juneTimestamp,
        categories_category_id: owner.category.category_id,
        entities_entity_id: owner.entity.entity_id,
      },
    });
    await prisma.transaction_has_tags.create({
      data: {
        transactions_transaction_id: foreignTransaction.transaction_id,
        tags_tag_id: ownerTag.tag_id,
      },
    });

    const ownerIds = {
      category: owner.category.category_id,
      entity: owner.entity.entity_id,
      tag: ownerTag.tag_id,
    };
    const calls = [
      { run: StatsService.getCategoryExpensesEvolution, id: ownerIds.category, expected: 123.45 },
      { run: StatsService.getCategoryIncomeEvolution, id: ownerIds.category, expected: 50 },
      { run: StatsService.getEntityExpensesEvolution, id: ownerIds.entity, expected: 123.45 },
      { run: StatsService.getEntityIncomeEvolution, id: ownerIds.entity, expected: 50 },
      { run: StatsService.getTagExpensesEvolution, id: ownerIds.tag, expected: 123.45 },
      { run: StatsService.getTagIncomeEvolution, id: ownerIds.tag, expected: 50 },
    ];

    for (const call of calls) {
      // The owner still sees their own totals.
      await expect(call.run(owner.user.user_id, call.id)).resolves.toEqual([
        { value: call.expected, month: 6, year: 2025 },
      ]);
      // Another user with a budget in the same month is rejected.
      await expect(call.run(intruder.user.user_id, call.id)).rejects.toMatchObject({
        code: 401,
      });
    }
  });
});
