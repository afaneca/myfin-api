import { z } from 'zod';
import TransactionImportService, {
  type AccountBalance,
  type Duplicate,
  type ImportRow,
} from '../../services/transactionImportService.js';
import { rethrowServiceError } from '../internalApi.js';
import { isoDate, named, optionalId, trxTypeCode } from './format.js';
import { type McpToolDefinition, type ToolContext, ToolInputError, defineTool } from './types.js';
import {
  dateSchema,
  dateToTimestamp,
  hasAtMostTwoDecimals,
  positiveMoneySchema,
} from './writeTools.js';

/**
 * Bulk import of transactions the model read from a screenshot or pasted text. Like the web app's
 * import, /trxs/import/step1 applies the user's rules; TransactionImportService then checks for
 * duplicates and adds the rows in one database transaction.
 */

// biome-ignore lint/suspicious/noExplicitAny: REST payloads are untyped JSON
type Json = any;

export const MAX_IMPORT_ROWS = 100;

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
  not_duplicate_of: z
    .array(idSchema)
    .max(20)
    .default([])
    .describe(
      'Ids of flagged transactions (possible_duplicate.transaction_id) the user confirmed are different from this row, so it is imported anyway'
    ),
  keep_repeated_row: z
    .boolean()
    .default(false)
    .describe(
      'Import this row even though it repeats an earlier row of the call (possible_duplicate.same_as_row), when the user confirms both are real'
    ),
});

export type RowInput = z.infer<typeof rowSchema>;

export const importInputSchema = z.object({
  account_id: idSchema.describe('The account the rows come from (see list_accounts)'),
  rows: z.array(rowSchema).min(1).max(MAX_IMPORT_ROWS),
  bank_balance: z
    .number()
    .min(-1_000_000_000)
    .max(1_000_000_000)
    .refine(hasAtMostTwoDecimals, { message: 'Use at most two decimal places' })
    .optional()
    .describe(
      "The account's current balance as the banking app shows it (negative if overdrawn), if the screenshot or the user gives it"
    ),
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

export type PlannedRow = ImportRow & {
  date: string;
  type: 'expense' | 'income' | 'transfer';
  matchingRuleId: number | null;
};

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
  row: RowInput,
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
    notDuplicateOf: row.not_duplicate_of,
    keepRepeatedRow: row.keep_repeated_row,
  };
};

const toCents = (value: number) => Math.round(value * 100);

/** Each touched account's balance before the import, the change and the balance after it. */
export const projectBalances = (before: AccountBalance[], after: AccountBalance[]) =>
  before.map((account) => {
    const afterCents =
      after.find((other) => other.accountId === account.accountId)?.balanceCents ??
      account.balanceCents;
    return {
      account_id: account.accountId,
      name: account.name,
      current_balance: account.balanceCents / 100,
      change: (afterCents - account.balanceCents) / 100,
      projected_balance: afterCents / 100,
    };
  });

/** Compares the account's balance in MyFin after the import with the one the bank shows. */
export const compareWithBank = (account: AccountBalance, bankBalance: number) => {
  const bankCents = toCents(bankBalance);
  const discrepancyCents = bankCents - account.balanceCents;
  const myfin = account.balanceCents / 100;
  return {
    account_id: account.accountId,
    bank_balance: bankCents / 100,
    myfin_balance: myfin,
    discrepancy: discrepancyCents / 100,
    status: discrepancyCents === 0 ? 'matches' : 'differs',
    summary:
      discrepancyCents === 0
        ? `${account.name}: MyFin's balance after the import matches the bank (${myfin}).`
        : `${account.name}: the bank shows ${Math.abs(discrepancyCents) / 100} ${discrepancyCents > 0 ? 'more' : 'less'} than MyFin after the import (${bankCents / 100} vs ${myfin}).`,
  };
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
  const view = (row: PlannedRow, duplicates: Map<number, Duplicate>) => {
    const duplicate = duplicates.get(row.row);
    const earlier = duplicate?.kind === 'earlier_row' ? planned[duplicate.row - 1] : undefined;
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
          : earlier
            ? {
                same_as_row: earlier.row,
                date: earlier.date,
                amount: earlier.amount,
                description: earlier.description,
              }
            : null,
      will_import: !duplicate,
    };
  };

  return { planned, view };
};

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WORKFLOW =
  "Use when the user shares a screenshot of a banking app, a statement or pasted text with several transactions: read every row yourself and pass them as structured rows. Dates must be absolute YYYY-MM-DD (turn 'today', 'yesterday' or a missing year into real dates, and ask if unsure). Amounts are always positive; type says whether money left the account (expense) or arrived (income). If it isn't clear which account the rows belong to, ask the user and use list_accounts.";

const BALANCE_CHECK =
  "If the screenshot or text shows the account's current balance, or the user mentions it, pass it as bank_balance; if none is visible you may ask, but it is optional. bank_check then compares it with MyFin's balance after the import. When it differs, tell the user the difference and the likely causes (transactions not in the screenshot, pending ones, rows flagged as duplicates that may be new, transactions dated in the future, or a balance shown for an earlier day) and let them decide; never add or change transactions on your own to make the balances match.";

/**
 * Imports the planned rows, or with dryRun imports and rolls back, so the preview's duplicates and
 * balances are the ones the import will produce.
 */
const runImport = async (args: ImportInput, ctx: ToolContext, dryRun: boolean) => {
  const { planned, view } = await buildPlan(args, ctx);
  const outcome = await TransactionImportService.importTransactions(
    ctx.userId,
    args.account_id,
    planned,
    { dryRun }
  ).catch(rethrowServiceError);
  const main = outcome.after.find((account) => account.accountId === args.account_id);
  const views = planned.map((row) => view(row, outcome.duplicates));
  return {
    ...outcome,
    rows: views,
    created: outcome.toImport.map((row) => views[row.row - 1]),
    skipped: views.filter((row) => !row.will_import),
    bankCheck:
      args.bank_balance === undefined || !main ? null : compareWithBank(main, args.bank_balance),
  };
};

const previewTransactionImport = defineTool({
  name: 'preview_transaction_import',
  // It rehearses the real import (and rolls it back), so it needs the same access as the import
  access: 'write',
  title: 'Preview a transaction import',
  description: `Shows what importing several transactions into one account would do, without changing anything. Needs full access, like import_transactions, because it rehearses the import and then undoes it. ${WORKFLOW} Category, entity and transfer account are suggested by the user's rules, like the import in the web app; rows can override them. Rows that look like a transaction already in MyFin (transaction_id), or that repeat an earlier row of the same call (same_as_row, as when two screenshots overlap), are flagged as possible_duplicate and won't be imported; ask the user about them. If the user says a flagged row is a different transaction, pass its transaction_id in the row's not_duplicate_of (or keep_repeated_row: true for same_as_row) and preview again. Also returns each touched account's balance now and after the import (balances), worked out by running the import and undoing it, so they are what import_transactions will produce. ${BALANCE_CHECK} Show the user the result as a numbered table (date, description, amount, type, category, entity, duplicate), and the balance check if there is one, before calling import_transactions. At most ${MAX_IMPORT_ROWS} rows per call.`,
  inputSchema: importInputSchema,
  annotations: READ_ONLY,
  run: async (args, ctx) => {
    ctx.setAuditRecord(`preview account ${args.account_id} rows ${args.rows.length}`);
    const outcome = await runImport(args, ctx, true);
    const rows = outcome.rows;
    return {
      currency: ctx.currency,
      account_id: args.account_id,
      to_import: outcome.toImport.length,
      possible_duplicates: rows.filter((row) => row.possible_duplicate).length,
      rows,
      balances: projectBalances(outcome.before, outcome.after),
      bank_check: outcome.bankCheck,
    };
  },
});

const importTransactions = defineTool({
  name: 'import_transactions',
  access: 'write',
  title: 'Import several transactions',
  description: `Adds several transactions to one account in a single step: either all of them are created or none. ${WORKFLOW} Always call preview_transaction_import first with the same rows, show the user the preview table and wait for their explicit confirmation before calling this. Rows flagged as possible duplicates are skipped, except where the user confirmed they are different (not_duplicate_of, keep_repeated_row). Those confirmations only cover the transactions they name, so retrying the same call after a failure or timeout skips the rows the first attempt saved. Duplicate matching is best effort: in rare cases a retry can still add a row again, so check the created ids it returns. Returns the id of every created transaction, so a mistake can be undone with delete_transaction, and the accounts' new balances. Pass the same bank_balance as in the preview to get the comparison again after the import. At most ${MAX_IMPORT_ROWS} rows per call.`,
  inputSchema: importInputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  run: async (args, ctx) => {
    ctx.setAuditRecord(`account ${args.account_id} rows ${args.rows.length}`);
    const { created, skipped, createdIds, after, bankCheck } = await runImport(args, ctx, false);
    ctx.setAuditRecord(
      `account ${args.account_id} created ${createdIds.length} skipped ${skipped.length}`
    );
    return {
      imported: createdIds.length,
      currency: ctx.currency,
      created: created.map((row, index) => ({
        transaction_id: createdIds[index] ?? null,
        ...row,
      })),
      skipped_duplicates: skipped,
      balances: after.map((account) => ({
        account_id: account.accountId,
        name: account.name,
        balance: account.balanceCents / 100,
      })),
      bank_check: bankCheck,
    };
  },
});

export const transactionImportTools: McpToolDefinition[] = [
  previewTransactionImport,
  importTransactions,
];
