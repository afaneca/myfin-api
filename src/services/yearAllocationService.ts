import { performDatabaseRequest } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import ConvertUtils from '../utils/convertUtils.js';
import { isMarketChangeSql, notMarketChangeSql } from '../utils/marketChangesSql.js';

type Kind = 'income' | 'spending' | 'savings' | 'investments';
type TransactionFilter = {
  year: number;
  kind: Kind;
  id?: number;
  direction: 'all' | 'deposits' | 'withdrawals';
  page: number;
  page_size: number;
};
const accountTypes = {
  savings: MYFIN.ACCOUNT_TYPES.SAVINGS,
  investments: MYFIN.ACCOUNT_TYPES.INVESTING,
};
const centsToAmount = ConvertUtils.convertBigIntegerToFloat;

/**
 * The transactions that make up one kind of the annual allocation. The summary, the comparison
 * and the transaction list all build on this, so they always agree.
 *
 * Income and spending are every income and expense, whatever the account. Savings and
 * investments are the money added to accounts of that type: transfers from other account types,
 * plus income and expenses recorded on those accounts (such as interest, dividends and fees).
 * That keeps remaining cash (income - spending - savings - investments) to what is left in the
 * other accounts.
 */
function kindQuery(userId: bigint, year: number | null, kind: Kind) {
  const period =
    year === null
      ? Prisma.empty
      : Prisma.sql`AND t.date_timestamp >= ${Date.UTC(year, 0, 1) / 1000}
    AND t.date_timestamp < ${Date.UTC(year + 1, 0, 1) / 1000}`;
  const from = Prisma.sql`FROM transactions t
    LEFT JOIN accounts src ON src.account_id=t.accounts_account_from_id AND src.users_user_id=${userId}
    LEFT JOIN accounts dst ON dst.account_id=t.accounts_account_to_id AND dst.users_user_id=${userId}
    LEFT JOIN categories c ON c.category_id=t.categories_category_id AND c.users_user_id=${userId}
    LEFT JOIN entities e ON e.entity_id=t.entities_entity_id AND e.users_user_id=${userId}
    WHERE (t.categories_category_id IS NULL OR c.category_id IS NOT NULL) ${period}
      AND ${notMarketChangeSql('t')}`;
  if (kind === 'income' || kind === 'spending') {
    const condition =
      kind === 'income'
        ? Prisma.sql`t.type='I' AND dst.account_id IS NOT NULL`
        : Prisma.sql`t.type='E' AND src.account_id IS NOT NULL`;
    return {
      from: Prisma.sql`${from} AND ${condition}`,
      groupId: Prisma.sql`c.category_id`,
      groupName: Prisma.sql`c.name`,
      isDeposit: Prisma.sql`TRUE`,
    };
  }
  const type = accountTypes[kind];
  // Null-safe, so an expense (which has no destination) counts as a withdrawal, not as unknown.
  const isDeposit = Prisma.sql`(dst.type <=> ${type})`;
  return {
    from: Prisma.sql`${from} AND (
      (t.type='T' AND src.type <> dst.type AND (src.type = ${type} OR dst.type = ${type}))
      OR (t.type='I' AND dst.type = ${type})
      OR (t.type='E' AND src.type = ${type}))`,
    groupId: Prisma.sql`IF(${isDeposit},dst.account_id,src.account_id)`,
    groupName: Prisma.sql`IF(${isDeposit},dst.name,src.name)`,
    isDeposit,
  };
}

type GroupRow = {
  group_id: bigint | null;
  group_name: string | null;
  deposits: bigint;
  withdrawals: bigint;
};
export function summarize(rows: GroupRow[]) {
  let deposits = 0n;
  let withdrawals = 0n;
  const items = rows.map((row) => {
    const added = BigInt(row.deposits);
    const removed = BigInt(row.withdrawals);
    deposits += added;
    withdrawals += removed;
    return {
      id: row.group_id,
      name: row.group_name,
      deposits: centsToAmount(added),
      withdrawals: centsToAmount(removed),
      net: centsToAmount(added - removed),
    };
  });
  return {
    cents: deposits - withdrawals,
    data: {
      items,
      deposits: centsToAmount(deposits),
      withdrawals: centsToAmount(withdrawals),
      net: centsToAmount(deposits - withdrawals),
    },
  };
}

export async function getYearAllocation(db: PrismaClient, userId: bigint, year: number) {
  async function summarizeKind(kind: Kind) {
    const { groupId, groupName, isDeposit, from } = kindQuery(userId, year, kind);
    const rows = await db.$queryRaw<
      GroupRow[]
    >`SELECT ${groupId} AS group_id, ${groupName} AS group_name,
      SUM(IF(${isDeposit},t.amount,0)) AS deposits, SUM(IF(${isDeposit},0,t.amount)) AS withdrawals
      ${from} GROUP BY group_id, group_name ORDER BY deposits DESC, group_id`;
    return summarize(rows);
  }
  const income = await summarizeKind('income');
  const spending = await summarizeKind('spending');
  const savings = await summarizeKind('savings');
  const investments = await summarizeKind('investments');

  return {
    income: income.data,
    spending: spending.data,
    savings: savings.data,
    investments: investments.data,
    ...totals(income.cents, spending.cents, savings.cents, investments.cents),
    market_changes: centsToAmount(await getMarketChangesCents(db, userId, year)),
  };
}

/**
 * The year's net Market changes (gains less losses), which every figure above leaves out because
 * they are not money earned, spent or added. Shown on its own so the user can see what was left out.
 */
async function getMarketChangesCents(db: PrismaClient, userId: bigint, year: number) {
  const [row] = await db.$queryRaw<{ net: bigint | null }[]>`
    SELECT SUM(IF(t.type='I', t.amount, -t.amount)) AS net
    FROM transactions t
    LEFT JOIN accounts src ON src.account_id=t.accounts_account_from_id AND src.users_user_id=${userId}
    LEFT JOIN accounts dst ON dst.account_id=t.accounts_account_to_id AND dst.users_user_id=${userId}
    WHERE t.date_timestamp >= ${Date.UTC(year, 0, 1) / 1000}
      AND t.date_timestamp < ${Date.UTC(year + 1, 0, 1) / 1000}
      AND ((t.type='I' AND dst.account_id IS NOT NULL) OR (t.type='E' AND src.account_id IS NOT NULL))
      AND ${isMarketChangeSql('t')}`;
  return BigInt(row?.net ?? 0);
}

function totals(income: bigint, spending: bigint, savings: bigint, investments: bigint) {
  const saved = income - spending;
  const allocated = savings + investments;
  return {
    remaining: centsToAmount(saved - allocated),
    saved: centsToAmount(saved),
    allocated: centsToAmount(allocated),
  };
}

export const compareYearAllocations = (userId: bigint) =>
  performDatabaseRequest(async (db) => {
    const kinds: Kind[] = ['income', 'spending', 'savings', 'investments'];
    const queries = kinds.map((kind) => {
      const { from, isDeposit } = kindQuery(userId, null, kind);
      // Add seconds to a UTC epoch so the database session timezone cannot shift New Year's Eve.
      return Prisma.sql`SELECT YEAR(TIMESTAMPADD(SECOND,t.date_timestamp,'1970-01-01')) AS calendar_year,
        ${kind} AS kind, SUM(IF(${isDeposit},t.amount,-t.amount)) AS net
        ${from} GROUP BY calendar_year`;
    });
    const rows = await db.$queryRaw<{ calendar_year: number; kind: Kind; net: bigint }[]>(
      Prisma.join(queries, ' UNION ALL ')
    );
    const years = new Map<number, Record<Kind, bigint>>();
    for (const row of rows) {
      const year = Number(row.calendar_year);
      const values = years.get(year) ?? { income: 0n, spending: 0n, savings: 0n, investments: 0n };
      values[row.kind] = BigInt(row.net);
      years.set(year, values);
    }
    return [...years]
      .sort(([a], [b]) => b - a)
      .map(([year, { income, spending, savings, investments }]) => ({
        year,
        income: centsToAmount(income),
        spending: centsToAmount(spending),
        savings: centsToAmount(savings),
        investments: centsToAmount(investments),
        ...totals(income, spending, savings, investments),
      }));
  });

type TransactionRow = {
  transaction_id: bigint;
  amount: bigint;
  date_timestamp: bigint;
  is_deposit: number;
  is_essential: boolean;
};
export const getAllocationTransactions = (userId: bigint, filter: TransactionFilter) =>
  performDatabaseRequest(async (db) => {
    const { kind, year, page, page_size, direction } = filter;
    const { groupId, isDeposit, from } = kindQuery(userId, year, kind);
    const byAccount = kind === 'savings' || kind === 'investments';
    // Zero selects uncategorized income or spending. An omitted id selects the whole kind.
    if (filter.id !== undefined) {
      const owned = byAccount
        ? await db.accounts.findFirst({
            where: {
              account_id: BigInt(filter.id),
              users_user_id: userId,
              type: accountTypes[kind],
            },
            select: { account_id: true },
          })
        : filter.id === 0 ||
          (await db.categories.findFirst({
            where: { category_id: BigInt(filter.id), users_user_id: userId },
            select: { category_id: true },
          }));
      if (!owned) throw APIError.notAuthorized();
    }
    const groupFilter =
      filter.id === undefined
        ? Prisma.empty
        : filter.id === 0
          ? Prisma.sql`AND ${groupId} IS NULL`
          : Prisma.sql`AND ${groupId}=${filter.id}`;
    const directionFilter =
      direction === 'all'
        ? Prisma.empty
        : Prisma.sql`AND ${isDeposit}=${direction === 'deposits' ? 1 : 0}`;
    const query = Prisma.sql`${from} ${groupFilter} ${directionFilter}`;
    const [sum] = await db.$queryRaw<
      { n: bigint; total: bigint }[]
    >`SELECT COUNT(*) AS n, COALESCE(SUM(IF(${isDeposit},t.amount,-t.amount)),0) AS total ${query}`;
    const rows = await db.$queryRaw<
      TransactionRow[]
    >`SELECT t.transaction_id,t.date_timestamp,t.amount,t.type,t.description,t.is_essential,
      src.account_id AS accounts_account_from_id, dst.account_id AS accounts_account_to_id,
      src.name AS account_from_name,dst.name AS account_to_name,c.category_id AS categories_category_id,c.name AS category_name,
      e.entity_id, e.name AS entity_name,
      ${isDeposit} AS is_deposit ${query}
      ORDER BY t.date_timestamp DESC,t.transaction_id DESC LIMIT ${page_size} OFFSET ${page * page_size}`;
    const tags = await db.transaction_has_tags.findMany({
      where: {
        transactions_transaction_id: { in: rows.map((r) => r.transaction_id) },
        tags: { users_user_id: userId },
      },
      select: { transactions_transaction_id: true, tags: true },
    });
    return {
      count: Number(sum.n),
      total: centsToAmount(BigInt(sum.total)),
      results: rows.map(({ is_deposit, ...row }) => ({
        ...row,
        date_timestamp: Number(row.date_timestamp),
        is_essential: Number(row.is_essential),
        amount: centsToAmount(row.amount),
        signed_amount: centsToAmount(Number(is_deposit) ? row.amount : -row.amount),
        tags: tags
          .filter((t) => t.transactions_transaction_id === row.transaction_id)
          .map((t) => t.tags),
      })),
    };
  });
