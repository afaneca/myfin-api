import { z } from 'zod';
import {
  UNTRUSTED_TEXT_NOTE,
  accountTypeLabel,
  amount,
  budgetItems,
  isoDate,
  named,
  nonEmpty,
  optionalId,
  statusLabel,
  trxTypeCode,
  trxTypeLabel,
  yearMonth,
} from './format.js';
import { type ToolContext, defineTool } from './types.js';

// biome-ignore lint/suspicious/noExplicitAny: REST payloads are untyped JSON
type Json = any;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const monthSchema = z.number().int().min(1).max(12).describe('Month number, 1-12');
const yearSchema = z.number().int().min(1970).max(9999).describe('Four-digit year');
const trxTypeSchema = z.enum(['expense', 'income', 'transfer']);
const yearMonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .describe('Month as YYYY-MM');

const currentMonth = () => {
  const now = new Date();
  return { month: now.getUTCMonth() + 1, year: now.getUTCFullYear() };
};

const formatTransaction = (trx: Json) => ({
  transaction_id: optionalId(trx.transaction_id),
  date: isoDate(trx.date_timestamp),
  type: trxTypeLabel(trx.type),
  amount: amount(trx.amount),
  description: trx.description ?? '',
  category: named(trx.categories_category_id ?? trx.category_id, trx.category_name),
  entity: named(trx.entity_id ?? trx.entities_entity_id, trx.entity_name),
  account_from: named(trx.accounts_account_from_id, trx.account_from_name),
  account_to: named(trx.accounts_account_to_id, trx.account_to_name),
  tags: Array.isArray(trx.tags) ? trx.tags.map((tag: Json) => tag.name ?? tag).filter(Boolean) : [],
  is_essential: trx.is_essential === undefined ? undefined : Boolean(trx.is_essential),
});

const formatAccount = (acc: Json) => ({
  account_id: optionalId(acc.account_id),
  name: acc.name,
  type: accountTypeLabel(acc.type),
  status: statusLabel(acc.status),
  balance: amount(acc.balance ?? acc.current_balance),
  excluded_from_budgets: Boolean(acc.exclude_from_budgets),
  description: acc.description || undefined,
});

const sumCategories = (categories: Json[], key: string) =>
  amount(categories.reduce((total, cat) => total + amount(cat[key]), 0));

const findBudgetId = async (ctx: ToolContext, month: number, year: number) => {
  const budgets: Json[] = await ctx.api.call('GET /budgets/list/summary');
  const match = budgets.find((b) => Number(b.month) === month && Number(b.year) === year);
  return match ? Number(match.budget_id) : null;
};

const getOverview = defineTool({
  name: 'get_overview',
  access: 'read',
  title: 'Financial overview',
  description:
    "Start here. Returns the user's currency, net worth across accounts, this month's income, expenses and balance, the last 6 months' balance, and how many accounts, categories, budgets, etc. exist.",
  inputSchema: z.object({}),
  annotations: READ_ONLY,
  run: async (_args, ctx) => {
    const { month, year } = currentMonth();
    const [accounts, counts, months, distribution] = await Promise.all([
      ctx.api.call<Json[]>('GET /accounts/'),
      ctx.api.call<Json>('GET /stats/userStats'),
      ctx.api.call<Json[]>('GET /stats/dashboard/month-by-month', { query: { limit: 6 } }),
      ctx.api.call<Json>('GET /stats/dashboard/month-expenses-income-distribution', {
        query: { month, year },
      }),
    ]);
    const active = accounts.filter((acc) => statusLabel(acc.status) === 'active');
    const categories: Json[] = distribution?.categories ?? [];
    const income = sumCategories(categories, 'current_amount_credit');
    const expenses = sumCategories(categories, 'current_amount_debit');
    return {
      currency: ctx.currency,
      net_worth: amount(accounts.reduce((total, acc) => total + amount(acc.balance), 0)),
      active_accounts: active.length,
      this_month: {
        month: yearMonth(year, month),
        income,
        expenses,
        balance: amount(income - expenses),
      },
      recent_months: months.map((m) => ({
        month: yearMonth(Number(m.year), Number(m.month)),
        balance: amount(m.balance_value),
      })),
      counts: {
        accounts: counts.nr_of_accounts,
        transactions: counts.nr_of_trx,
        categories: counts.nr_of_categories,
        entities: counts.nr_of_entities,
        tags: counts.nr_of_tags,
        budgets: counts.nr_of_budgets,
        rules: counts.nr_of_rules,
        goals: counts.nr_of_goals,
      },
      notes:
        'Income and expenses exclude transfers between accounts and categories excluded from budgets.',
    };
  },
});

const listAccounts = defineTool({
  name: 'list_accounts',
  access: 'read',
  title: 'List accounts',
  description: 'Lists accounts with their id, type, status and current balance.',
  inputSchema: z.object({
    include_inactive: z.boolean().default(false).describe('Also return inactive accounts'),
  }),
  annotations: READ_ONLY,
  run: async ({ include_inactive }, ctx) => {
    const accounts = (await ctx.api.call<Json[]>('GET /accounts/')).map(formatAccount);
    return {
      currency: ctx.currency,
      accounts: include_inactive
        ? accounts
        : accounts.filter((account) => account.status === 'active'),
    };
  },
});

const listCategoriesEntitiesTags = defineTool({
  name: 'list_categories_entities_tags',
  access: 'read',
  title: 'List categories, entities and tags',
  description:
    'Returns every category, entity (payee or payer) and tag with its id. Use it to map names such as "groceries" to the ids other tools expect.',
  inputSchema: z.object({}),
  annotations: READ_ONLY,
  run: async (_args, ctx) => {
    const data = await ctx.api.call<Json>('GET /user/categoriesEntitiesTags');
    return {
      categories: (data.categories ?? []).map((cat: Json) => ({
        category_id: optionalId(cat.category_id),
        name: cat.name,
      })),
      entities: (data.entities ?? []).map((ent: Json) => ({
        entity_id: optionalId(ent.entity_id),
        name: ent.name,
      })),
      tags: (data.tags ?? []).map((tag: Json) => ({
        tag_id: optionalId(tag.tag_id),
        name: tag.name,
      })),
    };
  },
});

const searchTransactions = defineTool({
  name: 'search_transactions',
  access: 'read',
  title: 'Search transactions',
  description:
    'Searches transactions, newest first. The query matches description, amount, category, entity, account and tag text. Optionally limit to one month (month and year together). Paginated.',
  inputSchema: z
    .object({
      query: z.string().max(200).optional().describe('Text to search for'),
      month: monthSchema.optional(),
      year: yearSchema.optional(),
      page: z.number().int().min(0).default(0).describe('Page number, starting at 0'),
      page_size: z.number().int().min(1).max(100).default(50),
    })
    .refine((args) => (args.month === undefined) === (args.year === undefined), {
      message: 'month and year must be given together',
    }),
  annotations: READ_ONLY,
  run: async ({ query, month, year, page, page_size }, ctx) => {
    const data = await ctx.api.call<Json>('GET /trxs/filteredByPage/:page', {
      params: { page },
      query: { query, month, year, page_size },
    });
    const filtered = Number(data.filtered_count ?? 0);
    return {
      currency: ctx.currency,
      page,
      page_size,
      matching_count: filtered,
      has_more: (page + 1) * page_size < filtered,
      transactions: (data.results ?? []).map(formatTransaction),
      notes: UNTRUSTED_TEXT_NOTE,
    };
  },
});

const getCategoryMonthTransactions = defineTool({
  name: 'get_category_month_transactions',
  access: 'read',
  title: 'Transactions of a category in a month',
  description:
    'Returns every transaction of one category in one month, optionally only one type. Get category ids from list_categories_entities_tags.',
  inputSchema: z.object({
    category_id: z.number().int().positive(),
    month: monthSchema,
    year: yearSchema,
    type: trxTypeSchema.optional(),
  }),
  annotations: READ_ONLY,
  run: async ({ category_id, month, year, type }, ctx) => {
    const data = await ctx.api.call<Json[]>('GET /trxs/inMonthAndCategory', {
      query: { cat_id: category_id, month, year, type: type ? trxTypeCode(type) : undefined },
    });
    const transactions = (data ?? []).map(formatTransaction);
    return {
      currency: ctx.currency,
      category_id,
      month: yearMonth(year, month),
      count: transactions.length,
      total: amount(transactions.reduce((total, trx) => total + trx.amount, 0)),
      transactions,
      notes: UNTRUSTED_TEXT_NOTE,
    };
  },
});

const listBudgets = defineTool({
  name: 'list_budgets',
  access: 'read',
  title: 'List monthly budgets',
  description:
    'Lists monthly budgets, newest first, with planned income, planned expenses, planned balance and savings rate. Use get_budget for the per-category detail of one month.',
  inputSchema: z.object({
    status: z.enum(['open', 'closed', 'all']).default('all'),
    page: z.number().int().min(0).default(0),
    page_size: z.number().int().min(1).max(60).default(24),
  }),
  annotations: READ_ONLY,
  run: async ({ status, page, page_size }, ctx) => {
    const data = await ctx.api.call<Json>('GET /budgets/filteredByPage/:page', {
      params: { page },
      query: {
        page_size,
        status: status === 'open' ? 'O' : status === 'closed' ? 'C' : undefined,
      },
    });
    const filtered = Number(data.filtered_count ?? 0);
    return {
      currency: ctx.currency,
      page,
      has_more: (page + 1) * page_size < filtered,
      budgets: (data.results ?? []).map((b: Json) => ({
        budget_id: optionalId(b.budget_id),
        month: yearMonth(Number(b.year), Number(b.month)),
        is_open: Boolean(b.is_open),
        planned_income: amount(b.credit_amount),
        planned_expenses: amount(b.debit_amount),
        planned_balance: amount(b.balance_value),
        savings_rate_percentage: amount(b.savings_rate_percentage),
        observations: b.observations || undefined,
      })),
    };
  },
});

const getBudget = defineTool({
  name: 'get_budget',
  access: 'read',
  title: 'Get one monthly budget',
  description:
    "Returns one month's budget by category: planned and actual income and expenses, the planned items a category's plan is split into (expense_items, income_items), plus 12-month averages. Pass budget_id, or month and year. Categories with nothing planned or spent are left out unless include_empty is true.",
  inputSchema: z
    .object({
      budget_id: z.number().int().positive().optional(),
      month: monthSchema.optional(),
      year: yearSchema.optional(),
      include_empty: z.boolean().default(false),
    })
    .refine(
      (args) =>
        args.budget_id !== undefined || (args.month !== undefined && args.year !== undefined),
      { message: 'Pass budget_id, or month and year' }
    ),
  annotations: READ_ONLY,
  run: async ({ budget_id, month, year, include_empty }, ctx) => {
    const id = budget_id ?? (await findBudgetId(ctx, month, year));
    if (id === null) {
      return { found: false, message: `There is no budget for ${yearMonth(year, month)}.` };
    }
    const budget = await ctx.api.call<Json>('GET /budgets/:id', { params: { id } });
    const categories = (budget.categories ?? [])
      .map((cat: Json) => ({
        category_id: optionalId(cat.category_id),
        name: cat.name,
        planned_expenses: amount(cat.planned_amount_debit),
        actual_expenses: amount(cat.current_amount_debit),
        planned_income: amount(cat.planned_amount_credit),
        actual_income: amount(cat.current_amount_credit),
        avg_12_months_expenses: amount(cat.avg_12_months_debit),
        avg_12_months_income: amount(cat.avg_12_months_credit),
        excluded_from_budgets: Boolean(cat.exclude_from_budgets) || undefined,
        // The planned items a category's plan is split into, when it has any
        expense_items: nonEmpty(budgetItems(cat.expense_items)),
        income_items: nonEmpty(budgetItems(cat.income_items)),
      }))
      .filter(
        (cat: Json) =>
          include_empty ||
          cat.planned_expenses ||
          cat.actual_expenses ||
          cat.planned_income ||
          cat.actual_income
      );
    const counted = categories.filter((cat: Json) => !cat.excluded_from_budgets);
    return {
      found: true,
      currency: ctx.currency,
      budget_id: id,
      month: yearMonth(Number(budget.year), Number(budget.month)),
      is_open: Boolean(budget.is_open),
      observations: budget.observations || undefined,
      initial_balance: amount(budget.initial_balance),
      totals: {
        planned_income: sumCategories(counted, 'planned_income'),
        actual_income: sumCategories(counted, 'actual_income'),
        planned_expenses: sumCategories(counted, 'planned_expenses'),
        actual_expenses: sumCategories(counted, 'actual_expenses'),
        essential_expenses: amount(budget.debit_essential_trx_total),
      },
      transaction_count: budget.transaction_count,
      categories,
    };
  },
});

const getYearPlanner = defineTool({
  name: 'get_year_planner',
  access: 'read',
  title: 'Year planner',
  description:
    'Returns the Year planner for a year: whether it is turned on, planned vs actual per category for the year so far, and its configuration (yearly margins, surplus routes and recorded moves).',
  inputSchema: z.object({
    year: yearSchema,
    include_months: z
      .boolean()
      .default(false)
      .describe('Also return the month-by-month planned and actual values per category'),
  }),
  annotations: READ_ONLY,
  run: async ({ year, include_months }, ctx) => {
    const [overview, summary, config] = await Promise.all([
      ctx.api.call<Json>('GET /budgets/annual/:year', { params: { year } }),
      ctx.api.call<Json>('GET /budgets/annual/:year/summary', { params: { year } }),
      ctx.api.call<Json>('GET /budgets/annual/:year/config', { params: { year } }),
    ]);
    return {
      currency: ctx.currency,
      year,
      enabled: Boolean(overview?.enabled),
      overview,
      summary: {
        months_with_budget: summary?.budget_months ?? [],
        last_month_included: summary?.last_month_to_date,
        totals: summary?.totals,
        categories: (summary?.categories ?? []).map((cat: Json) => ({
          category_id: optionalId(cat.category_id),
          name: cat.name,
          planned_year: amount(cat.planned_year),
          planned_ytd: amount(cat.planned_ytd),
          actual_ytd: amount(cat.actual_ytd),
          unbudgeted_actual_ytd: amount(cat.unbudgeted_actual_ytd),
          months: include_months ? cat.months : undefined,
        })),
      },
      config,
    };
  },
});

const getMonthBreakdown = defineTool({
  name: 'get_month_breakdown',
  access: 'read',
  title: 'Month breakdown by category',
  description:
    'Where the money went (and came from) in one month: actual expenses and income per category, largest expenses first.',
  inputSchema: z.object({ month: monthSchema, year: yearSchema }),
  annotations: READ_ONLY,
  run: async ({ month, year }, ctx) => {
    const data = await ctx.api.call<Json>(
      'GET /stats/dashboard/month-expenses-income-distribution',
      { query: { month, year } }
    );
    const categories = (data?.categories ?? [])
      .map((cat: Json) => ({
        category_id: optionalId(cat.category_id),
        name: cat.name,
        expenses: amount(cat.current_amount_debit),
        income: amount(cat.current_amount_credit),
        planned_expenses: amount(cat.planned_amount_debit),
        planned_income: amount(cat.planned_amount_credit),
      }))
      .filter(
        (cat: Json) => cat.expenses || cat.income || cat.planned_expenses || cat.planned_income
      )
      .sort((a: Json, b: Json) => b.expenses - a.expenses);
    const expenses = sumCategories(categories, 'expenses');
    const income = sumCategories(categories, 'income');
    return {
      currency: ctx.currency,
      month: yearMonth(year, month),
      income,
      expenses,
      balance: amount(income - expenses),
      categories,
    };
  },
});

const getCategoryTrend = defineTool({
  name: 'get_category_trend',
  access: 'read',
  title: 'Trend of a category, entity or tag',
  description:
    'Monthly expense or income totals over time for exactly one category, entity or tag. Optionally limit to a range of months.',
  inputSchema: z
    .object({
      category_id: z.number().int().positive().optional(),
      entity_id: z.number().int().positive().optional(),
      tag_id: z.number().int().positive().optional(),
      kind: z.enum(['expense', 'income']).default('expense'),
      from: yearMonthSchema.optional(),
      to: yearMonthSchema.optional(),
    })
    .refine(
      (args) =>
        [args.category_id, args.entity_id, args.tag_id].filter((id) => id !== undefined).length ===
        1,
      { message: 'Pass exactly one of category_id, entity_id or tag_id' }
    ),
  annotations: READ_ONLY,
  run: async ({ category_id, entity_id, tag_id, kind, from, to }, ctx) => {
    const route =
      kind === 'income'
        ? 'GET /stats/category-income-evolution'
        : 'GET /stats/category-expenses-evolution';
    const data = await ctx.api.call<Json[]>(route, {
      query: { cat_id: category_id, ent_id: entity_id, tag_id },
    });
    const series = (data ?? [])
      .map((point: Json) => ({
        month: yearMonth(Number(point.year), Number(point.month)),
        value: amount(point.value),
      }))
      .filter((point) => (!from || point.month >= from) && (!to || point.month <= to))
      .sort((a, b) => a.month.localeCompare(b.month));
    return {
      currency: ctx.currency,
      kind,
      category_id,
      entity_id,
      tag_id,
      total: amount(series.reduce((total, point) => total + point.value, 0)),
      series,
    };
  },
});

const getYearlyTotals = defineTool({
  name: 'get_yearly_totals',
  access: 'read',
  title: 'Yearly totals',
  description:
    'Income and expenses for one year, in total and per category, entity and tag. Also returns the year of the first transaction, to know how far back data goes.',
  inputSchema: z.object({ year: yearSchema }),
  annotations: READ_ONLY,
  run: async ({ year }, ctx) => {
    const data = await ctx.api.call<Json>('GET /stats/year-by-year-income-expense-distribution', {
      query: { year },
    });
    const rows = (list: Json[], idKey: string, prefix: string) =>
      (list ?? [])
        .map((row) => ({
          [idKey]: optionalId(row[idKey]),
          name: row.name,
          income: amount(row[`${prefix}_yearly_income`]),
          expenses: amount(row[`${prefix}_yearly_expense`]),
        }))
        .filter((row) => row.income || row.expenses)
        .sort((a, b) => b.expenses - a.expenses);
    const categories = rows(data?.categories, 'category_id', 'category');
    return {
      currency: ctx.currency,
      year,
      year_of_first_transaction: data?.year_of_first_trx ?? null,
      income: sumCategories(categories, 'income'),
      expenses: sumCategories(categories, 'expenses'),
      categories,
      entities: rows(data?.entities, 'entity_id', 'entity'),
      tags: rows(data?.tags, 'tag_id', 'tag'),
      notes: 'Totals are summed over categories, so they leave out uncategorized transactions.',
    };
  },
});

const getNetWorth = defineTool({
  name: 'get_net_worth',
  access: 'read',
  title: 'Net worth history and projection',
  description:
    'Month-end balance of all accounts over time (optionally per account), plus the projected balance for future months from open budgets.',
  inputSchema: z.object({
    from: yearMonthSchema.optional(),
    to: yearMonthSchema.optional(),
    per_account: z.boolean().default(false),
  }),
  annotations: READ_ONLY,
  run: async ({ from, to, per_account }, ctx) => {
    const [snapshots, projections, accounts] = await Promise.all([
      ctx.api.call<Json[]>('GET /accounts/stats/balance-snapshots/'),
      ctx.api.call<Json>('GET /stats/stats/monthly-patrimony-projections'),
      ctx.api.call<Json[]>('GET /accounts/'),
    ]);
    const accountNames = new Map(accounts.map((acc) => [Number(acc.account_id), acc.name]));
    const history = (snapshots ?? [])
      .map((snap: Json) => {
        const perAccount = (snap.account_snapshots ?? []).map((acc: Json) => ({
          account_id: Number(acc.account_id),
          name: accountNames.get(Number(acc.account_id)) ?? null,
          balance: amount(acc.balance),
        }));
        return {
          month: yearMonth(Number(snap.year), Number(snap.month)),
          total: amount(perAccount.reduce((total: number, acc: Json) => total + acc.balance, 0)),
          accounts: per_account ? perAccount : undefined,
        };
      })
      .filter((point) => (!from || point.month >= from) && (!to || point.month <= to));
    return {
      currency: ctx.currency,
      history,
      projection: (projections?.budgets ?? []).map((b: Json) => ({
        month: yearMonth(Number(b.year), Number(b.month)),
        budget_id: optionalId(b.budget_id),
        planned_balance: amount(b.planned_balance),
        projected_start: amount(b.planned_initial_balance),
        projected_end: amount(b.planned_final_balance),
      })),
    };
  },
});

const getInvestments = defineTool({
  name: 'get_investments',
  access: 'read',
  title: 'Investments',
  description:
    'Investment assets with their latest value and invested amount, overall returns (ROI), returns per year, and the split of current value by asset type.',
  inputSchema: z.object({}),
  annotations: READ_ONLY,
  run: async (_args, ctx) => {
    const [assets, stats] = await Promise.all([
      ctx.api.call<Json[]>('GET /invest/assets/summary'),
      ctx.api.call<Json>('GET /invest/assets/stats'),
    ]);
    const latestByAsset = new Map<number, Json>();
    for (const snap of stats?.monthly_snapshots ?? []) {
      const id = Number(snap.asset_id);
      const current = latestByAsset.get(id);
      const key = Number(snap.year) * 100 + Number(snap.month);
      if (!current || key > Number(current.year) * 100 + Number(current.month)) {
        latestByAsset.set(id, snap);
      }
    }
    return {
      currency: ctx.currency,
      totals: {
        current_value: amount(stats?.total_current_value),
        invested: amount(stats?.total_currently_invested_value),
        roi_value: amount(stats?.global_roi_value),
        roi_percentage: amount(stats?.global_roi_percentage),
        current_year_roi_value: amount(stats?.current_year_roi_value),
        current_year_roi_percentage: amount(stats?.current_year_roi_percentage),
      },
      assets: (assets ?? []).map((asset: Json) => {
        const snap = latestByAsset.get(Number(asset.asset_id));
        return {
          asset_id: optionalId(asset.asset_id),
          name: asset.name,
          ticker: asset.ticker || undefined,
          type: asset.type,
          broker: snap?.asset_broker || undefined,
          value_as_of: snap ? yearMonth(Number(snap.year), Number(snap.month)) : null,
          current_value: snap ? amount(snap.current_value) : null,
          invested: snap ? amount(snap.invested_amount) : null,
          units: snap ? amount(snap.units) : null,
          // Cash-like assets get their value from their transactions; values entered by hand still win.
          value_from_transactions: asset.valuation_mode === 'cash' || undefined,
          // Market-priced assets: units held × the month's closing price of this symbol.
          market_price_symbol:
            asset.valuation_mode === 'price' ? asset.price_symbol || undefined : undefined,
        };
      }),
      distribution_by_type: (stats?.current_value_distribution ?? []).map((row: Json) => ({
        type: row.type,
        value: amount(row.value),
        percentage: amount(row.percentage),
      })),
      roi_by_year: Object.fromEntries(
        Object.entries(stats?.combined_roi_by_year ?? {}).map(([year, row]: [string, Json]) => [
          year,
          {
            roi_value: amount(row.roi_value),
            roi_percentage: amount(row.roi_percentage),
            start_value: amount(row.beginning_value),
            end_value: amount(row.ending_value),
            net_contributions: amount(row.total_net_flows),
          },
        ])
      ),
    };
  },
});

const listGoals = defineTool({
  name: 'list_goals',
  access: 'read',
  title: 'List goals',
  description:
    'Savings goals with target amount, amount funded so far from their linked accounts, priority and due date.',
  inputSchema: z.object({ include_archived: z.boolean().default(false) }),
  annotations: READ_ONLY,
  run: async ({ include_archived }, ctx) => {
    const data = await ctx.api.call<Json>('GET /goals/');
    return {
      currency: ctx.currency,
      goals: (data?.goals ?? [])
        .filter((goal: Json) => include_archived || !goal.is_archived)
        .map((goal: Json) => ({
          goal_id: optionalId(goal.goal_id),
          name: goal.name,
          description: goal.description || undefined,
          priority: goal.priority,
          target_amount: amount(goal.amount),
          funded_amount: amount(goal.currently_funded_amount),
          remaining: amount(
            Math.max(0, amount(goal.amount) - amount(goal.currently_funded_amount))
          ),
          due_date: goal.due_date ? isoDate(goal.due_date) : null,
          is_archived: Boolean(goal.is_archived),
          is_underfunded: Boolean(goal.is_underfunded),
          funding_accounts: (goal.funding_accounts ?? []).map((fa: Json) => ({
            account_id: optionalId(fa.account_id),
            funding_type: fa.funding_type,
            funding_amount: amount(fa.funding_amount),
            current_funding: amount(fa.current_funding),
          })),
        })),
      unallocated_funding: amount(data?.unallocated_funding?.total_amount),
      notes: UNTRUSTED_TEXT_NOTE,
    };
  },
});

const suggestCategory = defineTool({
  name: 'suggest_category',
  access: 'read',
  title: 'Suggest category and entity',
  description:
    "Runs MyFin's rules for a transaction that hasn't been created yet and returns the category, entity and accounts they assign. Changes nothing.",
  inputSchema: z.object({
    description: z.string().min(1).max(500),
    amount: z.number().positive().describe('Amount as a positive decimal'),
    type: trxTypeSchema,
    account_from_id: z.number().int().positive().optional(),
    account_to_id: z.number().int().positive().optional(),
  }),
  annotations: READ_ONLY,
  run: async (args, ctx) => {
    const [suggestion, lookups, accounts] = await Promise.all([
      ctx.api.call<Json>('POST /trxs/auto-cat-trx', {
        body: {
          description: args.description,
          amount: args.amount,
          type: trxTypeCode(args.type),
          // The rules engine expects numbers here; 0 matches no account.
          account_from_id: args.account_from_id ?? 0,
          account_to_id: args.account_to_id ?? 0,
        },
      }),
      ctx.api.call<Json>('GET /user/categoriesEntitiesTags'),
      ctx.api.call<Json[]>('GET /accounts/'),
    ]);
    const nameOf = (list: Json[], key: string, id: unknown) =>
      list.find((row) => Number(row[key]) === Number(id))?.name ?? null;
    const ref = (list: Json[], key: string, id: unknown) => {
      const parsed = optionalId(id);
      return parsed ? { id: parsed, name: nameOf(list, key, parsed) } : null;
    };
    const matched = optionalId(suggestion?.matching_rule);
    return {
      matched_rule_id: matched,
      category: ref(lookups.categories ?? [], 'category_id', suggestion?.selectedCategoryID),
      entity: ref(lookups.entities ?? [], 'entity_id', suggestion?.selectedEntityID),
      account_from: ref(accounts, 'account_id', suggestion?.selectedAccountFromID),
      account_to: ref(accounts, 'account_id', suggestion?.selectedAccountToID),
      is_essential:
        suggestion?.isEssential === undefined || suggestion?.isEssential === null
          ? null
          : Boolean(suggestion.isEssential),
      notes: matched ? undefined : 'No rule matched this transaction.',
    };
  },
});

export const readTools = [
  getOverview,
  listAccounts,
  listCategoriesEntitiesTags,
  searchTransactions,
  getCategoryMonthTransactions,
  listBudgets,
  getBudget,
  getYearPlanner,
  getMonthBreakdown,
  getCategoryTrend,
  getYearlyTotals,
  getNetWorth,
  getInvestments,
  listGoals,
  suggestCategory,
];
