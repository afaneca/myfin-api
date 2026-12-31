import { z } from 'zod';
import type { invest_transactions_type } from '../../generated/prisma/client.js';
import InvestTransactionsService from '../../services/investTransactionsService.js';
import { rethrowServiceError } from '../internalApi.js';
import { UNTRUSTED_TEXT_NOTE, amount, isoDate, optionalId } from './format.js';
import { type McpToolDefinition, type ToolContext, ToolInputError, defineTool } from './types.js';
import { dateSchema, dateToTimestamp, hasAtMostTwoDecimals } from './writeTools.js';

/**
 * Investment transactions: buys, sells, income (dividends, interest) and costs of one asset.
 * Creating, changing or deleting one recalculates the asset's monthly values from its date on.
 */

// biome-ignore lint/suspicious/noExplicitAny: REST payloads are untyped JSON
type Json = any;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const OVERWRITE = { ...WRITE, destructiveHint: true, idempotentHint: true } as const;
const DELETE = { ...WRITE, destructiveHint: true } as const;

const CONFIRM =
  'Resolve ids with get_investments and search_investment_transactions first, and confirm anything ambiguous (asset, type, date, units, amount) with the user before calling.';

/** The codes stored in invest_transactions.type (MYFIN.INVEST.TRX_TYPE). */
const TYPE_CODES = {
  buy: 'B',
  sell: 'S',
  income: 'I',
  cost: 'C',
} as const satisfies Record<string, invest_transactions_type>;
type InvestTrxType = keyof typeof TYPE_CODES;
const TYPE_LABELS: Record<string, InvestTrxType> = Object.fromEntries(
  Object.entries(TYPE_CODES).map(([label, code]) => [code, label as InvestTrxType])
);

const typeSchema = z
  .enum(['buy', 'sell', 'income', 'cost'])
  .describe(
    'buy or sell units; income is money or units received (dividends, interest, staking); cost is money or units paid (custody or management fees)'
  );
const idSchema = z.number().int().positive();

const hasAtMostSixDecimals = (value: number) =>
  Math.abs(value * 1e6 - Math.round(value * 1e6)) < 1e-4;

const moneySchema = z
  .number()
  .nonnegative()
  .max(1_000_000_000)
  .refine(hasAtMostTwoDecimals, { message: 'Use at most two decimal places' });
const unitsSchema = z
  .number()
  .nonnegative()
  .max(1_000_000_000)
  .refine(hasAtMostSixDecimals, { message: 'Use at most six decimal places' });

const FIELDS = {
  total_price: moneySchema.describe(
    "Total amount in the user's currency: paid for a buy, received for a sell, or the money of an income or cost"
  ),
  units: unitsSchema.describe(
    'Units bought or sold, or the units of an income or cost paid in units'
  ),
  fees_amount: moneySchema.describe('Fees and taxes paid in money, on top of total_price'),
  fees_units: unitsSchema.describe(
    'Fees and taxes taken in units of the asset, deducted from the units held'
  ),
  note: z.string().trim().max(100),
};

/** The rules the service applies, checked early so the model gets a clear message. */
const amountsProblem = (type: InvestTrxType, units: number, totalPrice: number) => {
  if (type === 'buy' || type === 'sell') {
    return units > 0 ? null : `A ${type} needs units greater than 0.`;
  }
  if (units > 0 === totalPrice > 0) {
    return `An ${type === 'income' ? 'income' : 'cost'} has either units or total_price greater than 0, not both and not neither.`;
  }
  return null;
};

/** A transaction row from the list routes or the service, as tools return it. */
export const investTransactionView = (row: Json) =>
  row && {
    transaction_id: optionalId(row.transaction_id),
    date: isoDate(row.date_timestamp),
    type: TYPE_LABELS[String(row.trx_type)] ?? String(row.trx_type),
    asset: {
      asset_id: optionalId(row.asset_id),
      name: row.name ?? null,
      ticker: row.ticker || undefined,
      type: row.asset_type ?? undefined,
      broker: row.broker || undefined,
    },
    total_price: amount(row.total_price),
    units: Number(row.units ?? 0),
    fees_amount: amount(row.fees_taxes_amount),
    fees_units: Number(row.fees_taxes_units ?? 0),
    note: row.note || undefined,
  };

const findTransaction = (ctx: ToolContext, transactionId: number) =>
  InvestTransactionsService.getTransactionDetailsForUser(ctx.userId, BigInt(transactionId));

const requireTransaction = async (ctx: ToolContext, transactionId: number) => {
  const trx = await findTransaction(ctx, transactionId);
  if (!trx) {
    throw new ToolInputError(
      `Investment transaction ${transactionId} was not found. Use search_investment_transactions to find its id.`
    );
  }
  return trx;
};

const requireAsset = async (ctx: ToolContext, assetId: number) => {
  const assets = await ctx.api.call<Json[]>('GET /invest/assets/summary');
  const asset = (assets ?? []).find((a: Json) => Number(a.asset_id) === assetId);
  if (!asset) {
    throw new ToolInputError(
      `Asset ${assetId} was not found. Use get_investments to find asset ids.`
    );
  }
  return asset;
};

const searchInvestmentTransactions = defineTool({
  name: 'search_investment_transactions',
  access: 'read',
  title: 'Search investment transactions',
  description:
    'Lists investment transactions (buys, sells, income and costs), newest first. Optionally limit to one asset (asset ids from get_investments). The query matches the note, asset name, ticker, broker and amounts. Paginated.',
  inputSchema: z.object({
    asset_id: idSchema.optional(),
    query: z.string().max(200).optional().describe('Text to search for'),
    page: z.number().int().min(0).default(0).describe('Page number, starting at 0'),
    page_size: z.number().int().min(1).max(100).default(50),
  }),
  annotations: READ_ONLY,
  run: async ({ asset_id: assetId, query, page, page_size }, ctx) => {
    const data = await ctx.api.call<Json>('GET /invest/trx/filteredByPage/:page', {
      params: { page },
      query: { query, page_size, asset_id: assetId },
    });
    const filtered = Number(data.filtered_count ?? 0);
    return {
      currency: ctx.currency,
      page,
      page_size,
      matching_count: filtered,
      has_more: (page + 1) * page_size < filtered,
      transactions: (data.results ?? []).map(investTransactionView),
      notes: UNTRUSTED_TEXT_NOTE,
    };
  },
});

const createInvestmentTransaction = defineTool({
  name: 'create_investment_transaction',
  access: 'write',
  title: 'Add an investment transaction',
  description: `Adds one buy, sell, income or cost to an investment asset. A buy or sell needs units and usually total_price. An income or cost has either units or total_price, not both. The asset's values are recalculated from the transaction's date. This doesn't add a transaction to any account: record the money moving with create_transaction if the user wants that. ${CONFIRM}`,
  inputSchema: z
    .object({
      asset_id: idSchema,
      type: typeSchema,
      date: dateSchema,
      total_price: FIELDS.total_price.default(0),
      units: FIELDS.units.default(0),
      fees_amount: FIELDS.fees_amount.default(0),
      fees_units: FIELDS.fees_units.default(0),
      note: FIELDS.note.default(''),
    })
    .superRefine((args, issue) => {
      const problem = amountsProblem(args.type, args.units, args.total_price);
      if (problem) issue.addIssue({ code: 'custom', message: problem });
    }),
  annotations: WRITE,
  run: async (args, ctx) => {
    const asset = await requireAsset(ctx, args.asset_id);
    const { locals } = await ctx.api.callWithLocals('POST /invest/trx/', {
      body: {
        asset_id: args.asset_id,
        type: TYPE_CODES[args.type],
        date_timestamp: dateToTimestamp(args.date),
        total_price: args.total_price,
        units: args.units,
        fees_amount: args.fees_amount,
        fees_units: args.fees_units,
        note: args.note,
      },
    });
    const id = optionalId(locals.createdId);
    ctx.setAuditRecord(id === null ? `asset ${args.asset_id}` : `investment transaction ${id}`);
    const created = id === null ? null : await findTransaction(ctx, id);
    return {
      created: true,
      currency: ctx.currency,
      transaction: created
        ? investTransactionView(created)
        : { asset_id: args.asset_id, name: asset.name },
    };
  },
});

const updateInvestmentTransaction = defineTool({
  name: 'update_investment_transaction',
  access: 'write',
  title: 'Change an investment transaction',
  description: `Changes fields of one investment transaction; fields left out keep their value. An income or cost keeps either units or total_price, so set the other to 0 when switching. The values of the asset (and of the previous asset, when asset_id changes) are recalculated. ${CONFIRM}`,
  inputSchema: z.object({
    transaction_id: idSchema,
    asset_id: idSchema.optional().describe('Move the transaction to another asset'),
    type: typeSchema.optional(),
    date: dateSchema.optional(),
    total_price: FIELDS.total_price.optional(),
    units: FIELDS.units.optional(),
    fees_amount: FIELDS.fees_amount.optional(),
    fees_units: FIELDS.fees_units.optional(),
    note: FIELDS.note.optional(),
  }),
  annotations: OVERWRITE,
  run: async (args, ctx) => {
    const { transaction_id: transactionId, ...changes } = args;
    if (Object.values(changes).every((value) => value === undefined)) {
      throw new ToolInputError(
        'Nothing to change: pass at least one field besides transaction_id.'
      );
    }
    const current = investTransactionView(await requireTransaction(ctx, transactionId));
    if (args.asset_id !== undefined) await requireAsset(ctx, args.asset_id);
    const problem = amountsProblem(
      args.type ?? (current.type as InvestTrxType),
      args.units ?? current.units,
      args.total_price ?? current.total_price
    );
    if (problem) throw new ToolInputError(problem);
    const { before, after } = await InvestTransactionsService.patchTransaction(
      ctx.userId,
      BigInt(transactionId),
      {
        asset_id: args.asset_id === undefined ? undefined : BigInt(args.asset_id),
        type: args.type === undefined ? undefined : TYPE_CODES[args.type],
        date_timestamp: args.date === undefined ? undefined : BigInt(dateToTimestamp(args.date)),
        total_price: args.total_price,
        units: args.units,
        fees_amount: args.fees_amount,
        fees_units: args.fees_units,
        note: args.note,
      }
    ).catch(rethrowServiceError);
    ctx.setAuditRecord(`investment transaction ${transactionId}`);
    return {
      updated: true,
      currency: ctx.currency,
      before: investTransactionView(before),
      after: investTransactionView(after),
    };
  },
});

const deleteInvestmentTransaction = defineTool({
  name: 'delete_investment_transaction',
  access: 'write',
  title: 'Delete an investment transaction',
  description: `Deletes one investment transaction by id and returns what was deleted. This cannot be undone, so confirm with the user first, naming its asset, date, type, units and amount. The asset's values are recalculated. ${CONFIRM}`,
  inputSchema: z.object({ transaction_id: idSchema }),
  annotations: DELETE,
  run: async ({ transaction_id: transactionId }, ctx) => {
    const current = await requireTransaction(ctx, transactionId);
    ctx.setAuditRecord(`investment transaction ${transactionId}`);
    await ctx.api.call('DELETE /invest/trx/:id', { params: { id: transactionId } });
    return { deleted: true, currency: ctx.currency, transaction: investTransactionView(current) };
  },
});

export const investTransactionTools: McpToolDefinition[] = [
  searchInvestmentTransactions,
  createInvestmentTransaction,
  updateInvestmentTransaction,
  deleteInvestmentTransaction,
];
