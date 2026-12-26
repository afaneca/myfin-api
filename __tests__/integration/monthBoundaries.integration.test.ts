import { describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import AccountService from '../../src/services/accountService.js';
import CategoryService from '../../src/services/categoryService.js';
import EntityService from '../../src/services/entityService.js';
import TagService from '../../src/services/tagService.js';
import TransactionService from '../../src/services/transactionService.js';
import UserService from '../../src/services/userService.js';

describe('month totals', () => {
  test('a transaction at midnight on the 1st counts only in its own month', async () => {
    const user = await UserService.createUser({
      username: 'month-boundary-user',
      password: '123',
      email: 'month-boundary-user@myfinbudget.com',
    });
    const createAccount = (name: string, type: string) =>
      prisma.accounts.create({
        data: {
          name,
          type,
          description: '',
          exclude_from_budgets: false,
          status: MYFIN.ACCOUNT_STATUS.ACTIVE,
          users_user_id: user.user_id,
          current_balance: 0n,
        },
      });
    const checking = await createAccount('Checking', MYFIN.ACCOUNT_TYPES.CHECKING);
    const investing = await createAccount('Broker', MYFIN.ACCOUNT_TYPES.INVESTING);
    const category = await prisma.categories.create({
      data: { name: 'Food', type: 'M', users_user_id: user.user_id },
    });
    const entity = await prisma.entities.create({
      data: { name: 'Shop', users_user_id: user.user_id },
    });

    const startOfFebruary = BigInt(new Date(2025, 1, 1).getTime() / 1000);
    for (const account of [checking, investing]) {
      const trx = await prisma.transactions.create({
        data: {
          type: MYFIN.TRX_TYPES.EXPENSE,
          amount: 10_00n,
          accounts_account_from_id: account.account_id,
          date_timestamp: startOfFebruary,
          categories_category_id: category.category_id,
          entities_entity_id: entity.entity_id,
        },
      });
      await TagService.addTagToTransactionByName(user.user_id, trx.transaction_id, 'Home', true);
    }
    const tag = await prisma.tags.findFirstOrThrow({ where: { users_user_id: user.user_id } });

    const totals = async (month: number) => {
      const categoryAmounts = await CategoryService.getAmountForCategoryInMonth(
        category.category_id,
        month,
        2025,
        true,
        prisma,
        user.user_id
      );
      const entityAmounts = await EntityService.getAmountForEntityInMonth(
        entity.entity_id,
        month,
        2025,
        true,
        prisma,
        user.user_id
      );
      const tagAmounts = await TagService.getAmountForTagInMonth(
        tag.tag_id,
        month,
        2025,
        true,
        prisma,
        user.user_id
      );
      const investmentAmounts = await AccountService.getAmountForInvestmentAccountsInMonth(
        category.category_id,
        month,
        2025,
        prisma
      );
      const categoryTransactions =
        (await TransactionService.getAllTransactionsForUserInCategoryAndInMonth(
          user.user_id,
          month,
          2025,
          category.category_id,
          MYFIN.TRX_TYPES.EXPENSE
        )) as unknown[];
      return [
        Number(categoryAmounts.category_balance_debit ?? 0),
        Number(entityAmounts.entity_balance_debit ?? 0),
        Number(tagAmounts.tag_balance_debit ?? 0),
        Number(investmentAmounts.account_balance_debit ?? 0),
        categoryTransactions.length,
      ];
    };

    expect(await totals(1)).toEqual([0, 0, 0, 0, 0]);
    expect(await totals(2)).toEqual([20_00, 20_00, 20_00, 10_00, 2]);
  });
});
