import { describe, expect, test } from 'vitest';
import { GOAL_AUTO_COLOR_GRADIENTS } from '../../src/consts.js';
import GoalService from '../../src/services/goalService.js';
import { mockedPrisma } from './prisma.mock.js';

const account = (accountId: bigint, currentBalance: bigint) => ({
  account_id: accountId,
  current_balance: currentBalance,
});

const fundingAccount = (
  accountId: bigint,
  matchType: 'absolute' | 'relative',
  matchValue: number
) => ({
  accounts_account_id: accountId,
  match_type: matchType,
  match_value: matchValue,
  accounts: account(accountId, 0n),
});

const goal = (
  goalId: bigint,
  priority: number,
  amount: bigint,
  goalHasAccount: ReturnType<typeof fundingAccount>[]
) => ({
  goal_id: goalId,
  name: `Goal ${goalId}`,
  description: null,
  priority,
  amount,
  due_date: null,
  is_archived: false,
  goal_has_account: goalHasAccount,
});

describe('goalService', () => {
  describe('createGoal', () => {
    test('rejects funding accounts that do not belong to the user', async () => {
      mockedPrisma.accounts.count.mockResolvedValue(1);

      await expect(
        GoalService.createGoal(
          {
            name: 'Goal',
            priority: 1,
            amount: 1000,
            funding_accounts: [
              { account_id: 1, funding_type: 'absolute', funding_amount: 500 },
              { account_id: 2, funding_type: 'absolute', funding_amount: 500 },
            ],
          },
          1n,
          mockedPrisma
        )
      ).rejects.toMatchObject({ code: 401 });
      expect(mockedPrisma.goals.create).not.toHaveBeenCalled();
    });
  });

  describe('getGoalsForUser', () => {
    test('funds lower priority goals after a higher priority goal reaches its target', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 2, 100_000n, [fundingAccount(1n, 'relative', 100)]),
        goal(2n, 1, 50_000n, [fundingAccount(1n, 'relative', 100)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([account(1n, 200_000n)] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result).toMatchObject({
        goals: [
          {
            goal_id: 1,
            amount: 1000,
            currently_funded_amount: 1000,
            funding_accounts: [{ account_id: 1, current_funding: 1000 }],
            is_underfunded: false,
            is_underfunded_by_priority: false,
          },
          {
            goal_id: 2,
            amount: 500,
            currently_funded_amount: 500,
            funding_accounts: [{ account_id: 1, current_funding: 500 }],
            is_underfunded: false,
          },
        ],
        unallocated_funding: {
          total_amount: 500,
          accounts: [{ account_id: 1, amount: 500 }],
        },
      });
    });

    test('keeps allocations account-scoped across mixed funding accounts and funding types', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 3, 100_000n, [
          fundingAccount(1n, 'relative', 100),
          fundingAccount(2n, 'absolute', 700),
        ]),
        goal(2n, 2, 80_000n, [
          fundingAccount(1n, 'absolute', 700),
          fundingAccount(2n, 'relative', 100),
        ]),
        goal(3n, 1, 60_000n, [fundingAccount(2n, 'absolute', 600)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([
        account(1n, 200_000n),
        account(2n, 100_000n),
      ] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result).toMatchObject({
        goals: [
          {
            goal_id: 1,
            currently_funded_amount: 1000,
            funding_accounts: [
              { account_id: 1, current_funding: 1000 },
              { account_id: 2, current_funding: 0 },
            ],
            is_underfunded: false,
          },
          {
            goal_id: 2,
            currently_funded_amount: 800,
            funding_accounts: [
              { account_id: 1, current_funding: 700 },
              { account_id: 2, current_funding: 100 },
            ],
            is_underfunded: false,
          },
          {
            goal_id: 3,
            currently_funded_amount: 600,
            funding_accounts: [{ account_id: 2, current_funding: 600 }],
            is_underfunded: false,
          },
        ],
        unallocated_funding: {
          total_amount: 600,
          accounts: [
            { account_id: 1, amount: 300 },
            { account_id: 2, amount: 300 },
          ],
        },
      });
    });

    test('reports surplus for one referenced account while omitting fully consumed accounts', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 2, 100_000n, [fundingAccount(1n, 'absolute', 1000)]),
        goal(2n, 1, 50_000n, [fundingAccount(2n, 'absolute', 500)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([
        account(1n, 150_000n),
        account(2n, 50_000n),
      ] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result).toMatchObject({
        goals: [
          {
            goal_id: 1,
            currently_funded_amount: 1000,
            funding_accounts: [{ account_id: 1, current_funding: 1000 }],
            is_underfunded: false,
          },
          {
            goal_id: 2,
            currently_funded_amount: 500,
            funding_accounts: [{ account_id: 2, current_funding: 500 }],
            is_underfunded: false,
          },
        ],
        unallocated_funding: {
          total_amount: 500,
          accounts: [{ account_id: 1, amount: 500 }],
        },
      });
    });

    test('preserves accounts needed by lower priority goals when funding a shared higher priority goal', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 2, 100_000n, [
          fundingAccount(1n, 'absolute', 1000),
          fundingAccount(2n, 'absolute', 1000),
        ]),
        goal(2n, 1, 100_000n, [fundingAccount(1n, 'absolute', 1000)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([
        account(1n, 100_000n),
        account(2n, 100_000n),
      ] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result).toMatchObject({
        goals: [
          {
            goal_id: 1,
            currently_funded_amount: 1000,
            funding_accounts: [
              { account_id: 1, current_funding: 0 },
              { account_id: 2, current_funding: 1000 },
            ],
            is_underfunded: false,
          },
          {
            goal_id: 2,
            currently_funded_amount: 1000,
            funding_accounts: [{ account_id: 1, current_funding: 1000 }],
            is_underfunded: false,
          },
        ],
        unallocated_funding: {
          total_amount: 0,
          accounts: [],
        },
      });
    });

    test('reports surplus even when funding rules leave an eligible goal below target', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 2, 100_000n, [fundingAccount(1n, 'relative', 100)]),
        goal(2n, 1, 50_000n, [fundingAccount(1n, 'absolute', 100)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([account(1n, 200_000n)] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result).toMatchObject({
        goals: [
          {
            goal_id: 1,
            currently_funded_amount: 1000,
            funding_accounts: [{ account_id: 1, current_funding: 1000 }],
            is_underfunded: false,
          },
          {
            goal_id: 2,
            currently_funded_amount: 100,
            funding_accounts: [{ account_id: 1, current_funding: 100 }],
            is_underfunded: true,
            is_underfunded_by_priority: false,
          },
        ],
        unallocated_funding: {
          total_amount: 900,
          accounts: [{ account_id: 1, amount: 900 }],
        },
      });
    });

    test('does not attribute an exclusive account balance shortfall to goal priority', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 2, 100_000n, [fundingAccount(1n, 'relative', 100)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([account(1n, 80_000n)] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result.goals[0]).toMatchObject({
        currently_funded_amount: 800,
        is_underfunded: true,
        is_underfunded_by_priority: false,
        funding_accounts: [{ account_id: 1, current_funding: 800 }],
      });
    });

    test('attributes a shared account shortfall to a strictly higher priority goal', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 2, 80_000n, [fundingAccount(1n, 'relative', 100)]),
        goal(2n, 1, 50_000n, [fundingAccount(1n, 'relative', 100)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([account(1n, 100_000n)] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result.goals[1]).toMatchObject({
        currently_funded_amount: 200,
        is_underfunded: true,
        is_underfunded_by_priority: true,
        funding_accounts: [{ account_id: 1, current_funding: 200 }],
      });
    });

    test('does not describe equal-priority allocation order as higher priority funding', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        goal(1n, 1, 80_000n, [fundingAccount(1n, 'relative', 100)]),
        goal(2n, 1, 50_000n, [fundingAccount(1n, 'relative', 100)]),
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([account(1n, 100_000n)] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result.goals[1]).toMatchObject({
        currently_funded_amount: 200,
        is_underfunded: true,
        is_underfunded_by_priority: false,
      });
    });
  });

  describe('updateGoal', () => {
    test('rejects funding accounts that do not belong to the user', async () => {
      mockedPrisma.$transaction.mockImplementation(async (callback: unknown) =>
        (callback as (tx: typeof mockedPrisma) => Promise<unknown>)(mockedPrisma)
      );
      mockedPrisma.accounts.count.mockResolvedValue(0);

      await expect(
        GoalService.updateGoal(
          {
            goal_id: 1n,
            name: 'Goal',
            priority: 1,
            amount: 1000,
            is_archived: false,
            funding_accounts: [{ account_id: 1, funding_type: 'absolute', funding_amount: 500 }],
          },
          1n,
          mockedPrisma
        )
      ).rejects.toMatchObject({ code: 401 });
      expect(mockedPrisma.goals.update).not.toHaveBeenCalled();
    });

    const runUpdate = async (fields: {
      icon_key?: string | null;
      color_gradient?: string | null;
    }) => {
      mockedPrisma.$transaction.mockImplementation(async (callback: unknown) =>
        (callback as (tx: typeof mockedPrisma) => Promise<unknown>)(mockedPrisma)
      );
      await GoalService.updateGoal(
        {
          goal_id: 1n,
          name: 'Goal',
          priority: 1,
          amount: 1000,
          is_archived: false,
          funding_accounts: [],
          ...fields,
        },
        1n,
        mockedPrisma
      );
      return mockedPrisma.goals.update.mock.calls[0][0].data;
    };

    test('keeps the saved icon and colour when the request leaves them out', async () => {
      const data = await runUpdate({});

      expect(data).not.toHaveProperty('icon_key');
      expect(data).not.toHaveProperty('color_gradient');
    });

    test('saves a new icon and colour, and null resets them', async () => {
      expect(await runUpdate({ icon_key: 'travel', color_gradient: 'teal-color' })).toMatchObject({
        icon_key: 'travel',
        color_gradient: 'teal-color',
      });
      mockedPrisma.goals.update.mockClear();
      expect(await runUpdate({ icon_key: null, color_gradient: null })).toMatchObject({
        icon_key: null,
        color_gradient: null,
      });
    });
  });

  describe('goal icon and colour', () => {
    test('returns the saved icon and colour', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        { ...goal(1n, 1, 1000n, []), icon_key: 'travel', color_gradient: 'red-gradient' },
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result.goals[0]).toMatchObject({ icon_key: 'travel', color_gradient: 'red-gradient' });
    });

    test('fills in the target icon and a colour picked from the goal id when none is saved', async () => {
      mockedPrisma.goals.findMany.mockResolvedValue([
        { ...goal(1n, 1, 1000n, []), icon_key: null, color_gradient: null },
        { ...goal(2n, 1, 1000n, []), icon_key: 'unknown', color_gradient: 'unknown' },
        { ...goal(9n, 1, 1000n, []), icon_key: null, color_gradient: null },
      ] as never);
      mockedPrisma.accounts.findMany.mockResolvedValue([] as never);

      const result = await GoalService.getGoalsForUser(1n, false, mockedPrisma);

      expect(result.goals.map((g) => [g.icon_key, g.color_gradient])).toEqual([
        ['goal', GOAL_AUTO_COLOR_GRADIENTS[1]],
        ['goal', GOAL_AUTO_COLOR_GRADIENTS[2]],
        ['goal', GOAL_AUTO_COLOR_GRADIENTS[1]],
      ]);
    });
  });
});
