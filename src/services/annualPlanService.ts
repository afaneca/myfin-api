import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import type { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import ConvertUtils from '../utils/convertUtils.js';
import { moneyInCents } from './budgetAllocationService.js';
import {
  type YearSummaryCategoryInput,
  getLastMonthToDate,
  getMonthlyCents,
  loadYearAmounts,
} from './budgetYearSummaryService.js';

const MONTHS = Array.from({ length: 12 }, (_, index) => index + 1);
/** Spending above the expected pace by more than this share of the envelope turns the pace amber. */
const PACE_TOLERANCE_PERCENT = 5n;

export type PaceStatus = 'green' | 'amber' | 'red' | 'none';

export type AnnualPlanConfig = {
  year: number;
  version: number;
  /** True when this year has no saved configuration and the values come from an earlier year. */
  inherited: boolean;
  inherited_from_year: number | null;
  plans: Array<{ category_id: bigint; margin: number; keep_surplus: boolean }>;
  routes: Array<{
    source_category_id: bigint;
    destination_category_id: bigint;
    percent: number;
  }>;
  /** One-off moves of this year. Never inherited from an earlier year. */
  moves: AnnualPlanMove[];
};

export type AnnualPlanMove = {
  move_id: bigint;
  source_category_id: bigint;
  /** Null when the money left the budget. */
  destination_category_id: bigint | null;
  amount: number;
  moved_timestamp: number;
};

export type AnnualPlanConfigInput = {
  version: number;
  plans: Array<{
    category_id: number | bigint;
    margin: number | string;
    /** Left out by older clients: the saved value (or true) is kept. */
    keep_surplus?: boolean;
  }>;
  routes: Array<{
    source_category_id: number | bigint;
    destination_category_id: number | bigint;
    percent: number;
  }>;
  /** Left out by older clients: the saved moves are kept. When sent, it replaces them all. */
  moves?: Array<{
    source_category_id: number | bigint;
    destination_category_id: number | bigint | null;
    amount: number | string;
    moved_timestamp?: number;
  }>;
};

type PlanCents = { categoryId: bigint; margin: bigint; keepSurplus?: boolean };
type RouteDef = { source: bigint; destination: bigint; percent: number };
type MoveDef = {
  id: bigint;
  source: bigint;
  destination: bigint | null;
  amount: bigint;
  timestamp: number;
};

export type AnnualPlanComputationInput = {
  year: number;
  /** Months of `year` already finished (0-12). */
  closedMonths: number;
  /** Month in progress (1-12), or 0 when the year is finished or has not started. */
  currentMonth: number;
  /** Share of the current month already elapsed (0-1). */
  monthFraction: number;
  /** Share of the year already elapsed (0-1). */
  yearFraction: number;
  categories: YearSummaryCategoryInput[];
  budgetMonths: number[];
  planned: Map<string, bigint>;
  actual: Map<string, bigint>;
  /** Planned cents per category used to estimate future months that have no budget yet. */
  estimatePlanned: Map<string, bigint>;
  plans: PlanCents[];
  routes: RouteDef[];
  moves?: MoveDef[];
};

export type AnnualPlanMonth = {
  month: number;
  has_budget: boolean;
  is_estimate: boolean;
  is_closed: boolean;
  planned: number;
  actual: number;
  routed_out: number;
  received: number;
  /** Per category, what this month sent to each destination and received from each source. */
  routed_to: Array<{ category_id: bigint; amount: number }>;
  received_from: Array<{ category_id: bigint; amount: number }>;
};

export type AnnualPlanCategory = YearSummaryCategoryInput & {
  margin: number;
  closed_pool: number;
  this_month_remaining: number;
  free_now: number;
  envelope: number;
  spent_ytd: number;
  expected_to_date: number;
  received: number;
  routed_out: number;
  pace: PaceStatus;
  received_from: Array<{ category_id: bigint; amount: number }>;
  routed_to: Array<{ category_id: bigint; amount: number }>;
  keep_surplus: boolean;
  /** How the available amount came to be, all in euros. */
  account: AnnualPlanAccount;
  months: AnnualPlanMonth[];
};

export type AnnualPlanAccount = {
  margin: number;
  /** Surplus of closed months that stayed in the category. */
  kept_surplus: number;
  /** Spending above the monthly budgets in closed months. */
  overspent: number;
  /** Surplus of closed months that left the budget because the category does not keep it. */
  left_budget: number;
  received: number;
  routed_out: number;
  /** Positive when the money came in, negative when it went out. Destination null means out of the budget. */
  moves: Array<{
    move_id: bigint;
    category_id: bigint | null;
    amount: number;
    moved_timestamp: number;
  }>;
  this_month_remaining: number;
  free_now: number;
};

/** Money that left the budget in a closed month: what categories without annual planning did not spend
 * (minus what they overspent) and did not send to other categories. */
export type AnnualPlanLeftBudgetMonth = {
  month: number;
  amount: number;
  categories: Array<{ category_id: bigint; amount: number }>;
};

export type AnnualPlanOverview = {
  enabled: true;
  year: number;
  current_month: number;
  closed_months: number;
  year_fraction: number;
  inherited: boolean;
  categories: AnnualPlanCategory[];
  /** `total` includes `moved`, the money moved out of the budget by hand. */
  left_budget: { total: number; moved: number; months: AnnualPlanLeftBudgetMonth[] };
  totals: {
    free_now: number;
    categories_to_watch: number;
    routed: number;
  };
};

const toEuros = (cents: bigint) => ConvertUtils.convertBigIntegerToFloat(cents);
const idKey = (id: bigint) => id.toString();
/** Rounds a fraction to basis points so BigInt math stays exact. */
const toBasisPoints = (fraction: number) =>
  BigInt(Math.round(Math.min(Math.max(fraction, 0), 1) * 10_000));
const scale = (cents: bigint, basisPoints: bigint) => (cents * basisPoints) / 10_000n;

/**
 * Pure computation of the annual planning pools.
 *
 * For each closed month that has a budget, in calendar order, every budget category gets
 * surplus = planned - actual (negative when overspent):
 * - a category with annual planning adds the surplus to its pool; a positive surplus first refills
 *   the pool back to zero if it was negative, and only the rest is split by the category's routes;
 *   what is not sent stays in the pool, or leaves the budget when the category does not keep its surplus;
 * - a category without annual planning has no pool: a positive surplus is split by its routes and
 *   whatever is not sent leaves the budget, like an overspent month's deficit does;
 * - routed amounts are floored to the cent (leftover cents stay with the source), reach the
 *   destinations after every source of that month was processed, and money received is never
 *   routed again, so there are no chains or cycles.
 * One-off moves are applied after the closed months: they take money from the source pool and add
 * it to the destination pool, or take it out of the budget when there is no destination.
 */
export const computeAnnualPlan = (input: AnnualPlanComputationInput) => {
  const budgetMonths = new Set(input.budgetMonths);
  const categoriesById = new Map(
    input.categories.map((category) => [idKey(category.category_id), category])
  );
  const plans = input.plans.filter((plan) => categoriesById.has(idKey(plan.categoryId)));
  const plannedIds = new Set(plans.map((plan) => idKey(plan.categoryId)));
  const keepsSurplus = new Map(
    plans.map((plan) => [idKey(plan.categoryId), plan.keepSurplus !== false])
  );
  const routesBySource = new Map<string, RouteDef[]>();
  for (const route of input.routes) {
    if (!categoriesById.has(idKey(route.source))) continue;
    if (!plannedIds.has(idKey(route.destination))) continue;
    if (route.destination === route.source) continue;
    const list = routesBySource.get(idKey(route.source)) ?? [];
    list.push(route);
    routesBySource.set(idKey(route.source), list);
  }

  const pool = new Map(plans.map((plan) => [idKey(plan.categoryId), plan.margin]));
  const received = new Map<string, Map<string, bigint>>();
  const routedTo = new Map<string, Map<string, bigint>>();
  const monthRouted = new Map<string, bigint>();
  const monthReceived = new Map<string, bigint>();
  const monthRoutedTo = new Map<string, Map<string, bigint>>();
  const monthReceivedFrom = new Map<string, Map<string, bigint>>();
  const leftBudget = new Map<number, Map<string, bigint>>();
  const keptSurplus = new Map<string, bigint>();
  const overspent = new Map<string, bigint>();
  const plannedLeft = new Map<string, bigint>();
  const addCents = (map: Map<string, bigint>, id: string, amount: bigint) =>
    map.set(id, (map.get(id) ?? 0n) + amount);
  const plannedOf = (month: number, id: string) =>
    budgetMonths.has(month) ? (input.planned.get(`${month}:${id}`) ?? 0n) : 0n;
  const actualOf = (month: number, id: string) => input.actual.get(`${month}:${id}`) ?? 0n;
  const addTo = <K>(map: Map<K, Map<string, bigint>>, outer: K, inner: string, amount: bigint) => {
    const innerMap = map.get(outer) ?? new Map<string, bigint>();
    innerMap.set(inner, (innerMap.get(inner) ?? 0n) + amount);
    map.set(outer, innerMap);
  };
  const route = (
    month: number,
    id: string,
    routable: bigint,
    incoming: Array<[string, string, bigint]>
  ) => {
    let routedOut = 0n;
    if (routable <= 0n) return routedOut;
    for (const definition of routesBySource.get(id) ?? []) {
      const amount = (routable * BigInt(definition.percent)) / 100n;
      if (amount <= 0n) continue;
      routedOut += amount;
      const destination = idKey(definition.destination);
      addTo(routedTo, id, destination, amount);
      addTo(monthRoutedTo, `${month}:${id}`, destination, amount);
      incoming.push([destination, id, amount]);
    }
    return routedOut;
  };

  for (let month = 1; month <= input.closedMonths; month++) {
    if (!budgetMonths.has(month)) continue;
    const incoming: Array<[string, string, bigint]> = [];
    for (const id of categoriesById.keys()) {
      const surplus = plannedOf(month, id) - actualOf(month, id);
      if (plannedIds.has(id)) {
        const before = pool.get(id) ?? 0n;
        const refill = surplus > 0n && before < 0n ? (surplus < -before ? surplus : -before) : 0n;
        const routedOut = surplus > 0n ? route(month, id, surplus - refill, incoming) : 0n;
        const left = surplus > 0n && !keepsSurplus.get(id) ? surplus - refill - routedOut : 0n;
        if (left > 0n) {
          addTo(leftBudget, month, id, left);
          addCents(plannedLeft, id, left);
        }
        if (surplus > 0n) addCents(keptSurplus, id, surplus - routedOut - left);
        else if (surplus < 0n) addCents(overspent, id, -surplus);
        pool.set(id, before + surplus - routedOut - left);
        monthRouted.set(`${month}:${id}`, routedOut);
      } else {
        const routedOut = route(month, id, surplus, incoming);
        if (routedOut > 0n) monthRouted.set(`${month}:${id}`, routedOut);
        const left = surplus - routedOut;
        if (left !== 0n) addTo(leftBudget, month, id, left);
      }
    }
    for (const [destination, source, amount] of incoming) {
      pool.set(destination, (pool.get(destination) ?? 0n) + amount);
      addTo(received, destination, source, amount);
      const monthKey = `${month}:${destination}`;
      monthReceived.set(monthKey, (monthReceived.get(monthKey) ?? 0n) + amount);
      addTo(monthReceivedFrom, monthKey, source, amount);
    }
  }

  const movesOf = new Map<string, AnnualPlanAccount['moves']>();
  const movedIn = new Map<string, bigint>();
  const movedOut = new Map<string, bigint>();
  let movedOutOfBudget = 0n;
  for (const move of input.moves ?? []) {
    const source = idKey(move.source);
    const destination = move.destination === null ? null : idKey(move.destination);
    if (!plannedIds.has(source) || move.amount <= 0n) continue;
    if (destination !== null && (!plannedIds.has(destination) || destination === source)) continue;
    pool.set(source, (pool.get(source) ?? 0n) - move.amount);
    addCents(movedOut, source, move.amount);
    const sourceMoves = movesOf.get(source) ?? [];
    sourceMoves.push({
      move_id: move.id,
      category_id: move.destination,
      amount: -toEuros(move.amount),
      moved_timestamp: move.timestamp,
    });
    movesOf.set(source, sourceMoves);
    if (destination === null) {
      movedOutOfBudget += move.amount;
      continue;
    }
    pool.set(destination, (pool.get(destination) ?? 0n) + move.amount);
    addCents(movedIn, destination, move.amount);
    const destinationMoves = movesOf.get(destination) ?? [];
    destinationMoves.push({
      move_id: move.id,
      category_id: move.source,
      amount: toEuros(move.amount),
      moved_timestamp: move.timestamp,
    });
    movesOf.set(destination, destinationMoves);
  }

  const byCategory = (map?: Map<string, bigint>) =>
    [...(map?.entries() ?? [])]
      .map(([categoryId, amount]) => ({ category_id: BigInt(categoryId), amount: toEuros(amount) }))
      .sort((a, b) => b.amount - a.amount);

  const monthBp = toBasisPoints(input.monthFraction);
  const yearBp = toBasisPoints(input.yearFraction);
  const lastMonthToDate = input.currentMonth || input.closedMonths;

  const categories = plans.map((plan) => {
    const id = idKey(plan.categoryId);
    const category = categoriesById.get(id) as YearSummaryCategoryInput;
    const receivedTotal = [...(received.get(id)?.values() ?? [])].reduce(
      (sum, value) => sum + value,
      0n
    );
    const routedMap = routedTo.get(id) ?? new Map<string, bigint>();
    const routedOutTotal = [...routedMap.values()].reduce((sum, value) => sum + value, 0n);
    const closedPool = pool.get(id) ?? 0n;
    const thisMonthRemaining =
      input.currentMonth > 0 && budgetMonths.has(input.currentMonth)
        ? plannedOf(input.currentMonth, id) - actualOf(input.currentMonth, id)
        : 0n;
    const freeNow = closedPool + thisMonthRemaining;

    let plannedYear = 0n;
    let spentYtd = 0n;
    let expected = scale(plan.margin, yearBp);
    const months: AnnualPlanMonth[] = MONTHS.map((month) => {
      const hasBudget = budgetMonths.has(month);
      const isFuture = month > lastMonthToDate;
      const isEstimate = !hasBudget && isFuture;
      const planned = hasBudget
        ? plannedOf(month, id)
        : isEstimate
          ? (input.estimatePlanned.get(id) ?? 0n)
          : 0n;
      const actual = actualOf(month, id);
      plannedYear += planned;
      if (hasBudget && month <= lastMonthToDate) {
        spentYtd += actual;
        if (month <= input.closedMonths) expected += planned;
        else if (month === input.currentMonth) expected += scale(planned, monthBp);
      }
      return {
        month,
        has_budget: hasBudget,
        is_estimate: isEstimate,
        is_closed: month <= input.closedMonths,
        planned: toEuros(planned),
        actual: toEuros(actual),
        routed_out: toEuros(monthRouted.get(`${month}:${id}`) ?? 0n),
        received: toEuros(monthReceived.get(`${month}:${id}`) ?? 0n),
        routed_to: byCategory(monthRoutedTo.get(`${month}:${id}`)),
        received_from: byCategory(monthReceivedFrom.get(`${month}:${id}`)),
      };
    });
    const envelope =
      plan.margin +
      plannedYear +
      receivedTotal +
      (movedIn.get(id) ?? 0n) -
      (movedOut.get(id) ?? 0n);

    let pace: PaceStatus = 'none';
    if (input.currentMonth > 0 && input.currentMonth < 12) {
      if (freeNow < 0n) pace = 'red';
      else if (spentYtd > expected + (envelope * PACE_TOLERANCE_PERCENT) / 100n) pace = 'amber';
      else pace = 'green';
    }

    return {
      ...category,
      margin: toEuros(plan.margin),
      closed_pool: toEuros(closedPool),
      this_month_remaining: toEuros(thisMonthRemaining),
      free_now: toEuros(freeNow),
      envelope: toEuros(envelope),
      spent_ytd: toEuros(spentYtd),
      expected_to_date: toEuros(expected),
      received: toEuros(receivedTotal),
      routed_out: toEuros(routedOutTotal),
      pace,
      received_from: [...(received.get(id)?.entries() ?? [])].map(([source, amount]) => ({
        category_id: BigInt(source),
        amount: toEuros(amount),
      })),
      routed_to: [...routedMap.entries()].map(([destination, amount]) => ({
        category_id: BigInt(destination),
        amount: toEuros(amount),
      })),
      keep_surplus: keepsSurplus.get(id) !== false,
      account: {
        margin: toEuros(plan.margin),
        kept_surplus: toEuros(keptSurplus.get(id) ?? 0n),
        overspent: toEuros(overspent.get(id) ?? 0n),
        left_budget: toEuros(plannedLeft.get(id) ?? 0n),
        received: toEuros(receivedTotal),
        routed_out: toEuros(routedOutTotal),
        moves: movesOf.get(id) ?? [],
        this_month_remaining: toEuros(thisMonthRemaining),
        free_now: toEuros(freeNow),
      },
      months,
      _freeNowCents: freeNow,
    };
  });

  let routedTotal = 0n;
  for (const map of routedTo.values()) {
    for (const amount of map.values()) routedTotal += amount;
  }
  let leftTotal = 0n;
  const leftMonths: AnnualPlanLeftBudgetMonth[] = MONTHS.filter(
    (month) => month <= input.closedMonths && budgetMonths.has(month)
  ).map((month) => {
    const byCategory = leftBudget.get(month) ?? new Map<string, bigint>();
    const amount = [...byCategory.values()].reduce((sum, value) => sum + value, 0n);
    leftTotal += amount;
    return {
      month,
      amount: toEuros(amount),
      categories: [...byCategory.entries()]
        .sort(([, left], [, right]) => (right > left ? 1 : right < left ? -1 : 0))
        .map(([categoryId, value]) => ({
          category_id: BigInt(categoryId),
          amount: toEuros(value),
        })),
    };
  });

  const totals = categories.reduce(
    (result, category) => ({
      freeNow: result.freeNow + category._freeNowCents,
      watch: result.watch + (category.pace === 'amber' || category.pace === 'red' ? 1 : 0),
    }),
    { freeNow: 0n, watch: 0 }
  );

  return {
    categories: categories.map(({ _freeNowCents, ...category }) => category),
    left_budget: {
      total: toEuros(leftTotal + movedOutOfBudget),
      moved: toEuros(movedOutOfBudget),
      months: leftMonths,
    },
    totals: {
      free_now: toEuros(totals.freeNow),
      categories_to_watch: totals.watch,
      routed: toEuros(routedTotal),
    },
  };
};

/** Calendar position of `now` relative to `year`, in server local time like the rest of the budget code. */
export const getYearProgress = (year: number, now: Date) => {
  const lastMonthToDate = getLastMonthToDate(year, now);
  const isCurrentYear = now.getFullYear() === year;
  const currentMonth = isCurrentYear ? lastMonthToDate : 0;
  const closedMonths = isCurrentYear ? lastMonthToDate - 1 : lastMonthToDate;
  const fraction = (from: Date, to: Date) => {
    const value = (now.getTime() - from.getTime()) / (to.getTime() - from.getTime());
    return Math.min(Math.max(value, 0), 1);
  };
  const monthFraction = isCurrentYear
    ? fraction(new Date(year, currentMonth - 1, 1), new Date(year, currentMonth, 1))
    : 0;
  const yearFraction = fraction(new Date(year, 0, 1), new Date(year + 1, 0, 1));
  return { currentMonth, closedMonths, monthFraction, yearFraction };
};

const toBigIntId = (value: number | bigint) => BigInt(value);

/** Two transactions locked the same row at once and the database refused the second's read. */
// biome-ignore lint/suspicious/noExplicitAny: Prisma and driver adapter errors are untyped
const isWriteConflict = (err: any) =>
  err?.code === 'P2034' ||
  err?.meta?.driverAdapterError?.cause?.kind === 'TransactionWriteConflict' ||
  String(err?.meta?.driverAdapterError?.message).includes('TransactionWriteConflict');

const versionConflict = () =>
  new APIError(
    409,
    'The annual plan was changed somewhere else. Reload it and try again.',
    'ANNUAL_PLAN_VERSION_CONFLICT'
  );

/** How many times an edit of the plan is tried when other saves of the year keep landing first. */
const EDIT_ATTEMPTS = 3;

export type NewAnnualPlanMove = {
  source_category_id: number;
  /** Null takes the money out of the plan. */
  destination_category_id: number | null;
  amount: number;
  moved_timestamp: number;
};

class AnnualPlanService {
  /** Configuration saved for `year`, or the one of the most recent earlier year when `year` has none. */
  static async getConfig(
    userId: bigint,
    year: number,
    dbClient = prisma
  ): Promise<AnnualPlanConfig> {
    const [ownYear, previousYear] = await Promise.all([
      dbClient.annual_plan_years.findUnique({
        where: { users_user_id_year: { users_user_id: userId, year } },
      }),
      dbClient.annual_plan_years.findFirst({
        where: { users_user_id: userId, year: { lt: year } },
        orderBy: { year: 'desc' },
      }),
    ]);
    const sourceYear = ownYear ? year : (previousYear?.year ?? null);
    const [plans, routes, moves] =
      sourceYear === null
        ? [[], [], []]
        : await Promise.all([
            dbClient.category_annual_plans.findMany({
              where: { users_user_id: userId, year: sourceYear },
              orderBy: { categories_category_id: 'asc' },
            }),
            dbClient.category_surplus_routes.findMany({
              where: { users_user_id: userId, year: sourceYear },
              orderBy: [{ source_category_id: 'asc' }, { sort_order: 'asc' }],
            }),
            // Moves belong to the year they were made in
            ownYear
              ? dbClient.annual_plan_moves.findMany({
                  where: { users_user_id: userId, year },
                  orderBy: [{ moved_timestamp: 'asc' }, { move_id: 'asc' }],
                })
              : Promise.resolve([]),
          ]);
    return {
      year,
      version: ownYear?.version ?? 0,
      inherited: !ownYear && sourceYear !== null,
      inherited_from_year: ownYear ? null : sourceYear,
      plans: plans.map((plan) => ({
        category_id: plan.categories_category_id,
        margin: toEuros(plan.margin_amount),
        keep_surplus: plan.keep_surplus,
      })),
      // Rows without a destination come from an earlier draft of this feature and are ignored.
      routes: routes.flatMap((route) =>
        route.destination_category_id === null
          ? []
          : [
              {
                source_category_id: route.source_category_id,
                destination_category_id: route.destination_category_id,
                percent: route.percent,
              },
            ]
      ),
      moves: moves.map((move) => ({
        move_id: move.move_id,
        source_category_id: move.source_category_id,
        destination_category_id: move.destination_category_id,
        amount: toEuros(move.amount),
        moved_timestamp: Number(move.moved_timestamp),
      })),
    };
  }

  static async saveConfig(
    userId: bigint,
    year: number,
    input: AnnualPlanConfigInput,
    dbClient = undefined
  ): Promise<AnnualPlanConfig> {
    await performDatabaseRequest(async (db) => {
      await db.$executeRaw`
        INSERT IGNORE INTO annual_plan_years (users_user_id, year, version, updated_timestamp)
        VALUES (${userId}, ${year}, 0, 0)`;
      const locked = await db.$queryRaw<Array<{ version: number }>>`
        SELECT version FROM annual_plan_years
        WHERE users_user_id = ${userId} AND year = ${year}
        FOR UPDATE`;
      const currentVersion = Number(locked[0]?.version ?? 0);
      if (currentVersion !== input.version) throw versionConflict();

      const savedPlans = await db.category_annual_plans.findMany({
        where: { users_user_id: userId, year },
        select: { categories_category_id: true, keep_surplus: true },
      });
      const savedKeep = new Map(
        savedPlans.map((plan) => [plan.categories_category_id.toString(), plan.keep_surplus])
      );
      const plans = input.plans.map((plan) => {
        let margin: bigint;
        try {
          margin = moneyInCents(plan.margin);
        } catch {
          throw APIError.badRequest(
            'Margins must be nonnegative amounts with at most two decimals.'
          );
        }
        const categoryId = toBigIntId(plan.category_id);
        const keepSurplus = plan.keep_surplus ?? savedKeep.get(categoryId.toString()) ?? true;
        return { categoryId, margin, keepSurplus };
      });
      const routes = input.routes.map((route) => ({
        source: toBigIntId(route.source_category_id),
        destination: toBigIntId(route.destination_category_id),
        percent: route.percent,
      }));

      const moves =
        input.moves === undefined
          ? undefined
          : input.moves.map((move) => {
              let amount: bigint;
              try {
                amount = moneyInCents(move.amount);
              } catch {
                amount = 0n;
              }
              if (amount <= 0n) {
                throw APIError.badRequest(
                  'Moves must be positive amounts with at most two decimals.'
                );
              }
              return {
                source: toBigIntId(move.source_category_id),
                destination:
                  move.destination_category_id === null
                    ? null
                    : toBigIntId(move.destination_category_id),
                amount,
                timestamp: BigInt(move.moved_timestamp ?? DateTimeUtils.getCurrentUnixTimestamp()),
              };
            });

      const plannedIds = new Set(plans.map((plan) => plan.categoryId.toString()));
      if (plannedIds.size !== plans.length) {
        throw APIError.badRequest('Each category can only have one margin per year.');
      }
      for (const move of moves ?? []) {
        const source = move.source.toString();
        const destination = move.destination === null ? null : move.destination.toString();
        if (!plannedIds.has(source) || (destination !== null && !plannedIds.has(destination))) {
          throw APIError.badRequest(
            'Money can only be moved between categories with annual planning.'
          );
        }
        if (source === destination) {
          throw APIError.badRequest('A category cannot move money to itself.');
        }
      }
      const referencedIds = new Set([
        ...plannedIds,
        ...routes.flatMap((route) => [route.source, route.destination]).map(String),
      ]);
      const validCategories = referencedIds.size
        ? await db.categories.findMany({
            where: {
              users_user_id: userId,
              category_id: { in: [...referencedIds].map((id) => BigInt(id)) },
              status: MYFIN.CATEGORY_STATUS.ACTIVE,
              exclude_from_budgets: 0,
            },
            select: { category_id: true },
          })
        : [];
      if (validCategories.length !== referencedIds.size) {
        throw APIError.badRequest(
          'Annual planning only works with your active categories that are not excluded from budgets.'
        );
      }

      const percentBySource = new Map<string, number>();
      const seenRoutes = new Set<string>();
      for (const route of routes) {
        const source = route.source.toString();
        const destination = idKey(route.destination);
        if (!plannedIds.has(destination)) {
          throw APIError.badRequest(
            'A category needs annual planning before it can receive surplus.'
          );
        }
        if (source === destination) {
          throw APIError.badRequest('A category cannot send its surplus to itself.');
        }
        const routeKey = `${source}>${destination}`;
        if (seenRoutes.has(routeKey)) {
          throw APIError.badRequest('Each destination can only appear once per category.');
        }
        seenRoutes.add(routeKey);
        const total = (percentBySource.get(source) ?? 0) + route.percent;
        if (total > 100) {
          throw APIError.badRequest('A category cannot send more than 100% of its surplus.');
        }
        percentBySource.set(source, total);
      }

      if (moves === undefined) {
        // Older clients do not send moves: drop only the ones that no longer fit the new plans
        await db.annual_plan_moves.deleteMany({
          where: {
            users_user_id: userId,
            year,
            OR: [
              { source_category_id: { notIn: plans.map((plan) => plan.categoryId) } },
              { destination_category_id: { notIn: plans.map((plan) => plan.categoryId) } },
            ],
          },
        });
      } else {
        await db.annual_plan_moves.deleteMany({ where: { users_user_id: userId, year } });
        if (moves.length) {
          await db.annual_plan_moves.createMany({
            data: moves.map((move) => ({
              users_user_id: userId,
              year,
              source_category_id: move.source,
              destination_category_id: move.destination,
              amount: move.amount,
              moved_timestamp: move.timestamp,
            })),
          });
        }
      }
      await db.category_surplus_routes.deleteMany({ where: { users_user_id: userId, year } });
      await db.category_annual_plans.deleteMany({ where: { users_user_id: userId, year } });
      if (plans.length) {
        await db.category_annual_plans.createMany({
          data: plans.map((plan) => ({
            users_user_id: userId,
            categories_category_id: plan.categoryId,
            year,
            margin_amount: plan.margin,
            keep_surplus: plan.keepSurplus,
          })),
        });
      }
      if (routes.length) {
        await db.category_surplus_routes.createMany({
          data: routes.map((route, index) => ({
            users_user_id: userId,
            year,
            source_category_id: route.source,
            destination_category_id: route.destination,
            percent: route.percent,
            sort_order: index,
          })),
        });
      }
      await db.annual_plan_years.update({
        where: { users_user_id_year: { users_user_id: userId, year } },
        data: {
          version: currentVersion + 1,
          updated_timestamp: BigInt(DateTimeUtils.getCurrentUnixTimestamp()),
        },
      });
    }, dbClient).catch((err) => {
      // Two saves of the same year at once: the database refuses the second one's locked read
      // ("record has changed"), which means the same as a version conflict
      if (isWriteConflict(err)) throw versionConflict();
      throw err;
    });
    return AnnualPlanService.getConfig(userId, year);
  }

  /**
   * Changes one item of the year's plan and saves everything else as it was. `edit` changes
   * `current` in place and may refuse by throwing; its result is returned.
   *
   * The year's row is locked first, the same lock every save of the year takes, so no other save
   * can land between reading the plan and saving it. A year without a plan of its own shows the
   * latest earlier year's margins and routes. Taking the lock creates the year's row, which would
   * hide them, so a new year (version 0) first saves the earlier year's margins and routes as its
   * own, as the web app does on its first save.
   */
  private static async editYear<T>(
    userId: bigint,
    year: number,
    edit: (current: AnnualPlanConfig, tx: Prisma.TransactionClient) => T | Promise<T>
  ) {
    const run = () =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT IGNORE INTO annual_plan_years (users_user_id, year, version, updated_timestamp)
          VALUES (${userId}, ${year}, 0, 0)`;
        const locked = await tx.$queryRaw<Array<{ version: number }>>`
          SELECT version FROM annual_plan_years
          WHERE users_user_id = ${userId} AND year = ${year}
          FOR UPDATE`;
        let inheritedFrom: number | null = null;
        if (Number(locked[0]?.version ?? 0) === 0) {
          const earlier = await tx.annual_plan_years.findFirst({
            where: { users_user_id: userId, year: { lt: year } },
            orderBy: { year: 'desc' },
          });
          if (earlier) {
            const inherited = await AnnualPlanService.getConfig(userId, earlier.year, tx as never);
            await AnnualPlanService.saveConfig(
              userId,
              year,
              { version: 0, plans: inherited.plans, routes: inherited.routes, moves: [] },
              tx as never
            );
            inheritedFrom = earlier.year;
          }
        }
        const current = await AnnualPlanService.getConfig(userId, year, tx as never);
        const result = await edit(current, tx);
        await AnnualPlanService.saveConfig(userId, year, current, tx as never);
        return { result, inheritedFrom };
      });
    // When someone saves the year at the same moment, the database refuses the later locked read.
    // Trying again starts from their saved changes.
    for (let attempt = 1; ; attempt++) {
      try {
        const outcome = await run();
        return { ...outcome, config: await AnnualPlanService.getConfig(userId, year) };
      } catch (err) {
        if (!isWriteConflict(err)) throw err;
        if (attempt >= EDIT_ATTEMPTS) throw versionConflict();
      }
    }
  }

  /**
   * Sets one category's yearly margin and/or whether it keeps its surplus, adding it to the plan
   * if needed (a margin is required then). Returns the category's previous values, if it had any.
   */
  static async setCategoryPlan(
    userId: bigint,
    year: number,
    categoryId: number,
    change: { margin?: number; keepSurplus?: boolean }
  ) {
    return AnnualPlanService.editYear(userId, year, (current) => {
      const plan = current.plans.find((p) => Number(p.category_id) === categoryId);
      const previous = plan ? { margin: plan.margin, keep_surplus: plan.keep_surplus } : null;
      if (plan) {
        plan.margin = change.margin ?? plan.margin;
        plan.keep_surplus = change.keepSurplus ?? plan.keep_surplus;
      } else if (change.margin === undefined) {
        throw APIError.badRequest(
          `Category ${categoryId} is not in the ${year} plan yet; give it a margin to add it.`
        );
      } else {
        current.plans.push({
          category_id: BigInt(categoryId),
          margin: change.margin,
          keep_surplus: change.keepSurplus ?? true,
        });
      }
      return previous;
    });
  }

  /**
   * Adds, changes or (with percent 0) removes the surplus route from `source` to `destination`.
   * Returns the route's previous percent, or null when it is new.
   */
  static async setSurplusRoute(
    userId: bigint,
    year: number,
    source: number,
    destination: number,
    percent: number
  ) {
    return AnnualPlanService.editYear(userId, year, (current) => {
      const index = current.routes.findIndex(
        (route) =>
          Number(route.source_category_id) === source &&
          Number(route.destination_category_id) === destination
      );
      const previous = index >= 0 ? current.routes[index].percent : null;
      if (index < 0 && percent === 0) {
        throw APIError.badRequest(
          `There is no route from category ${source} to category ${destination} in ${year}.`
        );
      }
      if (percent === 0) current.routes.splice(index, 1);
      else if (index >= 0) current.routes[index].percent = percent;
      else {
        current.routes.push({
          source_category_id: BigInt(source),
          destination_category_id: BigInt(destination),
          percent,
        });
      }
      return previous;
    });
  }

  /**
   * Adds one move, if the source category has that much money available (free_now). The check
   * runs under the year's lock, so no other save of the plan lands between it and the save.
   * Budgets and transactions aren't part of that lock: an expense added at the same moment
   * changes the balance just as it would a second after the move.
   */
  static async addMove(userId: bigint, year: number, move: NewAnnualPlanMove) {
    const { result: available, config } = await AnnualPlanService.editYear(
      userId,
      year,
      async (current, tx) => {
        const overview = await AnnualPlanService.getOverview(userId, year, new Date(), tx as never);
        if (!overview.enabled) throw APIError.badRequest('The Year planner is turned off.');
        const source = overview.categories.find(
          (cat) => Number(cat.category_id) === move.source_category_id
        );
        if (!source) {
          throw APIError.badRequest(
            `Category ${move.source_category_id} has no yearly margin in ${year}.`
          );
        }
        const free = Math.round(source.free_now * 100) / 100;
        if (move.amount > free + 0.0001) {
          throw APIError.badRequest(
            `Category ${move.source_category_id} only has ${free} available in ${year}; nothing was moved.`
          );
        }
        current.moves.push({
          move_id: 0n, // saving gives it its id
          source_category_id: BigInt(move.source_category_id),
          destination_category_id:
            move.destination_category_id === null ? null : BigInt(move.destination_category_id),
          amount: move.amount,
          moved_timestamp: move.moved_timestamp,
        });
        return free;
      }
    );
    const saved = config.moves
      .filter(
        (m) =>
          Number(m.source_category_id) === move.source_category_id &&
          (m.destination_category_id === null ? null : Number(m.destination_category_id)) ===
            move.destination_category_id &&
          m.moved_timestamp === move.moved_timestamp
      )
      .sort((a, b) => Number(b.move_id - a.move_id))[0];
    return { config, move: saved, available };
  }

  static async getOverview(
    userId: bigint,
    year: number,
    now: Date = new Date(),
    dbClient = prisma
  ): Promise<AnnualPlanOverview | { enabled: false; year: number }> {
    const user = await dbClient.users.findUnique({
      where: { user_id: userId },
      select: { annual_planning_enabled: true },
    });
    if (!user?.annual_planning_enabled) return { enabled: false, year };

    const [config, amounts, latestBudget] = await Promise.all([
      AnnualPlanService.getConfig(userId, year, dbClient),
      loadYearAmounts(userId, year, dbClient),
      dbClient.budgets.findFirst({
        where: { users_user_id: userId, year: { lte: year } },
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        select: {
          budgets_has_categories: {
            select: { categories_category_id: true, planned_amount_debit: true },
          },
        },
      }),
    ]);
    const { planned, actual } = getMonthlyCents(amounts);
    const progress = getYearProgress(year, now);
    const result = computeAnnualPlan({
      year,
      ...progress,
      categories: amounts.categories.filter((category) => !category.exclude_from_budgets),
      budgetMonths: amounts.budgetMonths,
      planned,
      actual,
      estimatePlanned: new Map(
        (latestBudget?.budgets_has_categories ?? []).map((row) => [
          row.categories_category_id.toString(),
          row.planned_amount_debit,
        ])
      ),
      plans: config.plans.map((plan) => ({
        categoryId: plan.category_id,
        margin: moneyInCents(plan.margin.toFixed(2)),
        keepSurplus: plan.keep_surplus,
      })),
      moves: config.moves.map((move) => ({
        id: move.move_id,
        source: move.source_category_id,
        destination: move.destination_category_id,
        amount: moneyInCents(move.amount.toFixed(2)),
        timestamp: move.moved_timestamp,
      })),
      routes: config.routes.map((route) => ({
        source: route.source_category_id,
        destination: route.destination_category_id,
        percent: route.percent,
      })),
    });

    return {
      enabled: true,
      year,
      current_month: progress.currentMonth,
      closed_months: progress.closedMonths,
      year_fraction: Number(progress.yearFraction.toFixed(4)),
      inherited: config.inherited,
      ...result,
    };
  }
}

export default AnnualPlanService;
