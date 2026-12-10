import { describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import EntityService from '../../src/services/entityService.js';
import StatsService from '../../src/services/statsService.js';
import TagService from '../../src/services/tagService.js';
import UserService from '../../src/services/userService.js';

const createAccount = (userId: bigint, name: string, excludeFromBudgets: boolean) =>
  prisma.accounts.create({
    data: {
      name,
      type: MYFIN.ACCOUNT_TYPES.CHECKING,
      description: '',
      exclude_from_budgets: excludeFromBudgets,
      status: MYFIN.ACCOUNT_STATUS.ACTIVE,
      users_user_id: userId,
      current_balance: 0n,
    },
  });

describe('entity and tag totals with accounts excluded from budgets', () => {
  test('only the side of a transfer that touches an excluded account is left out', async () => {
    const user = await UserService.createUser({
      username: 'excluded-accounts-user',
      password: '123',
      email: 'excluded-accounts-user@myfinbudget.com',
    });
    const otherUser = await UserService.createUser({
      username: 'excluded-accounts-other',
      password: '123',
      email: 'excluded-accounts-other@myfinbudget.com',
    });
    const checking = await createAccount(user.user_id, 'Checking', false);
    const savings = await createAccount(user.user_id, 'Savings', false);
    const loan = await createAccount(user.user_id, 'Loan', true);
    // Another user's excluded account must not affect this user's totals.
    await createAccount(otherUser.user_id, 'Other loan', true);

    const entity = await prisma.entities.create({
      data: { name: 'Bank', users_user_id: user.user_id },
    });
    await prisma.budgets.create({
      data: { month: 6, year: 2025, is_open: false, users_user_id: user.user_id },
    });
    const juneTimestamp = BigInt(new Date(2025, 5, 15).getTime() / 1000);
    const transfers = [
      // Neither account is excluded: counts as both credit and debit.
      { from: checking, to: savings, amount: 100_00n },
      // Destination is excluded: only the debit counts.
      { from: checking, to: loan, amount: 30_00n },
      // Source is excluded: only the credit counts.
      { from: loan, to: savings, amount: 20_00n },
    ];
    for (const transfer of transfers) {
      const trx = await prisma.transactions.create({
        data: {
          type: MYFIN.TRX_TYPES.TRANSFER,
          amount: transfer.amount,
          accounts_account_from_id: transfer.from.account_id,
          accounts_account_to_id: transfer.to.account_id,
          date_timestamp: juneTimestamp,
          entities_entity_id: entity.entity_id,
        },
      });
      await TagService.addTagToTransactionByName(user.user_id, trx.transaction_id, 'Moves', true);
    }
    const tag = await prisma.tags.findFirstOrThrow({
      where: { users_user_id: user.user_id, name: 'Moves' },
    });

    for (const userId of [user.user_id, undefined]) {
      const entityAmounts = await EntityService.getAmountForEntityInMonth(
        entity.entity_id,
        6,
        2025,
        true,
        prisma,
        userId
      );
      expect(Number(entityAmounts.entity_balance_credit)).toBe(120_00);
      expect(Number(entityAmounts.entity_balance_debit)).toBe(130_00);

      const tagAmounts = await TagService.getAmountForTagInMonth(
        tag.tag_id,
        6,
        2025,
        true,
        prisma,
        userId
      );
      expect(Number(tagAmounts.tag_balance_credit)).toBe(120_00);
      expect(Number(tagAmounts.tag_balance_debit)).toBe(130_00);
    }

    await expect(
      StatsService.getEntityExpensesEvolution(user.user_id, entity.entity_id)
    ).resolves.toEqual([{ value: 130, month: 6, year: 2025 }]);
    await expect(
      StatsService.getEntityIncomeEvolution(user.user_id, entity.entity_id)
    ).resolves.toEqual([{ value: 120, month: 6, year: 2025 }]);
    await expect(StatsService.getTagExpensesEvolution(user.user_id, tag.tag_id)).resolves.toEqual([
      { value: 130, month: 6, year: 2025 },
    ]);
    await expect(StatsService.getTagIncomeEvolution(user.user_id, tag.tag_id)).resolves.toEqual([
      { value: 120, month: 6, year: 2025 },
    ]);

    const yearly = await StatsService.getYearByYearIncomeExpenseDistribution(user.user_id, 2025);
    expect(yearly.entities).toEqual([
      expect.objectContaining({ entity_yearly_income: 120, entity_yearly_expense: 130 }),
    ]);
    expect(yearly.tags).toEqual([
      expect.objectContaining({ tag_yearly_income: 120, tag_yearly_expense: 130 }),
    ]);
  });
});
