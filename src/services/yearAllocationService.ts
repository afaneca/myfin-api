import { performDatabaseRequest } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import ConvertUtils from '../utils/convertUtils.js';

type Kind = 'income' | 'spending' | 'savings' | 'investments';
type Filter = {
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
const money = ConvertUtils.convertBigIntegerToFloat;

// Summary and drill-down use the same transaction boundaries and sign convention.
function scope(userId: bigint, year: number | null, kind: Kind) {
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
    WHERE (t.categories_category_id IS NULL OR c.category_id IS NOT NULL) ${period}`;
  if (kind === 'income' || kind === 'spending') {
    const condition =
      kind === 'income'
        ? Prisma.sql`t.type='I' AND dst.account_id IS NOT NULL`
        : Prisma.sql`t.type='E' AND src.account_id IS NOT NULL`;
    return {
      from: Prisma.sql`${from} AND ${condition}`,
      id: Prisma.sql`c.category_id`,
      name: Prisma.sql`c.name`,
      incoming: Prisma.sql`TRUE`,
    };
  }
  const type = accountTypes[kind];
  const incoming = Prisma.sql`dst.type = ${type}`;
  return {
    from: Prisma.sql`${from} AND t.type='T' AND src.type <> dst.type AND (src.type = ${type} OR ${incoming})`,
    id: Prisma.sql`IF(${incoming},dst.account_id,src.account_id)`,
    name: Prisma.sql`IF(${incoming},dst.name,src.name)`,
    incoming,
  };
}

type Group = {
  group_id: bigint | null;
  group_name: string | null;
  deposits: bigint;
  withdrawals: bigint;
};
export function summarize(rows: Group[]) {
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
      deposits: money(added),
      withdrawals: money(removed),
      net: money(added - removed),
    };
  });
  return {
    cents: deposits - withdrawals,
    data: {
      items,
      deposits: money(deposits),
      withdrawals: money(withdrawals),
      net: money(deposits - withdrawals),
    },
  };
}

export async function getYearAllocation(db: PrismaClient, userId: bigint, year: number) {
  async function group(kind: Kind) {
    const { id, name, incoming, from } = scope(userId, year, kind);
    const rows = await db.$queryRaw<Group[]>`SELECT ${id} AS group_id, ${name} AS group_name,
      SUM(IF(${incoming},t.amount,0)) AS deposits, SUM(IF(${incoming},0,t.amount)) AS withdrawals
      ${from} GROUP BY group_id, group_name ORDER BY deposits DESC, group_id`;
    return summarize(rows);
  }
  const income = await group('income');
  const spending = await group('spending');
  const savings = await group('savings');
  const investments = await group('investments');

  return {
    income: income.data,
    spending: spending.data,
    savings: savings.data,
    investments: investments.data,
    ...totals(income.cents, spending.cents, savings.cents, investments.cents),
  };
}

function totals(income: bigint, spending: bigint, savings: bigint, investments: bigint) {
  const saved = income - spending;
  const allocated = savings + investments;
  return { remaining: money(saved - allocated), saved: money(saved), allocated: money(allocated) };
}

export const compareYearAllocations = (userId: bigint) =>
  performDatabaseRequest(async (db) => {
    const kinds: Kind[] = ['income', 'spending', 'savings', 'investments'];
    const queries = kinds.map((kind) => {
      const { from, incoming } = scope(userId, null, kind);
      // Add seconds to a UTC epoch so the database session timezone cannot shift New Year's Eve.
      return Prisma.sql`SELECT YEAR(TIMESTAMPADD(SECOND,t.date_timestamp,'1970-01-01')) AS calendar_year,
        ${kind} AS kind, SUM(IF(${incoming},t.amount,-t.amount)) AS net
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
        income: money(income),
        spending: money(spending),
        savings: money(savings),
        investments: money(investments),
        ...totals(income, spending, savings, investments),
      }));
  });

type Row = {
  transaction_id: bigint;
  amount: bigint;
  date_timestamp: bigint;
  incoming: number;
  is_essential: boolean;
};
export const getAllocationTransactions = (userId: bigint, filter: Filter) =>
  performDatabaseRequest(async (db) => {
    const { kind, year, page, page_size, direction } = filter;
    const { id, incoming, from } = scope(userId, year, kind);
    const account = kind === 'savings' || kind === 'investments';
    // Zero selects uncategorized income or spending. An omitted id selects the whole group.
    if (filter.id !== undefined) {
      const owned = account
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
    const group =
      filter.id === undefined
        ? Prisma.empty
        : filter.id === 0
          ? Prisma.sql`AND ${id} IS NULL`
          : Prisma.sql`AND ${id}=${filter.id}`;
    const sign =
      direction === 'all'
        ? Prisma.empty
        : Prisma.sql`AND (${incoming})=${direction === 'deposits' ? 1 : 0}`;
    const query = Prisma.sql`${from} ${group} ${sign}`;
    const [sum] = await db.$queryRaw<
      { n: bigint; total: bigint }[]
    >`SELECT COUNT(*) AS n, COALESCE(SUM(IF(${incoming},t.amount,-t.amount)),0) AS total ${query}`;
    const rows = await db.$queryRaw<
      Row[]
    >`SELECT t.transaction_id,t.date_timestamp,t.amount,t.type,t.description,t.is_essential,
      src.account_id AS accounts_account_from_id, dst.account_id AS accounts_account_to_id,
      src.name AS account_from_name,dst.name AS account_to_name,c.category_id AS categories_category_id,c.name AS category_name,
      e.entity_id, e.name AS entity_name,
      (${incoming}) AS incoming ${query}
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
      total: money(BigInt(sum.total)),
      results: rows.map(({ incoming: positive, ...row }) => ({
        ...row,
        date_timestamp: Number(row.date_timestamp),
        is_essential: Number(row.is_essential),
        amount: money(row.amount),
        signed_amount: money(Number(positive) ? row.amount : -row.amount),
        tags: tags
          .filter((t) => t.transactions_transaction_id === row.transaction_id)
          .map((t) => t.tags),
      })),
    };
  });
