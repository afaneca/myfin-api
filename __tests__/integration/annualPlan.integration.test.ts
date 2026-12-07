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
      plans: [
        { category_id: groceriesId, margin: 0 },
        { category_id: leisureId, margin: '250.50' },
      ],
      routes: [
        { source_category_id: groceriesId, destination_category_id: leisureId, percent: 50 },
        { source_category_id: groceriesId, destination_category_id: null, percent: 50 },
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
    expect(saved.plans).toEqual([
      { category_id: groceriesId, margin: 0 },
      { category_id: leisureId, margin: 250.5 },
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
          { source_category_id: groceriesId, destination_category_id: null, percent: 50 },
        ]
      )
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      save(
        [{ category_id: groceriesId, margin: 0 }],
        [{ source_category_id: groceriesId, destination_category_id: leisureId, percent: 10 }]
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
    expect(groceries).toMatchObject({ closed_pool: 0, routed_out: 100, routed_to_savings: 50 });
    expect(leisure).toMatchObject({ received: 50, closed_pool: 400.5 });
    expect(overview.totals).toMatchObject({ routed: 100, set_aside_to_savings: 50 });
  });

  test('sends surplus to a category excluded from budgets as money set aside', async () => {
    await AnnualPlanService.saveConfig(userId, 2026, {
      version: 0,
      plans: [{ category_id: groceriesId, margin: 0 }],
      routes: [
        { source_category_id: groceriesId, destination_category_id: excludedId, percent: 100 },
      ],
    });
    await UserService.setAnnualPlanningEnabled(userId, true);
    const overview = await AnnualPlanService.getOverview(userId, 2026, new Date(2026, 1, 15));
    if (!overview.enabled) throw new Error('expected an enabled overview');
    expect(overview.categories.map((category) => category.name)).toEqual(['Groceries']);
    expect(overview.set_aside).toEqual([
      expect.objectContaining({ category_id: excludedId, name: 'Excluded', amount: 100 }),
    ]);
    expect(overview.totals).toMatchObject({ routed: 100, set_aside_to_savings: 100 });
  });

  test('inherits the previous year until the new year is saved', async () => {
    await saveExampleConfig();
    const next = await AnnualPlanService.getConfig(userId, 2027);
    expect(next).toMatchObject({ version: 0, inherited: true, inherited_from_year: 2026 });
    expect(next.plans).toHaveLength(2);
    expect(next.routes).toHaveLength(2);
  });

  test('deleting a category removes its margin and routes', async () => {
    await saveExampleConfig();
    await prisma.categories.delete({ where: { category_id: leisureId } });
    const config = await AnnualPlanService.getConfig(userId, 2026);
    expect(config.plans.map((plan) => plan.category_id)).toEqual([groceriesId]);
    expect(config.routes).toEqual([
      { source_category_id: groceriesId, destination_category_id: null, percent: 50 },
    ]);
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
      { category_id: idOf('Groceries'), margin: 0 },
      { category_id: idOf('Leisure'), margin: 250.5 },
    ]);
    expect(restored.routes).toHaveLength(2);
  });
});
