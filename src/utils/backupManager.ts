import { normalizeItems, validateCents } from '../services/budgetAllocationService.js';
import { createRequire } from 'node:module';
import { prisma } from '../config/prisma.js';
import { GOAL_COLOR_GRADIENTS, GOAL_ICON_KEYS, MYFIN } from '../consts.js';
import { RestoreUserErrorCodes } from '../controllers/userController.js';
import APIError from '../errorHandling/apiError.js';
import type { Prisma } from '../generated/prisma/client.js';
import AccountService from '../services/accountService.js';
import CategoryService from '../services/categoryService.js';
import EntityService from '../services/entityService.js';
import RuleService from '../services/ruleService.js';
import TagService from '../services/tagService.js';
import UserService from '../services/userService.js';
import Logger from './Logger.js';
import ConvertUtils from './convertUtils.js';
import { isSameMajorVersion } from './textUtils.js';

const require = createRequire(import.meta.url);
const { version } = require('../../package.json');

export interface BackupData {
  apiVersion: string;
  accounts?: Prisma.accountsGetPayload<object>[];
  balances_snapshot?: Prisma.balances_snapshotGetPayload<object>[];
  budgets?: Prisma.budgetsGetPayload<object>[];
  budgets_has_categories?: Prisma.budgets_has_categoriesGetPayload<object>[];
  budget_category_items?: Prisma.budget_category_itemsGetPayload<object>[];
  annual_plan_years?: Prisma.annual_plan_yearsGetPayload<object>[];
  category_annual_plans?: Prisma.category_annual_plansGetPayload<object>[];
  category_surplus_routes?: Prisma.category_surplus_routesGetPayload<object>[];
  annual_plan_moves?: Prisma.annual_plan_movesGetPayload<object>[];
  categories?: Prisma.categoriesGetPayload<object>[];
  entities?: Prisma.entitiesGetPayload<object>[];
  tags?: Prisma.tagsGetPayload<object>[];
  invest_asset_evo_snapshot?: Prisma.invest_asset_evo_snapshotGetPayload<object>[];
  invest_assets?: Prisma.invest_assetsGetPayload<object>[];
  /** Only in older backups, and ignored on restore. */
  invest_desired_allocations?: Array<Record<string, unknown>>;
  invest_transactions?: Prisma.invest_transactionsGetPayload<object>[];
  rules?: Prisma.rulesGetPayload<object>[];
  goals?: Prisma.goalsGetPayload<object>[];
  goal_has_accounts?: Prisma.goal_has_accountGetPayload<object>[];
  transactions?: Prisma.transactionsGetPayload<object>[];
  transaction_has_tags?: Prisma.transaction_has_tagsGetPayload<object>[];
}

const RESTORABLE_VALUATION_SOURCES = ['observed', 'carried', 'generated', 'legacy', 'auto'];

class BackupManager {
  static async createBackup(userId: bigint, dbClient = prisma): Promise<BackupData> {
    const [
      accounts,
      balancesSnapshot,
      budgets,
      budgetsHasCategories,
      categories,
      entities,
      tags,
      investAssetEvoSnapshot,
      investAssets,
      investTransactions,
      rules,
      goals,
      goalHasAccounts,
      transactions,
      transactionHasTags,
    ] = await Promise.all([
      // Accounts
      dbClient.accounts.findMany({
        where: { users_user_id: userId },
      }),

      // Balances snapshots
      dbClient.balances_snapshot.findMany({
        where: {
          accounts: { users_user_id: userId },
        },
      }),

      // Budgets
      dbClient.budgets.findMany({
        where: { users_user_id: userId },
      }),

      // Budget has categories
      dbClient.budgets_has_categories.findMany({
        where: { budgets_users_user_id: userId },
      }),

      // Categories
      dbClient.categories.findMany({
        where: { users_user_id: userId },
      }),

      // Entities
      dbClient.entities.findMany({
        where: { users_user_id: userId },
      }),

      // Tags
      dbClient.tags.findMany({
        where: { users_user_id: userId },
      }),

      // Investment snapshots
      dbClient.invest_asset_evo_snapshot.findMany({
        where: {
          invest_assets: { users_user_id: userId },
        },
      }),

      // Invest assets
      dbClient.invest_assets.findMany({
        where: { users_user_id: userId },
      }),

      // Investment transactions
      dbClient.invest_transactions.findMany({
        where: {
          invest_assets: { users_user_id: userId },
        },
      }),

      // Rules
      dbClient.rules.findMany({
        where: { users_user_id: userId },
      }),

      // Goals
      dbClient.goals.findMany({
        where: { users_user_id: userId },
      }),

      dbClient.goal_has_account.findMany({
        where: { goals: { users_user_id: userId } },
      }),

      // Transactions
      dbClient.transactions.findMany({
        where: {
          OR: [
            { accounts_transactions_accounts_account_from_idToaccounts: { users_user_id: userId } },
            { accounts_transactions_accounts_account_to_idToaccounts: { users_user_id: userId } },
          ],
        },
      }),

      // Transaction tags
      dbClient.transaction_has_tags.findMany({
        where: { tags: { users_user_id: userId } },
      }),
    ]);

    return {
      apiVersion: version,
      accounts,
      balances_snapshot: balancesSnapshot,
      budgets,
      budgets_has_categories: budgetsHasCategories,
      budget_category_items: await dbClient.budget_category_items.findMany({
        where: { budgets_users_user_id: userId },
        orderBy: [{ sort_order: 'asc' }, { item_id: 'asc' }],
      }),
      annual_plan_years: await dbClient.annual_plan_years.findMany({
        where: { users_user_id: userId },
        orderBy: { year: 'asc' },
      }),
      category_annual_plans: await dbClient.category_annual_plans.findMany({
        where: { users_user_id: userId },
        orderBy: [{ year: 'asc' }, { categories_category_id: 'asc' }],
      }),
      category_surplus_routes: await dbClient.category_surplus_routes.findMany({
        where: { users_user_id: userId },
        orderBy: [{ year: 'asc' }, { source_category_id: 'asc' }, { sort_order: 'asc' }],
      }),
      annual_plan_moves: await dbClient.annual_plan_moves.findMany({
        where: { users_user_id: userId },
        orderBy: [{ year: 'asc' }, { move_id: 'asc' }],
      }),
      categories,
      entities,
      tags,
      invest_asset_evo_snapshot: investAssetEvoSnapshot,
      invest_assets: investAssets,
      invest_transactions: investTransactions,
      rules,
      goals,
      goal_has_accounts: goalHasAccounts,
      transactions,
      transaction_has_tags: transactionHasTags,
    };
  }

  static async restoreBackup(userId: bigint, data: BackupData, dbClient = prisma) {
    if (!isSameMajorVersion(data.apiVersion, version)) {
      throw APIError.notAcceptable(
        'This backups is not compatible with your API version.',
        RestoreUserErrorCodes.IncompatibleVersions
      );
    }

    // We need to map the previous ids to the newly generated ones to maintain the already existing associations between entities
    const accountIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const categoryIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const entityIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const tagIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const assetIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const budgetIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const goalIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>
    const trxIdMap: Map<bigint, bigint> = new Map(); // <old id, new id>

    const restoredItems = data.budget_category_items ?? [];
    const parentKey = (row: {
      budgets_budget_id: unknown;
      budgets_users_user_id: unknown;
      categories_category_id: unknown;
    }) => `${row.budgets_budget_id}:${row.budgets_users_user_id}:${row.categories_category_id}`;
    const parents = new Map(
      (data.budgets_has_categories ?? []).map((row) => [parentKey(row), row])
    );
    const totals = new Map<string, bigint>();
    for (const item of restoredItems) {
      if (
        !parents.has(parentKey(item)) ||
        !['EXPENSE', 'INCOME'].includes(item.direction) ||
        !/^\d+$/.test(String(item.amount))
      )
        throw APIError.badRequest(
          'Invalid budget breakdown in backup.',
          'BUDGET_BREAKDOWN_INVALID'
        );
      const cents = BigInt(item.amount);
      normalizeItems([
        {
          label: item.label,
          amount: `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`,
          sort_order: item.sort_order,
        },
      ]);
      const key = `${parentKey(item)}:${item.direction}`;
      totals.set(key, (totals.get(key) ?? 0n) + cents);
    }
    for (const [key, parent] of parents) {
      for (const direction of ['EXPENSE', 'INCOME']) {
        const sum = totals.get(`${key}:${direction}`);
        if (sum !== undefined) validateCents(sum);
        if (
          sum !== undefined &&
          (sum > BigInt(Number.MAX_SAFE_INTEGER) ||
            sum !==
              BigInt(
                direction === 'EXPENSE' ? parent.planned_amount_debit : parent.planned_amount_credit
              ))
        )
          throw APIError.badRequest(
            'Budget breakdown totals in backup do not match their allocation.',
            'BUDGET_BREAKDOWN_CONFLICT'
          );
      }
    }

    // Delete all previous records
    Logger.addLog('BackupManager > Restore | Deleting all user data...');
    await UserService.deleteAllUserData(userId, dbClient);
    Logger.addLog('BackupManager > Restore | Data successfully deleted!');

    // region Accounts
    const accountPromises = data.accounts.map(async (account) => {
      if (!Object.values(MYFIN.ACCOUNT_TYPES).includes(account.type)) {
        throw APIError.notAcceptable(
          `Account type not recognized for account #${account.account_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      if (!Object.values(MYFIN.ACCOUNT_STATUS).includes(account.status)) {
        throw APIError.notAcceptable(
          `Account status not recognized for account #${account.account_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      if (typeof account.exclude_from_budgets !== 'boolean') {
        throw APIError.notAcceptable(
          `Account exclude_from_budgets flag not recognized for account #${account.account_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      const newAccount = await dbClient.accounts.create({
        data: {
          name: account.name,
          type: account.type,
          description: account.description,
          exclude_from_budgets: account.exclude_from_budgets,
          status: account.status,
          users_user_id: userId,
          current_balance: account.current_balance,
          created_timestamp: account.created_timestamp,
          updated_timestamp: account.updated_timestamp,
          color_gradient: account.color_gradient,
          follows_asset_value:
            account.follows_asset_value === true && account.type === MYFIN.ACCOUNT_TYPES.INVESTING,
        },
      });

      // Map old ID to new ID
      accountIdMap.set(account.account_id, newAccount.account_id);
      return newAccount;
    });
    // endregion
    // region Categories
    const categoryPromises = data.categories.map(async (category) => {
      if (!Object.values([0, 1]).includes(category.exclude_from_budgets)) {
        throw APIError.notAcceptable(
          `Category exclude_from_budgets flag not recognized for category #${category.category_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      if (!Object.values(MYFIN.CATEGORY_STATUS).includes(category.status)) {
        throw APIError.notAcceptable(
          `Category status not recognized for category #${category.category_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      const newCategory = await CategoryService.createCategory(
        {
          type: category.type,
          users_user_id: userId,
          name: category.name,
          description: category.description,
          color_gradient: category.color_gradient,
          icon_key: category.icon_key,
          status: category.status,
          exclude_from_budgets: category.exclude_from_budgets,
          system_key: Object.values(MYFIN.CATEGORY_SYSTEM_KEYS).includes(category.system_key)
            ? category.system_key
            : null,
        },
        dbClient
      );
      // Map old ID to new ID
      categoryIdMap.set(category.category_id, newCategory.category_id);
      return newCategory;
    });
    // endregion
    // region Entities
    const entityPromises = data.entities.map(async (entity) => {
      const newEntity = await EntityService.createEntity(
        {
          users_user_id: userId,
          name: entity.name,
        },
        dbClient
      );

      // Map old ID to new ID
      entityIdMap.set(entity.entity_id, newEntity.entity_id);
      return newEntity;
    });
    // endregion
    // region Tags
    const tagPromises = data.tags.map(async (tag) => {
      const newTag = await TagService.createTag(
        {
          users_user_id: userId,
          name: tag.name,
          description: tag.description,
        },
        dbClient
      );

      // Map old ID to new ID
      tagIdMap.set(tag.tag_id, newTag.tag_id);
      return newTag;
    });
    // endregion
    // region Invest Assets
    const assetPromises = data.invest_assets.map(async (asset) => {
      if (!Object.values(MYFIN.INVEST.ASSET_TYPE).includes(asset.type)) {
        throw APIError.notAcceptable(
          `Asset type not recognized for asset #${asset.asset_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      const newAsset = await dbClient.invest_assets.create({
        data: {
          name: asset.name,
          ticker: asset.ticker,
          units: asset.units,
          type: asset.type,
          broker: asset.broker,
          valuation_mode:
            asset.valuation_mode === 'cash' ||
            (asset.valuation_mode === 'price' && asset.price_symbol)
              ? asset.valuation_mode
              : 'manual',
          price_symbol: asset.price_symbol ?? null,
          price_currency: asset.price_currency ?? null,
          price_status: asset.price_status ?? null,
          price_synced_at: asset.price_synced_at ?? null,
          price_linked_at: asset.price_linked_at ?? null,
          created_at: asset.created_at,
          updated_at: asset.updated_at,
          users_user_id: userId,
        },
      });

      // Map old ID to new ID
      assetIdMap.set(asset.asset_id, newAsset.asset_id);
      return newAsset;
    });
    // endregion
    // region Budgets
    const budgetPromises = data.budgets.map(async (budget) => {
      const newBudget = await dbClient.budgets.create({
        data: {
          month: budget.month,
          year: budget.year,
          observations: budget.observations,
          is_open: budget.is_open,
          users_user_id: userId,
        },
      });

      // Map old ID to new ID
      budgetIdMap.set(budget.budget_id, newBudget.budget_id);
      return newBudget;
    });
    // endregion
    //region Goals
    const goalPromises = data.goals.map(async (goal) => {
      const newGoal = await dbClient.goals.create({
        data: {
          name: goal.name,
          description: goal.description,
          amount: goal.amount,
          created_at: goal.created_at,
          updated_at: goal.updated_at,
          users_user_id: userId,
          due_date: goal.due_date,
          priority: goal.priority,
          is_archived: goal.is_archived,
          // Older backups have no icon or colour; unknown values fall back to the defaults.
          icon_key: GOAL_ICON_KEYS.includes(goal.icon_key) ? goal.icon_key : null,
          color_gradient: GOAL_COLOR_GRADIENTS.includes(goal.color_gradient)
            ? goal.color_gradient
            : null,
        },
      });

      // Map old ID to new ID
      goalIdMap.set(goal.goal_id, newGoal.goal_id);
      return newGoal;
    });
    //endregion
    Logger.addLog('BackupManager > Restore | Importing core entities...');
    await Promise.all([
      ...accountPromises,
      ...categoryPromises,
      ...entityPromises,
      ...tagPromises,
      ...assetPromises,
      ...budgetPromises,
      ...goalPromises,
    ]);
    Logger.addLog('BackupManager > Restore | Core entities successfully imported!');

    // Accounts and assets are created side by side, so assets get their account afterwards
    for (const asset of data.invest_assets) {
      const accountId =
        asset.accounts_account_id == null ? undefined : accountIdMap.get(asset.accounts_account_id);
      if (accountId === undefined) continue;
      await dbClient.invest_assets.update({
        where: { asset_id: assetIdMap.get(asset.asset_id) },
        data: { accounts_account_id: accountId },
      });
    }

    // region Rules
    // check if all values are valid
    const rulePromises = data.rules.map(async (rule) => {
      if (
        !Object.values(MYFIN.RULES.OPERATOR).includes(rule.matcher_account_from_id_operator) ||
        !Object.values(MYFIN.RULES.OPERATOR).includes(rule.matcher_account_to_id_operator) ||
        !Object.values(MYFIN.RULES.OPERATOR).includes(rule.matcher_amount_operator) ||
        !Object.values(MYFIN.RULES.OPERATOR).includes(rule.matcher_type_operator) ||
        !Object.values(MYFIN.RULES.OPERATOR).includes(rule.matcher_description_operator)
      ) {
        throw APIError.notAcceptable(
          `Rule operator not recognized for rule #${rule.rule_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      if (typeof rule.assign_is_essential !== 'boolean') {
        throw APIError.notAcceptable(
          `Rule assign_is_essential flag not recognized for rule #${rule.rule_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      const newRule = await RuleService.createRule(
        userId,
        {
          users_user_id: userId,
          matcher_description_operator: rule.matcher_description_operator,
          matcher_description_value: rule.matcher_description_value,
          matcher_amount_operator: rule.matcher_amount_operator,
          matcher_amount_value: rule.matcher_amount_value
            ? ConvertUtils.convertBigIntegerToFloat(rule.matcher_amount_value)
            : undefined,
          matcher_type_operator: rule.matcher_type_operator,
          matcher_type_value: rule.matcher_type_value,
          matcher_account_to_id_operator: rule.matcher_account_to_id_operator,
          matcher_account_to_id_value: accountIdMap.get(rule.matcher_account_to_id_value),
          matcher_account_from_id_operator: rule.matcher_account_from_id_operator,
          matcher_account_from_id_value: accountIdMap.get(rule.matcher_account_from_id_value),
          assign_category_id: categoryIdMap.get(rule.assign_category_id),
          assign_entity_id: entityIdMap.get(rule.assign_entity_id),
          assign_account_to_id: accountIdMap.get(rule.assign_account_to_id),
          assign_account_from_id: accountIdMap.get(rule.assign_account_from_id),
          assign_type: rule.assign_type,
          assign_is_essential: rule.assign_is_essential,
        },
        dbClient
      );
      return newRule;
    });
    // endregion

    //region Transactions
    const trxPromises = data.transactions.map(async (trx) => {
      if (!Object.values(MYFIN.TRX_TYPES).includes(trx.type)) {
        throw APIError.notAcceptable(
          `Transaction type not recognized for transaction #${trx.transaction_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      const newTrx = await dbClient.transactions.create({
        data: {
          date_timestamp: trx.date_timestamp,
          description: trx.description,
          amount: trx.amount,
          type: trx.type,
          entities_entity_id: entityIdMap.get(trx.entities_entity_id),
          accounts_account_from_id: accountIdMap.get(trx.accounts_account_from_id),
          accounts_account_to_id: accountIdMap.get(trx.accounts_account_to_id),
          categories_category_id: categoryIdMap.get(trx.categories_category_id),
          is_essential: trx.is_essential,
        },
      });
      trxIdMap.set(trx.transaction_id, newTrx.transaction_id);
      return newTrx;
    });
    // endregion
    // region Asset Transactions
    const assetTrxPromises = data.invest_transactions.map(async (trx) => {
      if (!Object.values(MYFIN.INVEST.TRX_TYPE).includes(trx.type)) {
        throw APIError.notAcceptable(
          `Asset transaction type not recognized for transaction #${trx.transaction_id}`,
          RestoreUserErrorCodes.MalformedBackup
        );
      }

      const newTrx = await dbClient.invest_transactions.create({
        data: {
          date_timestamp: trx.date_timestamp,
          units: trx.units,
          fees_taxes_amount: trx.fees_taxes_amount,
          fees_taxes_units: trx.fees_taxes_units,
          total_price: trx.total_price,
          note: trx.note,
          type: trx.type,
          invest_assets_asset_id: assetIdMap.get(trx.invest_assets_asset_id),
          created_at: trx.created_at,
          updated_at: trx.updated_at,
        },
      });
      return newTrx;
    });
    // endregion

    Logger.addLog('BackupManager > Restore | Importing transactions...');
    await Promise.all([...rulePromises, ...trxPromises, ...assetTrxPromises]);
    Logger.addLog('BackupManager > Restore | Transactions successfully imported!');

    // region Transaction Tags
    // Backups made before tags were exported have no transaction_has_tags
    const transactionTags = (data.transaction_has_tags ?? [])
      .map((link) => ({
        transactions_transaction_id: trxIdMap.get(link.transactions_transaction_id),
        tags_tag_id: tagIdMap.get(link.tags_tag_id),
      }))
      .filter((link) => link.transactions_transaction_id && link.tags_tag_id);
    if (transactionTags.length > 0) {
      await dbClient.transaction_has_tags.createMany({ data: transactionTags });
    }
    // endregion

    // region Asset Evolution Snapshots
    const assetEvoSnapshots = data.invest_asset_evo_snapshot.map(async (snapshot) => {
      const newSnapshot = await dbClient.invest_asset_evo_snapshot.create({
        data: {
          month: snapshot.month,
          year: snapshot.year,
          units: snapshot.units,
          invested_amount: snapshot.invested_amount,
          current_value: snapshot.current_value,
          invest_assets_asset_id: assetIdMap.get(snapshot.invest_assets_asset_id),
          created_at: snapshot.created_at,
          updated_at: snapshot.updated_at,
          withdrawn_amount: snapshot.withdrawn_amount,
          income_amount: snapshot.income_amount ?? 0,
          cost_amount: snapshot.cost_amount ?? 0,
          fees_taxes: snapshot.fees_taxes ?? 0,
          observed_units: snapshot.observed_units ?? null,
          price_used: snapshot.price_used ?? null,
          // Older backups have no source: their values count as typed, as before.
          valuation_source: RESTORABLE_VALUATION_SOURCES.includes(snapshot.valuation_source)
            ? snapshot.valuation_source
            : 'legacy',
        },
      });
      return newSnapshot;
    });
    // endregion

    // region Budget Categories
    const budgetCategoriesPromises = (data.budgets_has_categories ?? []).map(async (category) => {
      const newBudgetCategory = await dbClient.budgets_has_categories.create({
        data: {
          budgets_budget_id: budgetIdMap.get(category.budgets_budget_id),
          budgets_users_user_id: userId,
          categories_category_id: categoryIdMap.get(category.categories_category_id),
          planned_amount_credit: category.planned_amount_credit,
          planned_amount_debit: category.planned_amount_debit,
          current_amount: category.current_amount,
        },
      });

      return newBudgetCategory;
    });
    // endregion

    await Promise.all(budgetCategoriesPromises);
    for (const item of restoredItems) {
      const parent = parents.get(parentKey(item));
      await dbClient.budget_category_items.create({
        data: {
          budgets_budget_id: budgetIdMap.get(parent.budgets_budget_id),
          budgets_users_user_id: userId,
          categories_category_id: categoryIdMap.get(parent.categories_category_id),
          direction: item.direction,
          label: item.label.trim(),
          amount: BigInt(item.amount),
          sort_order: item.sort_order,
        },
      });
    }

    // region Annual planning
    // Backups made before annual planning existed have none of these keys
    const toYear = (value: unknown) => {
      const year = Number(value);
      if (!Number.isInteger(year) || year < 1900 || year > 9999) {
        throw APIError.notAcceptable(
          'Invalid annual planning year in backup.',
          RestoreUserErrorCodes.MalformedBackup
        );
      }
      return year;
    };
    const restoredPlanYears = new Set<number>();
    for (const planYear of data.annual_plan_years ?? []) {
      const year = toYear(planYear.year);
      restoredPlanYears.add(year);
      await dbClient.annual_plan_years.create({
        data: {
          users_user_id: userId,
          year,
          version: Number(planYear.version ?? 0),
          updated_timestamp: BigInt(planYear.updated_timestamp ?? 0),
        },
      });
    }
    const annualPlans = (data.category_annual_plans ?? []).map((plan) => {
      const categoryId = categoryIdMap.get(plan.categories_category_id);
      const year = toYear(plan.year);
      if (!categoryId || !restoredPlanYears.has(year) || !/^\d+$/.test(String(plan.margin_amount))) {
        throw APIError.notAcceptable(
          'Invalid annual planning margin in backup.',
          RestoreUserErrorCodes.MalformedBackup
        );
      }
      return {
        users_user_id: userId,
        categories_category_id: categoryId,
        year,
        margin_amount: validateCents(BigInt(plan.margin_amount)),
        // Backups made before this setting existed keep the surplus in the category
        keep_surplus: plan.keep_surplus !== false,
      };
    });
    if (annualPlans.length > 0) {
      await dbClient.category_annual_plans.createMany({ data: annualPlans });
    }
    const surplusRoutes = (data.category_surplus_routes ?? []).map((route) => {
      const source = categoryIdMap.get(route.source_category_id);
      const destination =
        route.destination_category_id === null || route.destination_category_id === undefined
          ? null
          : categoryIdMap.get(route.destination_category_id);
      const percent = Number(route.percent);
      if (
        !source ||
        destination === undefined ||
        !restoredPlanYears.has(toYear(route.year)) ||
        !Number.isInteger(percent) ||
        percent < 1 ||
        percent > 100
      ) {
        throw APIError.notAcceptable(
          'Invalid annual planning route in backup.',
          RestoreUserErrorCodes.MalformedBackup
        );
      }
      return {
        users_user_id: userId,
        year: toYear(route.year),
        source_category_id: source,
        destination_category_id: destination,
        percent,
        sort_order: Number(route.sort_order ?? 0),
      };
    });
    if (surplusRoutes.length > 0) {
      await dbClient.category_surplus_routes.createMany({ data: surplusRoutes });
    }
    const annualMoves = (data.annual_plan_moves ?? []).map((move) => {
      const source = categoryIdMap.get(move.source_category_id);
      const destination =
        move.destination_category_id === null || move.destination_category_id === undefined
          ? null
          : categoryIdMap.get(move.destination_category_id);
      if (
        !source ||
        destination === undefined ||
        !restoredPlanYears.has(toYear(move.year)) ||
        !/^\d+$/.test(String(move.amount)) ||
        BigInt(move.amount) <= 0n
      ) {
        throw APIError.notAcceptable(
          'Invalid annual planning move in backup.',
          RestoreUserErrorCodes.MalformedBackup
        );
      }
      return {
        users_user_id: userId,
        year: toYear(move.year),
        source_category_id: source,
        destination_category_id: destination,
        amount: validateCents(BigInt(move.amount)),
        moved_timestamp: BigInt(move.moved_timestamp ?? 0),
      };
    });
    if (annualMoves.length > 0) {
      await dbClient.annual_plan_moves.createMany({ data: annualMoves });
    }
    // endregion

    // region Goal Accounts
    const goalAccountsPromises = data.goal_has_accounts.map(async (account) => {
      const newGoalAccount = await dbClient.goal_has_account.create({
        data: {
          accounts_account_id: accountIdMap.get(account.accounts_account_id),
          goals_goal_id: goalIdMap.get(account.goals_goal_id),
          match_type: account.match_type,
          match_value: account.match_value,
        },
      });

      return newGoalAccount;
    });
    // endregion

    Logger.addLog('BackupManager > Restore | Recalculating balances...');
    await Promise.all([
      AccountService.recalculateAllUserAccountsBalances(userId, dbClient),
      ...budgetCategoriesPromises,
      ...assetEvoSnapshots,
      ...goalAccountsPromises,
    ]);
    Logger.addLog('BackupManager > Restore | Balances successfully recalculated!');

    return Promise.resolve('ok');
  }
}

export default BackupManager;
