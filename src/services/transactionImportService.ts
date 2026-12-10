import { prisma } from '../config/prisma.js';
import { Prisma } from '../generated/prisma/client.js';
import TransactionService, { BULK_IMPORT_TRANSACTION_CONFIG } from './transactionService.js';

/**
 * Importing a batch of transactions into one account: finding the ones MyFin probably has
 * already, and adding the rest in one database transaction. Amounts are decimals in the user's
 * currency and account ids are numbers, like the import routes use.
 */

/** Existing transactions this close to a row's date can be its duplicate. */
export const DUPLICATE_WINDOW_SECONDS = 36 * 60 * 60;

/** A transaction about to be imported, as the duplicate check sees it. `row` numbers it. */
export type ImportCandidate = {
  row: number;
  dateTimestamp: number;
  amount: number;
  description: string;
  accountFromId: number | null;
  accountToId: number | null;
  /** Transactions the user checked and confirmed are different from this row. */
  notDuplicateOf?: number[];
  /** The user confirmed this row is a real repeat of an identical earlier row of the batch. */
  keepRepeatedRow?: boolean;
};

export type ExistingTransaction = {
  transactionId: number;
  dateTimestamp: number;
  amount: number;
  description: string;
  accountFromId: number | null;
  accountToId: number | null;
};

/** What a row may repeat: a transaction already in MyFin, or an earlier row of the same batch. */
export type Duplicate =
  | { kind: 'existing'; trx: ExistingTransaction }
  | { kind: 'earlier_row'; row: number };

const cents = (amount: number) => Math.round(amount * 100);

const isTransfer = (trx: { accountFromId: number | null; accountToId: number | null }) =>
  trx.accountFromId !== null && trx.accountToId !== null;

/**
 * The two move money between the same accounts. Two transfers must have the same source and the
 * same destination. Otherwise one side is enough, so a transfer row is found whether the existing
 * transaction was recorded as the expense in its source account or as the income in its
 * destination, and a plain row is found if MyFin has it as a transfer from or to that account.
 */
export const sameAccounts = (
  a: Pick<ImportCandidate, 'accountFromId' | 'accountToId'>,
  b: Pick<ImportCandidate, 'accountFromId' | 'accountToId'>
) =>
  isTransfer(a) && isTransfer(b)
    ? a.accountFromId === b.accountFromId && a.accountToId === b.accountToId
    : (a.accountFromId !== null && a.accountFromId === b.accountFromId) ||
      (a.accountToId !== null && a.accountToId === b.accountToId);

const sameText = (a: string, b: string) =>
  a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * A row repeats:
 * - an existing transaction with the same amount and accounts (see sameAccounts) within a day and
 *   a half of it, since other imports keep a time of day. Each existing transaction matches one
 *   row at most. The closest row-transaction pairs of the whole batch are matched first, and
 *   between equally close pairs, the one whose accounts are exactly the same;
 * - otherwise, an earlier row of the batch with the same date, amount, accounts and description,
 *   as when two screenshots overlap.
 *
 * This makes retries of the same import safe in practice: a transaction an earlier import saved has
 * exactly its row's date and accounts, so it goes back to that row and not to a similar one nearby.
 * It is still best effort, not a guarantee: in rare combinations a retry can add a row again.
 * A row's notDuplicateOf and keepRepeatedRow only set aside the matches the user reviewed, so
 * rows imported again are flagged against the copies the first import saved.
 */
export const matchDuplicates = (
  candidates: ImportCandidate[],
  existing: ExistingTransaction[]
): Map<number, Duplicate> => {
  const pairs = candidates.flatMap((row, rowIndex) =>
    existing
      .filter(
        (trx) =>
          !row.notDuplicateOf?.includes(trx.transactionId) &&
          cents(trx.amount) === cents(row.amount) &&
          sameAccounts(row, trx) &&
          Math.abs(trx.dateTimestamp - row.dateTimestamp) <= DUPLICATE_WINDOW_SECONDS
      )
      .map((trx) => ({
        row,
        rowIndex,
        trx,
        gap: Math.abs(trx.dateTimestamp - row.dateTimestamp),
        // 0 when both accounts are the same, 1 when the two only share one account
        looseness:
          trx.accountFromId === row.accountFromId && trx.accountToId === row.accountToId ? 0 : 1,
      }))
  );
  pairs.sort((a, b) => a.gap - b.gap || a.looseness - b.looseness || a.rowIndex - b.rowIndex);

  const matches = new Map<number, Duplicate>();
  const used = new Set<number>();
  for (const { row, trx } of pairs) {
    if (matches.has(row.row) || used.has(trx.transactionId)) continue;
    matches.set(row.row, { kind: 'existing', trx });
    used.add(trx.transactionId);
  }

  candidates.forEach((row, index) => {
    if (matches.has(row.row)) return;
    const earlier = candidates
      .slice(0, index)
      .find(
        (other) =>
          other.dateTimestamp === row.dateTimestamp &&
          cents(other.amount) === cents(row.amount) &&
          other.accountFromId === row.accountFromId &&
          other.accountToId === row.accountToId &&
          sameText(other.description, row.description)
      );
    if (earlier && !row.keepRepeatedRow) {
      matches.set(row.row, { kind: 'earlier_row', row: earlier.row });
    }
  });
  return matches;
};

/** Every account the rows take money from or put money into, the imported one included. */
export const accountsTouched = (accountId: number, candidates: ImportCandidate[]) =>
  [
    ...new Set(
      [accountId, ...candidates.flatMap((row) => [row.accountFromId, row.accountToId])].filter(
        (id): id is number => id !== null
      )
    ),
  ].sort((a, b) => a - b);

const optionalNumber = (value: bigint | null) => (value === null ? null : Number(value));

/** The user's transactions in those accounts around the rows' dates. */
const loadNearby = async (
  userId: bigint,
  accountIds: number[],
  candidates: ImportCandidate[],
  dbClient: Prisma.TransactionClient
): Promise<ExistingTransaction[]> => {
  const timestamps = candidates.map((row) => row.dateTimestamp);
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
    amount: Number(trx.amount) / 100,
    description: trx.description ?? '',
    accountFromId: optionalNumber(trx.accounts_account_from_id),
    accountToId: optionalNumber(trx.accounts_account_to_id),
  }));
};

/**
 * The rows that probably repeat a transaction MyFin has, or an earlier row, by row number. Rows
 * without a valid date or amount are left out.
 */
export const findLikelyDuplicates = async (
  userId: bigint,
  accountId: number,
  candidates: ImportCandidate[],
  dbClient: Prisma.TransactionClient = prisma
) => {
  const valid = candidates.filter(
    (row) => Number.isFinite(row.dateTimestamp) && Number.isFinite(row.amount)
  );
  if (!valid.length) return new Map<number, Duplicate>();
  const existing = await loadNearby(userId, accountsTouched(accountId, valid), valid, dbClient);
  return matchDuplicates(valid, existing);
};

/** A row to import. Its type follows from its accounts. */
export type ImportRow = ImportCandidate & {
  categoryId: number | null;
  entityId: number | null;
  isEssential: boolean;
  tagNames: string[];
};

export type AccountBalance = { accountId: number; name: string; balanceCents: number };

const loadBalances = async (
  userId: bigint,
  accountIds: number[],
  dbClient: Prisma.TransactionClient
): Promise<AccountBalance[]> =>
  (
    await dbClient.accounts.findMany({
      where: { account_id: { in: accountIds.map(BigInt) }, users_user_id: userId },
      select: { account_id: true, name: true, current_balance: true },
      orderBy: { account_id: 'asc' },
    })
  ).map((account) => ({
    accountId: Number(account.account_id),
    name: account.name,
    balanceCents: Number(account.current_balance ?? 0),
  }));

/** Thrown to roll back a dry run, carrying what it found. */
class DryRun<T> extends Error {
  outcome: T;

  constructor(outcome: T) {
    super('Dry run');
    this.outcome = outcome;
  }
}

const toBigInt = (id: number | null) => (id === null ? undefined : BigInt(id));

const typeCode = (row: ImportCandidate) => {
  if (isTransfer(row)) return 'T';
  return row.accountFromId !== null ? 'E' : 'I';
};

/**
 * Adds the rows that aren't likely duplicates to the account, in one
 * database transaction, and returns the balances of every touched account before and after.
 *
 * The duplicate check and the inserts run while holding the row locks of every touched account,
 * so two imports of the same rows at once can't both add them (locked in id order, so imports into
 * different accounts can't deadlock). createTransaction refuses accounts, categories and entities
 * of other users.
 *
 * With dryRun, everything is done and then rolled back, so a preview reports exactly what the
 * import will do, balances included, as MyFin's own recalculation works them out.
 */
export const importTransactions = async <Row extends ImportRow>(
  userId: bigint,
  accountId: number,
  rows: Row[],
  { dryRun = false } = {}
) => {
  const touched = accountsTouched(accountId, rows);
  const work = async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT account_id FROM accounts WHERE account_id IN (${Prisma.join(touched.map(BigInt))}) AND users_user_id = ${userId} ORDER BY account_id FOR UPDATE`;
    const duplicates = await findLikelyDuplicates(userId, accountId, rows, tx);
    const toImport = rows.filter((row) => !duplicates.has(row.row));
    const before = await loadBalances(userId, touched, tx);
    const ids = toImport.length
      ? await TransactionService.createTransactionsInBulk(
          userId,
          toImport.map((row) => ({
            amount: row.amount,
            type: typeCode(row),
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
    const after = await loadBalances(userId, touched, tx);
    const outcome = { duplicates, toImport, createdIds: ids.map(Number), before, after };
    if (dryRun) throw new DryRun(outcome);
    return outcome;
  };
  try {
    return await prisma.$transaction(work, BULK_IMPORT_TRANSACTION_CONFIG);
  } catch (err) {
    if (err instanceof DryRun) return err.outcome as Awaited<ReturnType<typeof work>>;
    throw err;
  }
};

export default {
  findLikelyDuplicates,
  importTransactions,
};
