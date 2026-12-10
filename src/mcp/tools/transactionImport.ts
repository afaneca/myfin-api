import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import TransactionService, {
  BULK_IMPORT_TRANSACTION_CONFIG,
} from '../../services/transactionService.js';
import { InternalApiError } from '../internalApi.js';
import { centsToAmount, isoDate, named, optionalId, trxTypeCode } from './format.js';
import { type McpToolDefinition, type ToolContext, ToolInputError, defineTool } from './types.js';
import { dateSchema, dateToTimestamp, positiveMoneySchema } from './writeTools.js';

/**
 * Bulk import of transactions the model read from a screenshot or pasted text. Both tools go
 * through the same two steps as the web app's import: /trxs/import/step1 applies the user's rules,
 * /trxs/import/step2 creates the rows in one database transaction.
 */

// biome-ignore lint/suspicious/noExplicitAny: REST payloads are untyped JSON
type Json = any;

export const MAX_IMPORT_ROWS = 100;

/** Existing transactions this close to a row's date (12:00 UTC) can be its duplicate. */
export const DUPLICATE_WINDOW_SECONDS = 36 * 60 * 60;

const idSchema = z.number().int().positive();
const nullableId = idSchema.nullable();

const rowSchema = z.object({
  date: dateSchema,
  description: z.string().trim().min(1).max(500),
  amount: positiveMoneySchema.describe('Positive amount, e.g. 12.5; type decides the direction'),
  type: z
    .enum(['expense', 'income'])
    .describe('expense: money left the account; income: money arrived in it'),
  category_id: nullableId
    .optional()
    .describe("Leave out to use the user's rules, null for no category"),
  entity_id: nullableId.optional().describe("Leave out to use the user's rules, null for none"),
  transfer_account_id: nullableId
    .optional()
    .describe(
      "Makes the row a transfer to (expense) or from (income) this other account. Leave out to use the user's rules, null to keep it a plain expense or income"
    ),
  tag_ids: z.array(idSchema).max(20).default([]),
  is_essential: z
    .boolean()
    .optional()
    .describe("Only for expenses; leave out to use the user's rules"),
  include_duplicate: z
    .boolean()
    .default(false)
    .describe('Import this row even if it looks like a transaction that already exists'),
});

export type ImportRow = z.infer<typeof rowSchema>;

export const importInputSchema = z.object({
  account_id: idSchema.describe('The account the rows come from (see list_accounts)'),
  rows: z.array(rowSchema).min(1).max(MAX_IMPORT_ROWS),
});

type ImportInput = z.infer<typeof importInputSchema>;

/** The rules engine's suggestion for one row, as /trxs/import/step1 returns it. */
type RuleSuggestion = {
  matching_rule?: number | null;
  selectedCategoryID?: number | null;
  selectedEntityID?: number | null;
  selectedAccountFromID?: number | null;
  selectedAccountToID?: number | null;
  isEssential?: boolean | null;
};

export type PlannedRow = {
  row: number;
  dateTimestamp: number;
  date: string;
  description: string;
  amount: number;
  type: 'expense' | 'income' | 'transfer';
  accountFromId: number | null;
  accountToId: number | null;
  categoryId: number | null;
  entityId: number | null;
  tagNames: string[];
  isEssential: boolean;
  matchingRuleId: number | null;
  includeDuplicate: boolean;
};

const toBigInt = (id: number | null) => (id === null ? undefined : BigInt(id));

const pick = <T>(override: T | undefined, suggestion: T) =>
  override === undefined ? suggestion : override;

const typeFor = (accountFromId: number | null, accountToId: number | null) => {
  if (accountFromId && accountToId) return 'transfer';
  return accountFromId ? 'expense' : 'income';
};

/**
 * Combines a row with the rules engine's suggestion, the same way the web import fills its table,
 * then applies the row's overrides.
 */
export const planRow = (
  index: number,
  accountId: number,
  row: ImportRow,
  suggestion: RuleSuggestion,
  tagNames: string[]
): PlannedRow => {
  let accountFromId = optionalId(suggestion.selectedAccountFromID);
  let accountToId = optionalId(suggestion.selectedAccountToID);
  if (row.transfer_account_id !== undefined) {
    if (row.type === 'expense') {
      accountFromId = accountId;
      accountToId = row.transfer_account_id;
    } else {
      accountFromId = row.transfer_account_id;
      accountToId = accountId;
    }
  }
  if (!accountFromId && !accountToId) {
    if (row.type === 'expense') accountFromId = accountId;
    else accountToId = accountId;
  }
  if (accountFromId !== null && accountFromId === accountToId) {
    throw new ToolInputError(
      `Row ${index + 1}: a transfer needs two different accounts; transfer_account_id can't be the imported account.`
    );
  }
  const type = typeFor(accountFromId, accountToId);
  const dateTimestamp = dateToTimestamp(row.date);
  return {
    row: index + 1,
    dateTimestamp,
    date: row.date,
    description: row.description,
    amount: row.amount,
    type,
    accountFromId,
    accountToId,
    categoryId: pick(row.category_id, optionalId(suggestion.selectedCategoryID)),
    entityId: pick(row.entity_id, optionalId(suggestion.selectedEntityID)),
    tagNames,
    isEssential: type === 'expense' && pick(row.is_essential, suggestion.isEssential === true),
    matchingRuleId: optionalId(suggestion.matching_rule),
    includeDuplicate: row.include_duplicate,
  };
};

export type ExistingTransaction = {
  transactionId: number;
  dateTimestamp: number;
  amount: number;
  description: string;
  accountFromId: number | null;
  accountToId: number | null;
};

/** Money leaves the imported account (out) or arrives in it (in). */
const direction = (
  accountId: number,
  trx: { accountFromId: number | null; accountToId: number | null }
) => (trx.accountFromId === accountId ? 'out' : trx.accountToId === accountId ? 'in' : null);

/**
 * Pairs rows with existing transactions in the same account that have the same amount and
 * direction and are within a day and a half of the row's date (imports elsewhere store dates at
 * local midnight, so the stored UTC day can differ). Each existing transaction matches at most one
 * row, the closest in time first.
 */
export const findDuplicates = (
  accountId: number,
  rows: PlannedRow[],
  existing: ExistingTransaction[]
): Map<number, ExistingTransaction> => {
  const matches = new Map<number, ExistingTransaction>();
  const used = new Set<number>();
  for (const row of rows) {
    const rowDirection = direction(accountId, row);
    const candidates = existing
      .filter(
        (trx) =>
          !used.has(trx.transactionId) &&
          Math.round(trx.amount * 100) === Math.round(row.amount * 100) &&
          direction(accountId, trx) === rowDirection &&
          Math.abs(trx.dateTimestamp - row.dateTimestamp) <= DUPLICATE_WINDOW_SECONDS
      )
      .sort(
        (a, b) =>
          Math.abs(a.dateTimestamp - row.dateTimestamp) -
          Math.abs(b.dateTimestamp - row.dateTimestamp)
      );
    if (candidates.length) {
      matches.set(row.row, candidates[0]);
      used.add(candidates[0].transactionId);
    }
  }
  return matches;
};

/** The account's transactions around the rows' dates. Only called after step1 checked ownership. */
const loadExisting = async (
  userId: bigint,
  accountId: number,
  rows: PlannedRow[],
  dbClient: Prisma.TransactionClient = prisma
): Promise<ExistingTransaction[]> => {
  const timestamps = rows.map((row) => row.dateTimestamp);
  const account = BigInt(accountId);
  const found = await dbClient.transactions.findMany({
    where: {
      date_timestamp: {
        gte: Math.min(...timestamps) - DUPLICATE_WINDOW_SECONDS,
        lte: Math.max(...timestamps) + DUPLICATE_WINDOW_SECONDS,
      },
      OR: [
        {
          accounts_account_from_id: account,
          accounts_transactions_accounts_account_from_idToaccounts: { users_user_id: userId },
        },
        {
          accounts_account_to_id: account,
          accounts_transactions_accounts_account_to_idToaccounts: { users_user_id: userId },
        },
      ],
    },
    select: {
      transaction_id: true,
      date_timestamp: true,
      amount: true,
      description: true,
      accounts_account_from_id: true,
      accounts_account_to_id: true,
    },
  });
  return found.map((trx) => ({
    transactionId: Number(trx.transaction_id),
    dateTimestamp: Number(trx.date_timestamp),
    amount: centsToAmount(trx.amount),
    description: trx.description ?? '',
    accountFromId: optionalId(trx.accounts_account_from_id),
    accountToId: optionalId(trx.accounts_account_to_id),
  }));
};

const nameMap = (items: Json[] | undefined, idKey: string) =>
  new Map<number, string>((items ?? []).map((item: Json) => [Number(item[idKey]), item.name]));

const requireKnown = (
  ids: Array<number | null | undefined>,
  known: Map<number, string>,
  what: string,
  hint: string
) => {
  const unknown = [...new Set(ids.filter((id): id is number => !!id && !known.has(id)))];
  if (unknown.length)
    throw new ToolInputError(`Unknown ${what} id(s): ${unknown.join(', ')}. ${hint}`);
};

/** Runs the rules over the rows and works out what importing them would do. Changes nothing. */
const buildPlan = async (args: ImportInput, ctx: ToolContext) => {
  // Step 1 refuses accounts that aren't the user's
  const step1 = await ctx.api.call<Json>('POST /trxs/import/step1', {
    body: {
      account_id: args.account_id,
      trx_list: JSON.stringify(
        args.rows.map((row) => ({
          date: dateToTimestamp(row.date),
          description: row.description,
          amount: row.amount,
          type: trxTypeCode(row.type),
        }))
      ),
    },
  });
  const categories = nameMap(step1.categories, 'category_id');
  const entities = nameMap(step1.entities, 'entity_id');
  const accounts = nameMap(step1.accounts, 'account_id');
  requireKnown(
    args.rows.map((row) => row.category_id),
    categories,
    'category',
    'Use list_categories_entities_tags to find category ids.'
  );
  requireKnown(
    args.rows.map((row) => row.entity_id),
    entities,
    'entity',
    'Use list_categories_entities_tags to find entity ids.'
  );
  requireKnown(
    args.rows.map((row) => row.transfer_account_id),
    accounts,
    'account',
    'Use list_accounts to find account ids.'
  );

  const tagIds = args.rows.flatMap((row) => row.tag_ids);
  const tags = tagIds.length
    ? nameMap((await ctx.api.call<Json>('GET /user/categoriesEntitiesTags')).tags, 'tag_id')
    : new Map<number, string>();
  requireKnown(
    tagIds,
    tags,
    'tag',
    'Use list_categories_entities_tags to find tag ids, or create_tag to add one.'
  );

  const fillData: RuleSuggestion[] = step1.fillData ?? [];
  const planned = args.rows.map((row, index) =>
    planRow(
      index,
      args.account_id,
      row,
      fillData[index] ?? {},
      [...new Set(row.tag_ids)].map((id) => tags.get(id) as string)
    )
  );
  const view = (row: PlannedRow, duplicates: Map<number, ExistingTransaction>) => {
    const duplicate = duplicates.get(row.row);
    return {
      row: row.row,
      date: row.date,
      description: row.description,
      amount: row.amount,
      type: row.type,
      account_from: named(row.accountFromId, accounts.get(row.accountFromId ?? 0)),
      account_to: named(row.accountToId, accounts.get(row.accountToId ?? 0)),
      category: named(row.categoryId, categories.get(row.categoryId ?? 0)),
      entity: named(row.entityId, entities.get(row.entityId ?? 0)),
      tags: row.tagNames,
      is_essential: row.isEssential,
      matched_rule_id: row.matchingRuleId,
      possible_duplicate: duplicate
        ? {
            transaction_id: duplicate.transactionId,
            date: isoDate(duplicate.dateTimestamp),
            amount: duplicate.amount,
            description: duplicate.description,
          }
        : null,
      will_import: !duplicate || row.includeDuplicate,
    };
  };

  return { planned, view, accounts };
};

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WORKFLOW =
  "Use when the user shares a screenshot of a banking app, a statement or pasted text with several transactions: read every row yourself and pass them as structured rows. Dates must be absolute YYYY-MM-DD (turn 'today', 'yesterday' or a missing year into real dates, and ask if unsure). Amounts are always positive; type says whether money left the account (expense) or arrived (income). If it isn't clear which account the rows belong to, ask the user and use list_accounts.";

const previewTransactionImport = defineTool({
  name: 'preview_transaction_import',
  access: 'read',
  title: 'Preview a transaction import',
  description: `Shows what importing several transactions into one account would do, without changing anything. ${WORKFLOW} Category, entity and transfer account are suggested by the user's rules, like the import in the web app; rows can override them. Rows that look like a transaction already in the account are flagged as possible_duplicate and won't be imported unless include_duplicate is set. Show the user the result as a numbered table (date, description, amount, type, category, entity, duplicate) before calling import_transactions. At most ${MAX_IMPORT_ROWS} rows per call.`,
  inputSchema: importInputSchema,
  annotations: READ_ONLY,
  run: async (args, ctx) => {
    const { planned, view } = await buildPlan(args, ctx);
    const duplicates = findDuplicates(
      args.account_id,
      planned,
      await loadExisting(ctx.userId, args.account_id, planned)
    );
    const rows = planned.map((row) => view(row, duplicates));
    return {
      currency: ctx.currency,
      account_id: args.account_id,
      to_import: rows.filter((row) => row.will_import).length,
      possible_duplicates: rows.filter((row) => row.possible_duplicate).length,
      rows,
    };
  },
});

const importTransactions = defineTool({
  name: 'import_transactions',
  access: 'write',
  title: 'Import several transactions',
  description: `Adds several transactions to one account in a single step: either all of them are created or none. ${WORKFLOW} Always call preview_transaction_import first with the same rows, show the user the preview table and wait for their explicit confirmation before calling this. Rows flagged as possible duplicates are skipped unless the row sets include_duplicate: true. Returns the id of every created transaction, so a mistake can be undone with delete_transaction. At most ${MAX_IMPORT_ROWS} rows per call.`,
  inputSchema: importInputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  run: async (args, ctx) => {
    ctx.setAuditRecord(`account ${args.account_id} rows ${args.rows.length}`);
    const { planned, view, accounts } = await buildPlan(args, ctx);

    // The duplicate check and the inserts run in one database transaction holding the account's
    // row lock, so two imports of the same rows at once can't both add them. This calls the
    // service behind /trxs/import/step2 directly to share that transaction; like the route, it
    // refuses accounts, categories and entities of other users.
    const { toImport, skipped, createdIds } = await prisma
      .$transaction(async (tx) => {
        await tx.$queryRaw`SELECT account_id FROM accounts WHERE account_id = ${BigInt(args.account_id)} AND users_user_id = ${ctx.userId} FOR UPDATE`;
        const duplicates = findDuplicates(
          args.account_id,
          planned,
          await loadExisting(ctx.userId, args.account_id, planned, tx)
        );
        const rows = planned.map((row) => ({ row, view: view(row, duplicates) }));
        const toImport = rows.filter((entry) => entry.view.will_import);
        const ids = toImport.length
          ? await TransactionService.createTransactionsInBulk(
              ctx.userId,
              toImport.map(({ row }) => ({
                amount: row.amount,
                type: trxTypeCode(row.type),
                date_timestamp: row.dateTimestamp,
                description: row.description,
                account_from_id: toBigInt(row.accountFromId),
                account_to_id: toBigInt(row.accountToId),
                category_id: toBigInt(row.categoryId),
                entity_id: toBigInt(row.entityId),
                is_essential: row.isEssential,
                tags: row.tagNames,
              })),
              tx as never
            )
          : [];
        return {
          toImport,
          skipped: rows.filter((entry) => !entry.view.will_import),
          createdIds: ids.map(Number),
        };
      }, BULK_IMPORT_TRANSACTION_CONFIG)
      .catch((err) => {
        if (typeof err?.code === 'number' && !(err instanceof ToolInputError)) {
          throw new InternalApiError(err.code, err.message, err.rationale);
        }
        throw err;
      });
    ctx.setAuditRecord(
      `account ${args.account_id} created ${createdIds.length} skipped ${skipped.length}`
    );

    const touched = new Set<number>([args.account_id]);
    for (const { row } of toImport) {
      if (row.accountFromId) touched.add(row.accountFromId);
      if (row.accountToId) touched.add(row.accountToId);
    }
    const balances = await prisma.accounts.findMany({
      where: { account_id: { in: [...touched].map(BigInt) }, users_user_id: ctx.userId },
      select: { account_id: true, name: true, current_balance: true },
    });

    return {
      imported: createdIds.length,
      currency: ctx.currency,
      created: toImport.map((entry, index) => ({
        transaction_id: createdIds[index] ?? null,
        ...entry.view,
      })),
      skipped_duplicates: skipped.map((entry) => entry.view),
      balances: balances.map((account) => ({
        account_id: Number(account.account_id),
        name: accounts.get(Number(account.account_id)) ?? account.name,
        balance: centsToAmount(account.current_balance),
      })),
    };
  },
});

export const transactionImportTools: McpToolDefinition[] = [
  previewTransactionImport,
  importTransactions,
];
