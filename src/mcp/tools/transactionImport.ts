import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import { Prisma } from '../../generated/prisma/client.js';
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

/** What a row may repeat: a transaction already in MyFin, or an earlier row of the same import. */
export type Duplicate =
  | { kind: 'existing'; trx: ExistingTransaction }
  | { kind: 'row'; row: PlannedRow };

/**
 * The two move money out of the same account, or into the same account. A transfer row is
 * compared on both sides, so it is found whether the existing transaction was recorded as a
 * transfer, as the expense in its source account or as the income in its destination.
 */
const sameSide = (
  row: Pick<PlannedRow, 'accountFromId' | 'accountToId'>,
  trx: Pick<ExistingTransaction, 'accountFromId' | 'accountToId'>
) =>
  (row.accountFromId !== null && trx.accountFromId === row.accountFromId) ||
  (row.accountToId !== null && trx.accountToId === row.accountToId);

const sameText = (a: string, b: string) =>
  a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The duplicate check both tools use. A row repeats:
 * - an existing transaction with the same amount, moving money out of or into the same account as
 *   the row (after the rules picked its accounts), within a day and a half of the row's date
 *   (imports elsewhere store dates at local midnight, so the stored UTC day can differ). Each
 *   existing transaction matches at most one row, the closest in time first;
 * - otherwise, an earlier row of the same import with the same date, amount, accounts and
 *   description, as when two screenshots overlap.
 */
export const findDuplicates = (
  rows: PlannedRow[],
  existing: ExistingTransaction[]
): Map<number, Duplicate> => {
  const matches = new Map<number, Duplicate>();
  const used = new Set<number>();
  rows.forEach((row, index) => {
    const candidates = existing
      .filter(
        (trx) =>
          !used.has(trx.transactionId) &&
          Math.round(trx.amount * 100) === Math.round(row.amount * 100) &&
          sameSide(row, trx) &&
          Math.abs(trx.dateTimestamp - row.dateTimestamp) <= DUPLICATE_WINDOW_SECONDS
      )
      .sort(
        (a, b) =>
          Math.abs(a.dateTimestamp - row.dateTimestamp) -
          Math.abs(b.dateTimestamp - row.dateTimestamp)
      );
    if (candidates.length) {
      matches.set(row.row, { kind: 'existing', trx: candidates[0] });
      used.add(candidates[0].transactionId);
      return;
    }
    const earlier = rows
      .slice(0, index)
      .find(
        (other) =>
          other.dateTimestamp === row.dateTimestamp &&
          Math.round(other.amount * 100) === Math.round(row.amount * 100) &&
          other.accountFromId === row.accountFromId &&
          other.accountToId === row.accountToId &&
          sameText(other.description, row.description)
      );
    if (earlier) matches.set(row.row, { kind: 'row', row: earlier });
  });
  return matches;
};

/** Every account the rows take money from or put money into, the imported one included. */
export const rowAccounts = (accountId: number, rows: PlannedRow[]) =>
  [
    ...new Set(
      [accountId, ...rows.flatMap((row) => [row.accountFromId, row.accountToId])].filter(
        (id): id is number => id !== null
      )
    ),
  ].sort((a, b) => a - b);

/** The transactions of those accounts around the rows' dates. Only called after step1's checks. */
const loadExisting = async (
  userId: bigint,
  accountIds: number[],
  rows: PlannedRow[],
  dbClient: Prisma.TransactionClient
): Promise<ExistingTransaction[]> => {
  const timestamps = rows.map((row) => row.dateTimestamp);
  const accounts = accountIds.map(BigInt);
  const found = await dbClient.transactions.findMany({
    where: {
      date_timestamp: {
        gte: Math.min(...timestamps) - DUPLICATE_WINDOW_SECONDS,
        lte: Math.max(...timestamps) + DUPLICATE_WINDOW_SECONDS,
      },
      OR: [
        {
          accounts_account_from_id: { in: accounts },
          accounts_transactions_accounts_account_from_idToaccounts: { users_user_id: userId },
        },
        {
          accounts_account_to_id: { in: accounts },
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

/** Loads what the rows could repeat and finds the duplicates, for the preview and the import. */
const detectDuplicates = async (
  userId: bigint,
  accountId: number,
  rows: PlannedRow[],
  dbClient: Prisma.TransactionClient = prisma
) => findDuplicates(rows, await loadExisting(userId, rowAccounts(accountId, rows), rows, dbClient));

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
  const view = (row: PlannedRow, duplicates: Map<number, Duplicate>) => {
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
      possible_duplicate:
        duplicate?.kind === 'existing'
          ? {
              transaction_id: duplicate.trx.transactionId,
              date: isoDate(duplicate.trx.dateTimestamp),
              amount: duplicate.trx.amount,
              description: duplicate.trx.description,
            }
          : duplicate?.kind === 'row'
            ? {
                same_as_row: duplicate.row.row,
                date: duplicate.row.date,
                amount: duplicate.row.amount,
                description: duplicate.row.description,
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
  description: `Shows what importing several transactions into one account would do, without changing anything. ${WORKFLOW} Category, entity and transfer account are suggested by the user's rules, like the import in the web app; rows can override them. Rows that look like a transaction already in MyFin (transaction_id), or that repeat an earlier row of the same call (same_as_row, as when two screenshots overlap), are flagged as possible_duplicate and won't be imported unless include_duplicate is set; ask the user about them. Show the user the result as a numbered table (date, description, amount, type, category, entity, duplicate) before calling import_transactions. At most ${MAX_IMPORT_ROWS} rows per call.`,
  inputSchema: importInputSchema,
  annotations: READ_ONLY,
  run: async (args, ctx) => {
    const { planned, view } = await buildPlan(args, ctx);
    const duplicates = await detectDuplicates(ctx.userId, args.account_id, planned);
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

    // The duplicate check and the inserts run in one database transaction holding the row locks of
    // every account the rows touch, so two imports of the same rows at once can't both add them
    // (locked in id order, so imports into different accounts can't deadlock). This calls the
    // service behind /trxs/import/step2 directly to share that transaction; like the route, it
    // refuses accounts, categories and entities of other users.
    const { toImport, skipped, createdIds } = await prisma
      .$transaction(async (tx) => {
        const locked = rowAccounts(args.account_id, planned).map(BigInt);
        await tx.$queryRaw`SELECT account_id FROM accounts WHERE account_id IN (${Prisma.join(locked)}) AND users_user_id = ${ctx.userId} ORDER BY account_id FOR UPDATE`;
        const duplicates = await detectDuplicates(ctx.userId, args.account_id, planned, tx);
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
