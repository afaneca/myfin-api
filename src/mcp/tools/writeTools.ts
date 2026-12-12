import { z } from 'zod';
import {
  CATEGORY_ICON_KEYS,
  COLOR_GRADIENTS,
  DEFAULT_CATEGORY_ICON_KEY,
  MYFIN,
} from '../../consts.js';
import AnnualPlanService from '../../services/annualPlanService.js';
import TransactionService, { accountProblem } from '../../services/transactionService.js';
import { rethrowServiceError } from '../internalApi.js';
import { amount, budgetItems, isoDate, optionalId, trxTypeCode, yearMonth } from './format.js';
import { findOwnedTransaction, transactionView } from './transactionLookup.js';
import { type McpToolDefinition, type ToolContext, ToolInputError, defineTool } from './types.js';

/**
 * Tools that change data. They are only listed to grants with full access, may only call routes in
 * MCP_WRITE_ROUTES, and a call from a read-only grant is answered with 403 insufficient_scope.
 * Each changes one record per call and reports its id for the audit log.
 */

// biome-ignore lint/suspicious/noExplicitAny: REST payloads are untyped JSON
type Json = any;

const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const OVERWRITE = { ...WRITE, destructiveHint: true, idempotentHint: true } as const;
const DELETE = { ...WRITE, destructiveHint: true } as const;

/** Appended to every write tool description. */
const CONFIRM =
  'Resolve ids with the list tools first, and confirm anything ambiguous (amount, date, account, category) with the user before calling.';

const idSchema = z.number().int().positive();
const yearSchema = z.number().int().min(1970).max(9999).describe('Four-digit year');
const monthSchema = z.number().int().min(1).max(12).describe('Month number, 1-12');

export const hasAtMostTwoDecimals = (value: number) =>
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

const moneySchema = z
  .number()
  .nonnegative()
  .max(1_000_000_000)
  .refine(hasAtMostTwoDecimals, { message: 'Use at most two decimal places' });
export const positiveMoneySchema = moneySchema.refine((value) => value > 0, {
  message: 'Must be greater than 0',
});

/** YYYY-MM-DD to unix seconds at 09:00 UTC, the time the web app stores a picked date at. */
export const dateToTimestamp = (date: string) => {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day, 9) / 1000;
};

export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => isoDate(dateToTimestamp(value)) === value, { message: 'Not a valid date' })
  .describe('Date as YYYY-MM-DD');

const trxTypeSchema = z.enum(['expense', 'income', 'transfer']);

const loadCatalog = (ctx: ToolContext) => ctx.api.call<Json>('GET /user/categoriesEntitiesTags');

/** Maps tag ids to the tag names the transaction routes expect, refusing unknown ids. */
const tagNamesFor = async (ctx: ToolContext, tagIds: number[]) => {
  if (!tagIds.length) return [];
  const catalog = await loadCatalog(ctx);
  const byId = new Map<number, string>(
    (catalog.tags ?? []).map((tag: Json) => [Number(tag.tag_id), String(tag.name)])
  );
  const unknown = tagIds.filter((id) => !byId.has(id));
  if (unknown.length) {
    throw new ToolInputError(
      `Unknown tag id(s): ${unknown.join(', ')}. Use list_categories_entities_tags to find tag ids, or create_tag to add one.`
    );
  }
  return [...new Set(tagIds)].map((id) => byId.get(id) as string);
};

const requireTransaction = async (ctx: ToolContext, transactionId: number) => {
  const trx = await findOwnedTransaction(ctx.userId, transactionId);
  if (!trx) {
    throw new ToolInputError(
      `Transaction ${transactionId} was not found. Use search_transactions to find its id.`
    );
  }
  return trx;
};

// TRANSACTIONS

const createTransaction = defineTool({
  name: 'create_transaction',
  access: 'write',
  title: 'Add a transaction',
  description: `Adds one expense, income or transfer. Expenses need account_from_id, income needs account_to_id, transfers need both. Amount is a positive decimal in the user's currency. Category, entity and tags are optional and given by id (see list_categories_entities_tags and list_accounts). ${CONFIRM}`,
  inputSchema: z
    .object({
      type: trxTypeSchema,
      amount: positiveMoneySchema.describe('Positive amount, e.g. 12.5'),
      date: dateSchema,
      description: z.string().trim().max(500).default(''),
      account_from_id: idSchema.optional().describe('Account the money leaves (expense, transfer)'),
      account_to_id: idSchema
        .optional()
        .describe('Account the money arrives in (income, transfer)'),
      category_id: idSchema.optional(),
      entity_id: idSchema.optional().describe('Payee or payer'),
      tag_ids: z.array(idSchema).max(20).default([]),
      is_essential: z.boolean().default(false).describe('Whether the expense is essential'),
    })
    .superRefine((args, issue) => {
      const problem = accountProblem(
        trxTypeCode(args.type),
        args.account_from_id,
        args.account_to_id
      );
      if (problem) issue.addIssue({ code: 'custom', message: problem });
    }),
  annotations: WRITE,
  run: async (args, ctx) => {
    // Expenses have no destination account and income no source account
    const accountFromId = args.type === 'income' ? undefined : args.account_from_id;
    const accountToId = args.type === 'expense' ? undefined : args.account_to_id;
    const tags = await tagNamesFor(ctx, args.tag_ids);
    const { locals } = await ctx.api.callWithLocals('POST /trxs/step1', {
      body: {
        type: trxTypeCode(args.type),
        amount: args.amount,
        date_timestamp: dateToTimestamp(args.date),
        description: args.description,
        account_from_id: accountFromId,
        account_to_id: accountToId,
        category_id: args.category_id,
        entity_id: args.entity_id,
        is_essential: args.is_essential,
        tags: JSON.stringify(tags),
      },
    });
    const id = optionalId(locals.createdId);
    if (id !== null) ctx.setAuditRecord(`transaction ${id}`);
    const created = id === null ? null : await findOwnedTransaction(ctx.userId, id);
    return { created: true, currency: ctx.currency, transaction: created };
  },
});

const nullableId = idSchema.nullable();

const updateTransaction = defineTool({
  name: 'update_transaction',
  access: 'write',
  title: 'Change a transaction',
  description: `Changes fields of one transaction; fields left out keep their value. Pass null to clear category_id, entity_id or an account. tag_ids replaces all tags. Changing the type to expense clears the destination account and to income clears the source account. Account balances are recalculated. ${CONFIRM}`,
  inputSchema: z.object({
    transaction_id: idSchema,
    type: trxTypeSchema.optional(),
    amount: positiveMoneySchema.optional(),
    date: dateSchema.optional(),
    description: z.string().trim().max(500).optional(),
    account_from_id: nullableId.optional(),
    account_to_id: nullableId.optional(),
    category_id: nullableId.optional(),
    entity_id: nullableId.optional(),
    tag_ids: z.array(idSchema).max(20).optional().describe('Replaces every tag'),
    is_essential: z.boolean().optional(),
  }),
  annotations: OVERWRITE,
  run: async (args, ctx) => {
    const { transaction_id: transactionId, ...changes } = args;
    if (Object.values(changes).every((value) => value === undefined)) {
      throw new ToolInputError(
        'Nothing to change: pass at least one field besides transaction_id.'
      );
    }
    const toId = (value: number | null | undefined): bigint | null | undefined =>
      value === null || value === undefined ? (value as null | undefined) : BigInt(value);
    const tags = args.tag_ids === undefined ? undefined : await tagNamesFor(ctx, args.tag_ids);
    const { before, after } = await TransactionService.patchTransaction(
      ctx.userId,
      BigInt(transactionId),
      {
        type: args.type && trxTypeCode(args.type),
        amount: args.amount,
        date_timestamp: args.date === undefined ? undefined : dateToTimestamp(args.date),
        description: args.description,
        account_from_id: toId(args.account_from_id),
        account_to_id: toId(args.account_to_id),
        category_id: toId(args.category_id),
        entity_id: toId(args.entity_id),
        is_essential: args.is_essential,
        tags,
      }
    ).catch((err) => {
      if (err?.code === 404) {
        throw new ToolInputError(
          `Transaction ${transactionId} was not found. Use search_transactions to find its id.`
        );
      }
      return rethrowServiceError(err);
    });
    ctx.setAuditRecord(`transaction ${transactionId}`);
    return {
      updated: true,
      currency: ctx.currency,
      before: transactionView(before),
      after: transactionView(after),
    };
  },
});

const deleteTransaction = defineTool({
  name: 'delete_transaction',
  access: 'write',
  title: 'Delete a transaction',
  description: `Deletes one transaction by id and returns what was deleted. This cannot be undone, so confirm with the user first, naming the transaction's date, amount and description. Account balances are recalculated. ${CONFIRM}`,
  inputSchema: z.object({ transaction_id: idSchema }),
  annotations: DELETE,
  run: async ({ transaction_id: transactionId }, ctx) => {
    const current = await requireTransaction(ctx, transactionId);
    ctx.setAuditRecord(`transaction ${transactionId}`);
    await ctx.api.call('DELETE /trxs/', { body: { transaction_id: transactionId } });
    return { deleted: true, currency: ctx.currency, transaction: current };
  },
});

// CATEGORIES, ENTITIES, TAGS

const findByName = (items: Json[] | undefined, name: string) =>
  (items ?? []).find((item) => String(item.name).toLowerCase() === name.toLowerCase());

const createCategory = defineTool({
  name: 'create_category',
  access: 'write',
  title: 'Add a category',
  description: `Adds one category. Names must be unique; an existing category with the same name is reported instead of creating a duplicate. ${CONFIRM}`,
  inputSchema: z.object({
    name: z.string().trim().min(1).max(255),
    description: z.string().trim().max(500).default(''),
    color: z
      .enum(COLOR_GRADIENTS as [string, ...string[]])
      .default('blue-gradient')
      .describe('Colour shown in the app'),
    icon: z
      .enum(CATEGORY_ICON_KEYS as [string, ...string[]])
      .default(DEFAULT_CATEGORY_ICON_KEY)
      .describe('Icon shown in the app'),
    exclude_from_budgets: z
      .boolean()
      .default(false)
      .describe('Leave this category out of budgets and their totals'),
  }),
  annotations: WRITE,
  run: async (args, ctx) => {
    const existing = findByName((await loadCatalog(ctx)).categories, args.name);
    if (existing) {
      throw new ToolInputError(
        `A category named "${existing.name}" already exists (category_id ${existing.category_id}).`
      );
    }
    const { locals } = await ctx.api.callWithLocals('POST /cats/', {
      body: {
        name: args.name,
        description: args.description,
        color_gradient: args.color,
        icon_key: args.icon,
        status: MYFIN.CATEGORY_STATUS.ACTIVE,
        exclude_from_budgets: args.exclude_from_budgets,
      },
    });
    const id = optionalId(locals.createdId);
    if (id !== null) ctx.setAuditRecord(`category ${id}`);
    return { created: true, category: { category_id: id, name: args.name } };
  },
});

const createEntity = defineTool({
  name: 'create_entity',
  access: 'write',
  title: 'Add an entity',
  description: `Adds one entity (a payee or payer, such as a shop or employer). Names must be unique; an existing entity with the same name is reported instead of creating a duplicate. ${CONFIRM}`,
  inputSchema: z.object({ name: z.string().trim().min(1).max(255) }),
  annotations: WRITE,
  run: async (args, ctx) => {
    const existing = findByName((await loadCatalog(ctx)).entities, args.name);
    if (existing) {
      throw new ToolInputError(
        `An entity named "${existing.name}" already exists (entity_id ${existing.entity_id}).`
      );
    }
    const { locals } = await ctx.api.callWithLocals('POST /entities/', {
      body: { name: args.name },
    });
    const id = optionalId(locals.createdId);
    if (id !== null) ctx.setAuditRecord(`entity ${id}`);
    return { created: true, entity: { entity_id: id, name: args.name } };
  },
});

const createTag = defineTool({
  name: 'create_tag',
  access: 'write',
  title: 'Add a tag',
  description: `Adds one tag. Names must be unique; an existing tag with the same name is reported instead of creating a duplicate. ${CONFIRM}`,
  inputSchema: z.object({
    name: z.string().trim().min(1).max(255),
    description: z.string().trim().max(500).default(''),
  }),
  annotations: WRITE,
  run: async (args, ctx) => {
    const existing = findByName((await loadCatalog(ctx)).tags, args.name);
    if (existing) {
      throw new ToolInputError(
        `A tag named "${existing.name}" already exists (tag_id ${existing.tag_id}).`
      );
    }
    const { locals } = await ctx.api.callWithLocals('POST /tags/', {
      body: { name: args.name, description: args.description },
    });
    const id = optionalId(locals.createdId);
    if (id !== null) ctx.setAuditRecord(`tag ${id}`);
    return { created: true, tag: { tag_id: id, name: args.name } };
  },
});

// BUDGETS

const budgetItemsSchema = z
  .array(z.object({ label: z.string().trim().min(1).max(255), amount: moneySchema }))
  .max(50)
  .optional();

/** The category's plan in a budget read with GET /budgets/:id. */
const plannedValues = (cat: Json) => ({
  planned_expenses: amount(cat.planned_amount_debit),
  planned_income: amount(cat.planned_amount_credit),
  expense_items: budgetItems(cat.expense_items),
  income_items: budgetItems(cat.income_items),
});

const setBudgetValues = defineTool({
  name: 'set_budget_values',
  access: 'write',
  title: 'Set planned budget amounts',
  description: `Sets the plan of one or more categories in one monthly budget (find it with list_budgets or get_budget). Values replace what was planned. Closed budgets can't be changed. Plan a category either as one amount (planned_expenses, planned_income) or as a list of items (expense_items, income_items), whose total becomes the planned amount. An item list replaces the category's current items, so send the full list: items left out are removed. An empty list removes the items and keeps their total as one amount, unless planned_expenses or planned_income gives a new one. While a category has items, change its plan through its items. ${CONFIRM}`,
  inputSchema: z.object({
    budget_id: idSchema,
    values: z
      .array(
        z
          .object({
            category_id: idSchema,
            planned_expenses: moneySchema.optional(),
            planned_income: moneySchema.optional(),
            expense_items: budgetItemsSchema.describe(
              'Full list of planned expense items, e.g. [{"label": "Rent", "amount": 900}]'
            ),
            income_items: budgetItemsSchema.describe('Full list of planned income items'),
          })
          .refine((v) => Object.keys(v).some((key) => key !== 'category_id'), {
            message: 'Pass a planned amount or an item list',
          })
          .refine((v) => !(v.planned_expenses !== undefined && v.expense_items?.length), {
            message: 'Pass planned_expenses or expense_items, not both',
          })
          .refine((v) => !(v.planned_income !== undefined && v.income_items?.length), {
            message: 'Pass planned_income or income_items, not both',
          })
      )
      .min(1)
      .max(100)
      .refine((values) => new Set(values.map((v) => v.category_id)).size === values.length, {
        message: 'Each category can appear only once',
      }),
  }),
  annotations: OVERWRITE,
  run: async ({ budget_id: budgetId, values }, ctx) => {
    const budget = await ctx.api.call<Json>('GET /budgets/:id', { params: { id: budgetId } });
    if (!budget.is_open) {
      throw new ToolInputError(
        `The budget for ${yearMonth(Number(budget.year), Number(budget.month))} is closed and can't be changed. The user can reopen it in MyFin.`
      );
    }
    const categories = new Map<number, Json>(
      (budget.categories ?? []).map((cat: Json) => [Number(cat.category_id), cat])
    );
    const unknown = values.filter((v) => !categories.has(v.category_id)).map((v) => v.category_id);
    if (unknown.length) {
      throw new ToolInputError(
        `Category id(s) ${unknown.join(', ')} are not part of this budget. Use get_budget with include_empty to see its categories.`
      );
    }
    ctx.setAuditRecord(`budget ${budgetId}`);
    const savedIds: number[] = [];
    for (const value of values) {
      try {
        await ctx.api.call('PUT /budgets/:id', {
          params: { id: budgetId },
          body: {
            category_id: value.category_id,
            planned_expense: value.planned_expenses,
            planned_income: value.planned_income,
            expense_items: value.expense_items,
            income_items: value.income_items,
          },
        });
      } catch (err) {
        if (!savedIds.length) throw err;
        throw new ToolInputError(
          `Saved categories ${savedIds.join(', ')}, then category ${value.category_id} failed: ${(err as Error).message}. The remaining categories were not changed.`
        );
      }
      savedIds.push(value.category_id);
    }
    // Read back what was saved: with items, the planned amount is their total
    const saved = await ctx.api.call<Json>('GET /budgets/:id', { params: { id: budgetId } });
    const savedCategories = new Map<number, Json>(
      (saved.categories ?? []).map((cat: Json) => [Number(cat.category_id), cat])
    );
    return {
      updated: true,
      currency: ctx.currency,
      budget_id: budgetId,
      month: yearMonth(Number(budget.year), Number(budget.month)),
      categories: savedIds.map((categoryId) => ({
        category_id: categoryId,
        name: categories.get(categoryId).name,
        ...plannedValues(savedCategories.get(categoryId) ?? {}),
        previous: plannedValues(categories.get(categoryId)),
      })),
    };
  },
});

// YEAR PLANNER

export const YEAR_PLANNER_OFF_MESSAGE =
  'The Year planner is turned off for this user, so yearly margins, surplus routes and moves cannot be changed. They can turn it on in MyFin under Profile > Year planner.';

/** Fails with a clear message when the user has the Year planner off. Returns the year overview. */
export const requireYearPlanner = async (ctx: ToolContext, year: number): Promise<Json> => {
  const overview = await ctx.api.call<Json>('GET /budgets/annual/:year', { params: { year } });
  if (!overview || overview.enabled === false) throw new ToolInputError(YEAR_PLANNER_OFF_MESSAGE);
  return overview;
};

const inheritedNote = (year: number, inheritedFrom: number | null) =>
  inheritedFrom === null
    ? undefined
    : `${year} had no plan of its own, so the plan of ${inheritedFrom} was copied into it.`;

const setYearPlanCategory = defineTool({
  name: 'set_year_plan_category',
  access: 'write',
  title: 'Set a yearly margin',
  description: `Year planner: sets one category's yearly margin (extra money for the year on top of its monthly budgets) and whether it keeps unspent money from finished months (keep_surplus). Adds the category to the year's plan if needed; everything else in the plan is kept. See get_year_planner. ${CONFIRM}`,
  inputSchema: z
    .object({
      year: yearSchema,
      category_id: idSchema,
      margin: moneySchema.optional().describe('Yearly margin; required when adding a category'),
      keep_surplus: z.boolean().optional(),
    })
    .refine((args) => args.margin !== undefined || args.keep_surplus !== undefined, {
      message: 'Pass margin, keep_surplus or both',
    }),
  annotations: OVERWRITE,
  run: async ({ year, category_id: categoryId, margin, keep_surplus: keepSurplus }, ctx) => {
    await requireYearPlanner(ctx, year);
    const {
      result: previous,
      inheritedFrom,
      config,
    } = await AnnualPlanService.setCategoryPlan(ctx.userId, year, categoryId, {
      margin,
      keepSurplus,
    }).catch(rethrowServiceError);
    ctx.setAuditRecord(`year plan ${year} category ${categoryId}`);
    const plan = config.plans.find((p) => Number(p.category_id) === categoryId);
    return {
      updated: true,
      currency: ctx.currency,
      year,
      category: {
        category_id: categoryId,
        margin: amount(plan?.margin),
        keep_surplus: plan?.keep_surplus !== false,
      },
      previous: previous && {
        margin: amount(previous.margin),
        keep_surplus: previous.keep_surplus,
      },
      note: inheritedNote(year, inheritedFrom),
    };
  },
});

const setYearPlanRoute = defineTool({
  name: 'set_year_plan_route',
  access: 'write',
  title: 'Set a surplus route',
  description: `Year planner: adds, changes or removes one surplus route, which sends a percentage of what a category leaves unspent each finished month to another category. The destination must be in the year's plan. Percent 0 removes the route. A category can't send more than 100% in total. Every other route is kept. ${CONFIRM}`,
  inputSchema: z
    .object({
      year: yearSchema,
      source_category_id: idSchema,
      destination_category_id: idSchema,
      percent: z.number().int().min(0).max(100).describe('1-100, or 0 to remove the route'),
    })
    .refine((args) => args.source_category_id !== args.destination_category_id, {
      message: 'A category cannot send its surplus to itself',
    }),
  annotations: OVERWRITE,
  run: async (args, ctx) => {
    const { year, source_category_id: source, destination_category_id: destination } = args;
    await requireYearPlanner(ctx, year);
    const { result: previousPercent, inheritedFrom } = await AnnualPlanService.setSurplusRoute(
      ctx.userId,
      year,
      source,
      destination,
      args.percent
    ).catch(rethrowServiceError);
    ctx.setAuditRecord(`year plan ${year} route ${source}>${destination}`);
    return {
      updated: true,
      year,
      route: {
        source_category_id: source,
        destination_category_id: destination,
        percent: args.percent,
        removed: args.percent === 0 || undefined,
      },
      previous_percent: previousPercent,
      note: inheritedNote(year, inheritedFrom),
    };
  },
});

const moveYearPlanMoney = defineTool({
  name: 'move_year_plan_money',
  access: 'write',
  title: 'Move yearly money',
  description: `Year planner: records one move of money from a category's available yearly balance to another category in the plan, or out of the plan (destination_category_id null). The amount can't exceed what the source has available (free_now in get_year_planner). Earlier moves are kept. ${CONFIRM}`,
  inputSchema: z
    .object({
      year: yearSchema,
      source_category_id: idSchema,
      destination_category_id: idSchema
        .nullable()
        .describe('Category that receives the money, or null to take it out of the plan'),
      amount: positiveMoneySchema,
    })
    .refine((args) => args.source_category_id !== args.destination_category_id, {
      message: 'A category cannot move money to itself',
    }),
  annotations: WRITE,
  run: async (args, ctx) => {
    const { year, source_category_id: source, destination_category_id: destination } = args;
    await requireYearPlanner(ctx, year);
    const { move, available } = await AnnualPlanService.addMove(ctx.userId, year, {
      source_category_id: source,
      destination_category_id: destination,
      amount: args.amount,
      moved_timestamp: Math.floor(Date.now() / 1000),
    }).catch(rethrowServiceError);
    ctx.setAuditRecord(`year plan ${year} move ${move ? move.move_id : 'unknown'}`);
    return {
      moved: true,
      currency: ctx.currency,
      year,
      move: {
        move_id: optionalId(move?.move_id),
        source_category_id: source,
        destination_category_id: destination,
        amount: args.amount,
        out_of_plan: destination === null || undefined,
      },
      source_available_before: available,
    };
  },
});

// INVESTMENTS

const updateAssetValue = defineTool({
  name: 'update_asset_value',
  access: 'write',
  title: 'Update an asset value',
  description: `Records the value of one investment asset for a month (the current month when month and year are left out). Find asset ids with get_investments. ${CONFIRM}`,
  inputSchema: z
    .object({
      asset_id: idSchema,
      value: moneySchema.describe("Asset's total value in the user's currency"),
      month: monthSchema.optional(),
      year: yearSchema.optional(),
    })
    .refine((args) => (args.month === undefined) === (args.year === undefined), {
      message: 'month and year must be given together',
    }),
  annotations: WRITE,
  run: async ({ asset_id: assetId, value, month, year }, ctx) => {
    const assets = await ctx.api.call<Json[]>('GET /invest/assets/summary');
    const asset = (assets ?? []).find((a: Json) => Number(a.asset_id) === assetId);
    if (!asset) {
      throw new ToolInputError(
        `Asset ${assetId} was not found. Use get_investments to find asset ids.`
      );
    }
    ctx.setAuditRecord(`asset ${assetId}`);
    await ctx.api.call('PUT /invest/assets/:id/value', {
      params: { id: assetId },
      body: { new_value: value, month, year },
    });
    const now = new Date();
    return {
      updated: true,
      currency: ctx.currency,
      asset: { asset_id: assetId, name: asset.name },
      value,
      month: yearMonth(year ?? now.getFullYear(), month ?? now.getMonth() + 1),
    };
  },
});

export const writeTools: McpToolDefinition[] = [
  createTransaction,
  updateTransaction,
  deleteTransaction,
  createCategory,
  createEntity,
  createTag,
  setBudgetValues,
  setYearPlanCategory,
  setYearPlanRoute,
  moveYearPlanMoney,
  updateAssetValue,
];
