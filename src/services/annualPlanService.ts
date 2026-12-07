import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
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
  plans: Array<{ category_id: bigint; margin: number }>;
  routes: Array<{
    source_category_id: bigint;
    destination_category_id: bigint | null;
    percent: number;
  }>;
};

export type AnnualPlanConfigInput = {
  version: number;
  plans: Array<{ category_id: number | bigint; margin: number | string }>;
  routes: Array<{
    source_category_id: number | bigint;
    destination_category_id: number | bigint | null;
    percent: number;
  }>;
};

type PlanCents = { categoryId: bigint; margin: bigint };
type RouteDef = { source: bigint; destination: bigint | null; percent: number };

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
  /**
   * Categories excluded from budgets that can receive surplus. Money sent to them leaves the budget,
   * like Savings, but is tracked under the category so it can be allocated there later.
   */
  setAsideCategories?: YearSummaryCategoryInput[];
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
  routed_to_savings: number;
  pace: PaceStatus;
  received_from: Array<{ category_id: bigint; amount: number }>;
  routed_to: Array<{ category_id: bigint | null; amount: number }>;
  months: AnnualPlanMonth[];
};

export type AnnualPlanSetAside = {
  /** Null for money set aside outside the budget without a category. */
  category_id: bigint | null;
  name: string | null;
  color_gradient: string | null;
  icon_key: string | null;
  amount: number;
  from: Array<{ category_id: bigint; amount: number }>;
  months: Array<{ month: number; amount: number }>;
};

export type AnnualPlanOverview = {
  enabled: true;
  year: number;
  current_month: number;
  closed_months: number;
  year_fraction: number;
  inherited: boolean;
  categories: AnnualPlanCategory[];
  set_aside: AnnualPlanSetAside[];
  totals: {
    free_now: number;
    categories_to_watch: number;
    routed: number;
    set_aside_to_savings: number;
  };
};

const toEuros = (cents: bigint) => ConvertUtils.convertBigIntegerToFloat(cents);
const idKey = (id: bigint | null) => (id === null ? 'savings' : id.toString());
/** Rounds a fraction to basis points so BigInt math stays exact. */
const toBasisPoints = (fraction: number) =>
  BigInt(Math.round(Math.min(Math.max(fraction, 0), 1) * 10_000));
const scale = (cents: bigint, basisPoints: bigint) => (cents * basisPoints) / 10_000n;

/**
 * Pure computation of the annual planning pools.
 *
 * For each closed month that has a budget, in calendar order:
 * - surplus = planned - actual (negative when overspent), added to the category's pool;
 * - a positive surplus first refills the category's own pool back to zero if it was negative,
 *   and only the rest is split by the category's routes (floor to the cent, leftovers stay);
 * - routed amounts reach the destinations after every source of that month was processed,
 *   and money received is never routed again, so there are no chains or cycles.
 */
export const computeAnnualPlan = (input: AnnualPlanComputationInput) => {
  const budgetMonths = new Set(input.budgetMonths);
  const categoriesById = new Map(
    input.categories.map((category) => [idKey(category.category_id), category])
  );
  const plans = input.plans.filter((plan) => categoriesById.has(idKey(plan.categoryId)));
  const plannedIds = new Set(plans.map((plan) => idKey(plan.categoryId)));
  const setAsideById = new Map(
    (input.setAsideCategories ?? [])
      .filter((category) => !plannedIds.has(idKey(category.category_id)))
      .map((category) => [idKey(category.category_id), category])
  );
  const routesBySource = new Map<string, RouteDef[]>();
  for (const route of input.routes) {
    if (!plannedIds.has(idKey(route.source))) continue;
    if (
      route.destination !== null &&
      !plannedIds.has(idKey(route.destination)) &&
      !setAsideById.has(idKey(route.destination))
    ) {
      continue;
    }
    if (route.destination !== null && route.destination === route.source) continue;
    const list = routesBySource.get(idKey(route.source)) ?? [];
    list.push(route);
    routesBySource.set(idKey(route.source), list);
  }

  const pool = new Map(plans.map((plan) => [idKey(plan.categoryId), plan.margin]));
  const received = new Map<string, Map<string, bigint>>();
  const routedTo = new Map<string, Map<string, bigint>>();
  const monthRouted = new Map<string, bigint>();
  const monthReceived = new Map<string, bigint>();
  /** Money that left the budget, per destination ('savings' or a set-aside category), source and month. */
  const setAsideFrom = new Map<string, Map<string, bigint>>();
  const setAsideMonths = new Map<string, Map<string, bigint>>();
  const plannedOf = (month: number, id: string) =>
    budgetMonths.has(month) ? (input.planned.get(`${month}:${id}`) ?? 0n) : 0n;
  const actualOf = (month: number, id: string) => input.actual.get(`${month}:${id}`) ?? 0n;
  const addTo = (
    map: Map<string, Map<string, bigint>>,
    outer: string,
    inner: string,
    amount: bigint
  ) => {
    const innerMap = map.get(outer) ?? new Map<string, bigint>();
    innerMap.set(inner, (innerMap.get(inner) ?? 0n) + amount);
    map.set(outer, innerMap);
  };

  for (let month = 1; month <= input.closedMonths; month++) {
    if (!budgetMonths.has(month)) continue;
    const incoming: Array<{ destination: string; source: string; amount: bigint }> = [];
    for (const plan of plans) {
      const id = idKey(plan.categoryId);
      const before = pool.get(id) ?? 0n;
      const surplus = plannedOf(month, id) - actualOf(month, id);
      let routedOut = 0n;
      const routes = routesBySource.get(id) ?? [];
      if (surplus > 0n && routes.length > 0) {
        const refill = before < 0n ? (surplus < -before ? surplus : -before) : 0n;
        const routable = surplus - refill;
        for (const route of routes) {
          const amount = (routable * BigInt(route.percent)) / 100n;
          if (amount <= 0n) continue;
          routedOut += amount;
          const destination = idKey(route.destination);
          addTo(routedTo, id, destination, amount);
          if (plannedIds.has(destination)) {
            incoming.push({ destination, source: id, amount });
          } else {
            addTo(setAsideFrom, destination, id, amount);
            addTo(setAsideMonths, destination, String(month), amount);
          }
        }
      }
      pool.set(id, before + surplus - routedOut);
      monthRouted.set(`${month}:${id}`, routedOut);
    }
    for (const transfer of incoming) {
      pool.set(transfer.destination, (pool.get(transfer.destination) ?? 0n) + transfer.amount);
      addTo(received, transfer.destination, transfer.source, transfer.amount);
      const monthKey = `${month}:${transfer.destination}`;
      monthReceived.set(monthKey, (monthReceived.get(monthKey) ?? 0n) + transfer.amount);
    }
  }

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
      };
    });
    const envelope = plan.margin + plannedYear + receivedTotal;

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
      routed_to_savings: toEuros(routedMap.get('savings') ?? 0n),
      pace,
      received_from: [...(received.get(id)?.entries() ?? [])].map(([source, amount]) => ({
        category_id: BigInt(source),
        amount: toEuros(amount),
      })),
      routed_to: [...routedMap.entries()].map(([destination, amount]) => ({
        category_id: destination === 'savings' ? null : BigInt(destination),
        amount: toEuros(amount),
      })),
      months,
      _freeNowCents: freeNow,
      _routedCents: routedOutTotal,
      _savingsCents: [...routedMap.entries()]
        .filter(([destination]) => !plannedIds.has(destination))
        .reduce((sum, [, amount]) => sum + amount, 0n),
    };
  });

  // Every destination outside the budget that has a route, even before any money reached it.
  const setAsideKeys = new Set<string>();
  for (const routes of routesBySource.values()) {
    for (const route of routes) {
      const destination = idKey(route.destination);
      if (!plannedIds.has(destination)) setAsideKeys.add(destination);
    }
  }
  const setAside: AnnualPlanSetAside[] = [...setAsideKeys].map((key) => {
    const category = setAsideById.get(key);
    const from = setAsideFrom.get(key) ?? new Map<string, bigint>();
    const byMonth = setAsideMonths.get(key) ?? new Map<string, bigint>();
    const total = [...from.values()].reduce((sum, value) => sum + value, 0n);
    return {
      category_id: category ? category.category_id : null,
      name: category ? category.name : null,
      color_gradient: category ? category.color_gradient : null,
      icon_key: category ? category.icon_key : null,
      amount: toEuros(total),
      from: [...from.entries()].map(([source, amount]) => ({
        category_id: BigInt(source),
        amount: toEuros(amount),
      })),
      months: MONTHS.map((month) => ({
        month,
        amount: toEuros(byMonth.get(String(month)) ?? 0n),
      })),
    };
  });

  const totals = categories.reduce(
    (result, category) => ({
      freeNow: result.freeNow + category._freeNowCents,
      watch: result.watch + (category.pace === 'amber' || category.pace === 'red' ? 1 : 0),
      routed: result.routed + category._routedCents,
      savings: result.savings + category._savingsCents,
    }),
    { freeNow: 0n, watch: 0, routed: 0n, savings: 0n }
  );

  return {
    categories: categories.map(
      ({ _freeNowCents, _routedCents, _savingsCents, ...category }) => category
    ),
    set_aside: setAside,
    totals: {
      free_now: toEuros(totals.freeNow),
      categories_to_watch: totals.watch,
      routed: toEuros(totals.routed),
      set_aside_to_savings: toEuros(totals.savings),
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
    const [plans, routes] =
      sourceYear === null
        ? [[], []]
        : await Promise.all([
            dbClient.category_annual_plans.findMany({
              where: { users_user_id: userId, year: sourceYear },
              orderBy: { categories_category_id: 'asc' },
            }),
            dbClient.category_surplus_routes.findMany({
              where: { users_user_id: userId, year: sourceYear },
              orderBy: [{ source_category_id: 'asc' }, { sort_order: 'asc' }],
            }),
          ]);
    return {
      year,
      version: ownYear?.version ?? 0,
      inherited: !ownYear && sourceYear !== null,
      inherited_from_year: ownYear ? null : sourceYear,
      plans: plans.map((plan) => ({
        category_id: plan.categories_category_id,
        margin: toEuros(plan.margin_amount),
      })),
      routes: routes.map((route) => ({
        source_category_id: route.source_category_id,
        destination_category_id: route.destination_category_id,
        percent: route.percent,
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
      if (currentVersion !== input.version) {
        throw new APIError(
          409,
          'The annual plan was changed somewhere else. Reload it and try again.',
          'ANNUAL_PLAN_VERSION_CONFLICT'
        );
      }

      const plans = input.plans.map((plan) => {
        let margin: bigint;
        try {
          margin = moneyInCents(plan.margin);
        } catch {
          throw APIError.badRequest(
            'Margins must be nonnegative amounts with at most two decimals.'
          );
        }
        return { categoryId: toBigIntId(plan.category_id), margin };
      });
      const routes = input.routes.map((route) => ({
        source: toBigIntId(route.source_category_id),
        destination:
          route.destination_category_id === null ? null : toBigIntId(route.destination_category_id),
        percent: route.percent,
      }));

      const plannedIds = new Set(plans.map((plan) => plan.categoryId.toString()));
      if (plannedIds.size !== plans.length) {
        throw APIError.badRequest('Each category can only have one margin per year.');
      }
      const referencedIds = new Set([
        ...plannedIds,
        ...routes
          .flatMap((route) => [route.source, route.destination])
          .filter((id) => id !== null)
          .map(String),
      ]);
      const activeCategories = referencedIds.size
        ? await db.categories.findMany({
            where: {
              users_user_id: userId,
              category_id: { in: [...referencedIds].map((id) => BigInt(id)) },
              status: MYFIN.CATEGORY_STATUS.ACTIVE,
            },
            select: { category_id: true, exclude_from_budgets: true },
          })
        : [];
      if (activeCategories.length !== referencedIds.size) {
        throw APIError.badRequest('Annual planning only works with your active categories.');
      }
      const excludedIds = new Set(
        activeCategories
          .filter((category) => Number(category.exclude_from_budgets) === 1)
          .map((category) => category.category_id.toString())
      );
      if ([...plannedIds].some((id) => excludedIds.has(id))) {
        throw APIError.badRequest(
          'Categories excluded from budgets cannot have a yearly margin; they can only receive surplus.'
        );
      }

      const percentBySource = new Map<string, number>();
      const seenRoutes = new Set<string>();
      for (const route of routes) {
        const source = route.source.toString();
        const destination = idKey(route.destination);
        if (!plannedIds.has(source)) {
          throw APIError.badRequest(
            'A category needs annual planning before it can send its surplus.'
          );
        }
        if (
          route.destination !== null &&
          !plannedIds.has(destination) &&
          !excludedIds.has(destination)
        ) {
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

      await db.category_surplus_routes.deleteMany({ where: { users_user_id: userId, year } });
      await db.category_annual_plans.deleteMany({ where: { users_user_id: userId, year } });
      if (plans.length) {
        await db.category_annual_plans.createMany({
          data: plans.map((plan) => ({
            users_user_id: userId,
            categories_category_id: plan.categoryId,
            year,
            margin_amount: plan.margin,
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
    }, dbClient);
    return AnnualPlanService.getConfig(userId, year);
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
    const destinationIds = config.routes
      .map((route) => route.destination_category_id)
      .filter((id): id is bigint => id !== null);
    const setAsideCategories = destinationIds.length
      ? await dbClient.categories.findMany({
          where: {
            users_user_id: userId,
            category_id: { in: destinationIds },
            status: MYFIN.CATEGORY_STATUS.ACTIVE,
            exclude_from_budgets: 1,
          },
          select: {
            category_id: true,
            name: true,
            type: true,
            color_gradient: true,
            icon_key: true,
            exclude_from_budgets: true,
          },
        })
      : [];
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
      })),
      routes: config.routes.map((route) => ({
        source: route.source_category_id,
        destination: route.destination_category_id,
        percent: route.percent,
      })),
      setAsideCategories: setAsideCategories.map((category) => ({
        ...category,
        type: String(category.type),
        icon_key: category.icon_key ?? 'category',
        exclude_from_budgets: Number(category.exclude_from_budgets),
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
