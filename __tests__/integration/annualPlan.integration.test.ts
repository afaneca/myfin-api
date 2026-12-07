import { beforeEach, describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import AnnualPlanService from '../../src/services/annualPlanService.js';
import UserService from '../../src/services/userService.js';
import BackupManager from '../../src/utils/backupManager.js';

describe('Annual planning', () => {
  let userId: bigint;
  let groceriesId: bigint;
  let leisureId: bigint;
  let excludedId: bigint;

  const createCategory = async (name: string, excluded = 0, owner = userId) =>
    (
      await prisma.categories.create({
        data: {
          name,
          type: MYFIN.TRX_TYPES.EXPENSE,
          users_user_id: owner,
          status: MYFIN.CATEGORY_STATUS.ACTIVE,
          exclude_from_budgets: excluded,
        },
      })
    ).category_id;

  beforeEach(async () => {
    const user = await UserService.createUser({
      username: 'annual-plan-user',
      password: '123',
      email: 'annual-plan-user@myfinbudget.com',
    });
    userId = user.user_id;
    groceriesId = await createCategory('Groceries');
    leisureId = await createCategory('Leisure');
    excludedId = await createCategory('Excluded', 1);

    const account = await prisma.accounts.create({
      data: {
        name: 'Checking',
        type: MYFIN.ACCOUNT_TYPES.CHECKING,
        description: '',
        exclude_from_budgets: false,
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        users_user_id: userId,
        current_balance: 0n,
      },
    });
    const january = await prisma.budgets.create({
      data: { month: 1, year: 2026, observations: '', is_open: false, users_user_id: userId },
    });
    await prisma.budgets_has_categories.createMany({
      data: [
        {
          budgets_budget_id: january.budget_id,
          budgets_users_user_id: userId,
          categories_category_id: groceriesId,
          planned_amount_debit: 500_00n,
        },
        {
          budgets_budget_id: january.budget_id,
          budgets_users_user_id: userId,
          categories_category_id: leisureId,
          planned_amount_debit: 100_00n,
        },
      ],
    });
    await prisma.transactions.create({
      data: {
        date_timestamp: BigInt(new Date(2026, 0, 10).getTime() / 1000),
        amount: 400_00n,
        type: MYFIN.TRX_TYPES.EXPENSE,
        description: 'Groceries',
        accounts_account_from_id: account.account_id,
        categories_category_id: groceriesId,
      },
    });
  });

  const saveExampleConfig = () =>
    AnnualPlanService.saveConfig(userId, 2026, {
      version: 0,
      plans: [{ category_id: leisureId, margin: '250.50' }],
      routes: [
        { source_category_id: groceriesId, destination_category_id: leisureId, percent: 50 },
      ],
    });

  test('returns only enabled: false while the switch is off', async () => {
    await saveExampleConfig();
    const overview = await AnnualPlanService.getOverview(userId, 2026, new Date(2026, 1, 15));
    expect(overview).toEqual({ enabled: false, year: 2026 });
  });

  test('saves the configuration, bumps the version and rejects stale versions', async () => {
    const saved = await saveExampleConfig();
    expect(saved).toMatchObject({ version: 1, inherited: false });
    expect(saved.plans).toEqual([{ category_id: leisureId, margin: 250.5, keep_surplus: true }]);
    expect(saved.routes).toEqual([
      { source_category_id: groceriesId, destination_category_id: leisureId, percent: 50 },
    ]);
    await expect(saveExampleConfig()).rejects.toMatchObject({ code: 409 });
  });

  test('validates categories and percentages', async () => {
    const otherUser = await UserService.createUser({
      username: 'annual-plan-other',
      password: '123',
      email: 'annual-plan-other@myfinbudget.com',
    });
    const foreignId = await createCategory('Foreign', 0, otherUser.user_id);
    const save = (plans, routes = []) =>
      AnnualPlanService.saveConfig(userId, 2026, { version: 0, plans, routes });

    await expect(save([{ category_id: foreignId, margin: 1 }])).rejects.toMatchObject({
      code: 400,
    });
    await expect(save([{ category_id: excludedId, margin: 1 }])).rejects.toMatchObject({
      code: 400,
    });
    await expect(
      save(
        [
          { category_id: groceriesId, margin: 0 },
          { category_id: leisureId, margin: 0 },
        ],
        [
          { source_category_id: groceriesId, destination_category_id: leisureId, percent: 60 },
          { source_category_id: leisureId, destination_category_id: groceriesId, percent: 50 },
          { source_category_id: groceriesId, destination_category_id: leisureId, percent: 50 },
        ]
      )
    ).rejects.toMatchObject({ code: 400 });
    // The destination needs annual planning; the source does not.
    await expect(
      save(
        [{ category_id: groceriesId, margin: 0 }],
        [{ source_category_id: groceriesId, destination_category_id: leisureId, percent: 10 }]
      )
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      save(
        [{ category_id: leisureId, margin: 0 }],
        [{ source_category_id: groceriesId, destination_category_id: excludedId, percent: 10 }]
      )
    ).rejects.toMatchObject({ code: 400 });
  });

  test('computes the overview with routes when the switch is on', async () => {
    await saveExampleConfig();
    await UserService.setAnnualPlanningEnabled(userId, true);
    const overview = await AnnualPlanService.getOverview(userId, 2026, new Date(2026, 1, 15));
    if (!overview.enabled) throw new Error('expected an enabled overview');
    const leisure = overview.categories.find((category) => category.name === 'Leisure');
    const groceries = overview.categories.find((category) => category.name === 'Groceries');
    expect(groceries).toBeUndefined();
    expect(leisure).toMatchObject({ received: 50, closed_pool: 400.5 });
    expect(overview.totals).toMatchObject({ routed: 50 });
    expect(overview.left_budget).toEqual({
      total: 50,
      moved: 0,
      months: [{ month: 1, amount: 50, categories: [{ category_id: groceriesId, amount: 50 }] }],
    });
  });

  test('inherits the previous year until the new year is saved', async () => {
    await saveExampleConfig();
    const next = await AnnualPlanService.getConfig(userId, 2027);
    expect(next).toMatchObject({ version: 0, inherited: true, inherited_from_year: 2026 });
    expect(next.plans).toHaveLength(1);
    expect(next.routes).toHaveLength(1);
  });

  test('deleting a category removes its margin and routes', async () => {
    await saveExampleConfig();
    // Budget rows do not cascade, so free the category from January's budget first
    await prisma.budgets_has_categories.deleteMany({
      where: { categories_category_id: leisureId },
    });
    await prisma.categories.delete({ where: { category_id: leisureId } });
    const config = await AnnualPlanService.getConfig(userId, 2026);
    expect(config.plans).toEqual([]);
    expect(config.routes).toEqual([]);
  });

  test('backup and restore keep the annual plan', async () => {
    await saveExampleConfig();
    const backup = await BackupManager.createBackup(userId);
    await UserService.restoreUser(userId, JSON.parse(JSON.stringify(backup)));
    const restored = await AnnualPlanService.getConfig(userId, 2026);
    const categories = await prisma.categories.findMany({ where: { users_user_id: userId } });
    const idOf = (name: string) =>
      categories.find((category) => category.name === name)?.category_id;
    expect(restored.plans).toEqual([
      { category_id: idOf('Leisure'), margin: 250.5, keep_surplus: true },
    ]);
    expect(restored.routes).toEqual([
      {
        source_category_id: idOf('Groceries'),
        destination_category_id: idOf('Leisure'),
        percent: 50,
      },
    ]);
  });

  const savePlanWithMoves = () =>
    AnnualPlanService.saveConfig(userId, 2026, {
      version: 0,
      plans: [
        { category_id: groceriesId, margin: 300, keep_surplus: false },
        { category_id: leisureId, margin: 0 },
      ],
      routes: [],
      moves: [
        {
          source_category_id: groceriesId,
          destination_category_id: leisureId,
          amount: '60.00',
          moved_timestamp: 1_790_000_000,
        },
        { source_category_id: groceriesId, destination_category_id: null, amount: 15 },
      ],
    });

  test('saves whether the surplus is kept and the moves', async () => {
    const saved = await savePlanWithMoves();
    expect(saved.plans).toEqual([
      { category_id: groceriesId, margin: 300, keep_surplus: false },
      { category_id: leisureId, margin: 0, keep_surplus: true },
    ]);
    expect(saved.moves).toHaveLength(2);
    expect(saved.moves[0]).toMatchObject({
      source_category_id: groceriesId,
      destination_category_id: leisureId,
      amount: 60,
      moved_timestamp: 1_790_000_000,
    });
    expect(saved.moves[1]).toMatchObject({ destination_category_id: null, amount: 15 });

    await UserService.setAnnualPlanningEnabled(userId, true);
    const overview = await AnnualPlanService.getOverview(userId, 2026, new Date(2026, 1, 15));
    if (!overview.enabled) throw new Error('expected an enabled overview');
    const groceries = overview.categories.find((category) => category.name === 'Groceries');
    const leisure = overview.categories.find((category) => category.name === 'Leisure');
    // January: groceries kept 0 of its 100 surplus (it does not keep it), then moved 75 away.
    expect(groceries).toMatchObject({
      keep_surplus: false,
      closed_pool: 225,
      account: { margin: 300, left_budget: 100, kept_surplus: 0 },
    });
    expect(leisure).toMatchObject({ closed_pool: 160 });
    expect(overview.left_budget).toMatchObject({ total: 115, moved: 15 });
  });

  test('keeps the saved surplus setting and moves when an older client saves without them', async () => {
    await savePlanWithMoves();
    const saved = await AnnualPlanService.saveConfig(userId, 2026, {
      version: 1,
      plans: [
        { category_id: groceriesId, margin: 400 },
        { category_id: leisureId, margin: 0 },
      ],
      routes: [],
    });
    expect(saved.plans[0]).toMatchObject({ margin: 400, keep_surplus: false });
    expect(saved.moves).toHaveLength(2);

    // Taking Leisure out of the plan drops the move that went there
    const trimmed = await AnnualPlanService.saveConfig(userId, 2026, {
      version: 2,
      plans: [{ category_id: groceriesId, margin: 400 }],
      routes: [],
    });
    expect(trimmed.moves).toEqual([
      expect.objectContaining({ destination_category_id: null, amount: 15 }),
    ]);
  });

  test('validates moves and does not inherit them', async () => {
    const save = (moves) =>
      AnnualPlanService.saveConfig(userId, 2026, {
        version: 0,
        plans: [{ category_id: groceriesId, margin: 100 }],
        routes: [],
        moves,
      });
    await expect(
      save([{ source_category_id: groceriesId, destination_category_id: leisureId, amount: 1 }])
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      save([{ source_category_id: groceriesId, destination_category_id: groceriesId, amount: 1 }])
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      save([{ source_category_id: groceriesId, destination_category_id: null, amount: 0 }])
    ).rejects.toMatchObject({ code: 400 });

    await savePlanWithMoves();
    const next = await AnnualPlanService.getConfig(userId, 2027);
    expect(next.plans).toHaveLength(2);
    expect(next.moves).toEqual([]);
  });

  test('rejects moves from categories outside the plan and badly formed amounts', async () => {
    const save = (moves) =>
      AnnualPlanService.saveConfig(userId, 2026, {
        version: 0,
        plans: [
          { category_id: groceriesId, margin: 100 },
          { category_id: leisureId, margin: 0 },
        ],
        routes: [],
        moves,
      });
    await expect(
      save([{ source_category_id: excludedId, destination_category_id: groceriesId, amount: 1 }])
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      save([{ source_category_id: groceriesId, destination_category_id: null, amount: -5 }])
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      save([{ source_category_id: groceriesId, destination_category_id: null, amount: '1.234' }])
    ).rejects.toMatchObject({ code: 400 });
    // Nothing was saved by the rejected attempts
    expect(await AnnualPlanService.getConfig(userId, 2026)).toMatchObject({
      version: 0,
      moves: [],
    });
  });

  test('a stale save with moves changes nothing', async () => {
    await savePlanWithMoves();
    await expect(
      AnnualPlanService.saveConfig(userId, 2026, {
        version: 0,
        plans: [{ category_id: groceriesId, margin: 1 }],
        routes: [],
        moves: [],
      })
    ).rejects.toMatchObject({ code: 409 });
    const config = await AnnualPlanService.getConfig(userId, 2026);
    expect(config.version).toBe(1);
    expect(config.plans).toHaveLength(2);
    expect(config.moves.map((move) => move.amount)).toEqual([60, 15]);
  });

  test('an overspent category shows a negative balance in the overview', async () => {
    await saveExampleConfig();
    await UserService.setAnnualPlanningEnabled(userId, true);
    const account = await prisma.accounts.findFirstOrThrow({ where: { users_user_id: userId } });
    await prisma.transactions.create({
      data: {
        date_timestamp: BigInt(new Date(2026, 0, 20).getTime() / 1000),
        amount: 700_00n,
        type: MYFIN.TRX_TYPES.EXPENSE,
        description: 'Holidays',
        accounts_account_from_id: account.account_id,
        categories_category_id: leisureId,
      },
    });
    const overview = await AnnualPlanService.getOverview(userId, 2026, new Date(2026, 1, 15));
    if (!overview.enabled) throw new Error('expected an enabled overview');
    const leisure = overview.categories.find((category) => category.name === 'Leisure');
    // 250.50 margin + 50 from Groceries - 600 overspent in January
    expect(leisure).toMatchObject({
      received: 50,
      closed_pool: -299.5,
      account: { margin: 250.5, overspent: 600, received: 50 },
    });
    expect(leisure?.free_now).toBeLessThan(0);
  });

  test('backup and restore keep the moves', async () => {
    await savePlanWithMoves();
    const backup = await BackupManager.createBackup(userId);
    await UserService.restoreUser(userId, JSON.parse(JSON.stringify(backup)));
    const restored = await AnnualPlanService.getConfig(userId, 2026);
    expect(restored.plans.map((plan) => plan.keep_surplus)).toEqual([false, true]);
    expect(restored.moves.map((move) => move.amount)).toEqual([60, 15]);
  });
});
