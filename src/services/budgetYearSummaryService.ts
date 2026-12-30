import { prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import ConvertUtils from '../utils/convertUtils.js';
import {
  budgetCreditSql,
  budgetDebitSql,
  investmentAccountJoinSql,
  investmentDebitSql,
  userOwnedTransactionSql,
} from './budgetSpendSql.js';

type AmountLike = bigint | number | string | null | undefined;

type RawMonthAmountRow = {
  month: bigint | number;
  categories_category_id: bigint;
  category_balance_debit: AmountLike;
};

export type YearSummaryCategoryInput = {
  category_id: bigint;
  name: string;
  type: string;
  color_gradient: string | null;
  icon_key: string;
  exclude_from_budgets: number;
};

export type YearSummaryInput = {
  year: number;
  /** Last month (1-12) counted in the year-to-date totals; 0 = none, 12 = the whole year. */
  lastMonthToDate: number;
  categories: YearSummaryCategoryInput[];
  budgetMonths: number[];
  /** Planned debit in cents per budgeted month and category. */
  planned: Array<{ month: number; category_id: bigint; amount: AmountLike }>;
  /** Debit in cents per month and category, before removing investment account movements. */
  actual: Array<{ month: number; category_id: bigint; amount: AmountLike }>;
  /** Debit in cents per month and category coming from investment accounts. */
  investment: Array<{ month: number; category_id: bigint; amount: AmountLike }>;
};

export type YearSummaryMonth = {
  month: number;
  has_budget: boolean;
  planned: number;
  actual: number;
};

export type YearSummaryCategory = {
  category_id: bigint;
  name: string;
  type: string;
  color_gradient: string | null;
  icon_key: string;
  exclude_from_budgets: number;
  months: YearSummaryMonth[];
  planned_ytd: number;
  actual_ytd: number;
  unbudgeted_actual_ytd: number;
  planned_year: number;
};

export type YearSummaryTotals = {
  planned_ytd: number;
  actual_ytd: number;
  unbudgeted_actual_ytd: number;
  planned_year: number;
};

export type YearSummary = {
  year: number;
  last_month_to_date: number;
  budget_months: number[];
  categories: YearSummaryCategory[];
  totals: YearSummaryTotals;
};

const MONTHS = Array.from({ length: 12 }, (_, index) => index + 1);

const toBigInt = (value: AmountLike): bigint => BigInt(value ?? 0);
const toEuros = (cents: bigint): number => ConvertUtils.convertBigIntegerToFloat(cents);
const absolute = (value: bigint): bigint => (value < 0n ? -value : value);
const key = (month: number, categoryId: bigint) => `${month}:${categoryId.toString()}`;

const sumByKey = (rows: YearSummaryInput['actual']) => {
  const result = new Map<string, bigint>();
  for (const row of rows) {
    const rowKey = key(Number(row.month), row.category_id);
    result.set(rowKey, (result.get(rowKey) ?? 0n) + toBigInt(row.amount));
  }
  return result;
};

/**
 * Last month of `year` that counts as "to date" at `now` (server local time, like the rest of the budget code).
 */
export const getLastMonthToDate = (year: number, now: Date): number => {
  const currentYear = now.getFullYear();
  if (year < currentYear) return 12;
  if (year > currentYear) return 0;
  return now.getMonth() + 1;
};

/**
 * Pure aggregation of planned vs actual expense amounts for one year.
 * Months without a budget contribute no planned amount; what was spent in them up to date is reported
 * separately as `unbudgeted_actual_ytd` and left out of `actual_ytd`.
 * Categories excluded from budgets are listed but left out of the totals, like the monthly views.
 */
export const buildYearSummary = (input: YearSummaryInput): YearSummary => {
  const budgetMonths = new Set(input.budgetMonths);
  const planned = sumByKey(input.planned);
  const actual = sumByKey(input.actual);
  const investment = sumByKey(input.investment);

  const totalsInCents = {
    planned_ytd: 0n,
    actual_ytd: 0n,
    unbudgeted_actual_ytd: 0n,
    planned_year: 0n,
  };
  const categories: YearSummaryCategory[] = [];

  for (const category of input.categories) {
    const sums = { planned_ytd: 0n, actual_ytd: 0n, unbudgeted_actual_ytd: 0n, planned_year: 0n };
    let hasAnyAmount = false;
    const months = MONTHS.map((month) => {
      const monthKey = key(month, category.category_id);
      const hasBudget = budgetMonths.has(month);
      const plannedCents = hasBudget ? (planned.get(monthKey) ?? 0n) : 0n;
      const actualCents = absolute((actual.get(monthKey) ?? 0n) - (investment.get(monthKey) ?? 0n));
      if (plannedCents !== 0n || actualCents !== 0n) hasAnyAmount = true;

      sums.planned_year += plannedCents;
      if (month <= input.lastMonthToDate) {
        if (hasBudget) {
          sums.planned_ytd += plannedCents;
          sums.actual_ytd += actualCents;
        } else {
          sums.unbudgeted_actual_ytd += actualCents;
        }
      }
      return {
        month,
        has_budget: hasBudget,
        planned: toEuros(plannedCents),
        actual: toEuros(actualCents),
      };
    });

    if (!hasAnyAmount) continue;

    if (!category.exclude_from_budgets) {
      for (const field of Object.keys(totalsInCents) as Array<keyof typeof totalsInCents>) {
        totalsInCents[field] += sums[field];
      }
    }

    categories.push({
      category_id: category.category_id,
      name: category.name,
      type: category.type,
      color_gradient: category.color_gradient,
      icon_key: category.icon_key,
      exclude_from_budgets: category.exclude_from_budgets,
      months,
      planned_ytd: toEuros(sums.planned_ytd),
      actual_ytd: toEuros(sums.actual_ytd),
      unbudgeted_actual_ytd: toEuros(sums.unbudgeted_actual_ytd),
      planned_year: toEuros(sums.planned_year),
    });
  }

  return {
    year: input.year,
    last_month_to_date: input.lastMonthToDate,
    budget_months: [...budgetMonths].sort((left, right) => left - right),
    categories,
    totals: {
      planned_ytd: toEuros(totalsInCents.planned_ytd),
      actual_ytd: toEuros(totalsInCents.actual_ytd),
      unbudgeted_actual_ytd: toEuros(totalsInCents.unbudgeted_actual_ytd),
      planned_year: toEuros(totalsInCents.planned_year),
    },
  };
};

const monthStart = (year: number, month: number) =>
  DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1));

/** SQL expression mapping a transaction timestamp inside `year` to its month (1-12), half-open bounds. */
const monthBucketSql = (year: number) =>
  Prisma.sql`CASE ${Prisma.join(
    MONTHS.slice(0, 11).map(
      (month) =>
        Prisma.sql`WHEN transactions.date_timestamp < ${monthStart(year, month + 1)} THEN ${month}`
    ),
    ' '
  )} ELSE 12 END`;

export type YearAmounts = Omit<YearSummaryInput, 'lastMonthToDate'>;

/**
 * Loads, for one year, the active categories, the months that have a budget, the planned expense amounts
 * and the actual expense amounts per month (same spending rules as the budget matrix), all in cents.
 */
export const loadYearAmounts = async (
  userId: bigint,
  year: number,
  dbClient = prisma
): Promise<YearAmounts> => {
  const from = monthStart(year, 1);
  const to = monthStart(year + 1, 1);
  const bucket = monthBucketSql(year);

  const [categories, budgets, plannedRows, actualRows, investmentRows] = await Promise.all([
    dbClient.categories.findMany({
      // Market changes are not income or expenses, so budgets don't show them
      where: { users_user_id: userId, status: MYFIN.CATEGORY_STATUS.ACTIVE, system_key: null },
      select: {
        category_id: true,
        name: true,
        type: true,
        color_gradient: true,
        icon_key: true,
        exclude_from_budgets: true,
      },
      orderBy: [{ name: 'asc' }],
    }),
    dbClient.budgets.findMany({
      where: { users_user_id: userId, year },
      select: { budget_id: true, month: true },
    }),
    dbClient.budgets_has_categories.findMany({
      where: { budgets_users_user_id: userId, budgets: { year } },
      select: {
        categories_category_id: true,
        planned_amount_debit: true,
        budgets: { select: { month: true } },
      },
    }),
    dbClient.$queryRaw<RawMonthAmountRow[]>`
        SELECT
          ${bucket} AS month,
          transactions.categories_category_id,
          SUM(IF(${budgetDebitSql(userId)}, transactions.amount, 0)) AS category_balance_debit
        FROM transactions
        WHERE transactions.date_timestamp >= ${from}
          AND transactions.date_timestamp < ${to}
          AND transactions.categories_category_id IS NOT NULL
          AND ${userOwnedTransactionSql(userId)}
        GROUP BY month, transactions.categories_category_id`,
    dbClient.$queryRaw<RawMonthAmountRow[]>`
        SELECT
          ${bucket} AS month,
          transactions.categories_category_id,
          SUM(IF(${investmentDebitSql()}, transactions.amount, 0)) AS category_balance_debit
        FROM transactions
        ${investmentAccountJoinSql(userId)}
          AND transactions.date_timestamp >= ${from}
          AND transactions.date_timestamp < ${to}
          AND transactions.categories_category_id IS NOT NULL
        GROUP BY month, transactions.categories_category_id`,
  ]);

  const toMonthRows = (rows: RawMonthAmountRow[]) =>
    rows.map((row) => ({
      month: Number(row.month),
      category_id: row.categories_category_id,
      amount: row.category_balance_debit,
    }));

  return {
    year,
    categories,
    budgetMonths: budgets.map((budget) => budget.month),
    planned: plannedRows.map((row) => ({
      month: row.budgets.month,
      category_id: row.categories_category_id,
      amount: row.planned_amount_debit,
    })),
    actual: toMonthRows(actualRows),
    investment: toMonthRows(investmentRows),
  };
};

/** Planned and actual expense cents per `month:category` key; actual is net of investment account movements. */
export const getMonthlyCents = (amounts: YearAmounts) => {
  const planned = sumByKey(amounts.planned);
  const actual = sumByKey(amounts.actual);
  const investment = sumByKey(amounts.investment);
  const netActual = new Map<string, bigint>();
  for (const rowKey of new Set([...actual.keys(), ...investment.keys()])) {
    netActual.set(rowKey, absolute((actual.get(rowKey) ?? 0n) - (investment.get(rowKey) ?? 0n)));
  }
  return { planned, actual: netActual };
};

class BudgetYearSummaryService {
  static async getYearSummary(
    userId: bigint,
    year: number,
    now: Date = new Date(),
    dbClient = prisma
  ): Promise<YearSummary> {
    const amounts = await loadYearAmounts(userId, year, dbClient);
    return buildYearSummary({ ...amounts, lastMonthToDate: getLastMonthToDate(year, now) });
  }
}

export default BudgetYearSummaryService;
