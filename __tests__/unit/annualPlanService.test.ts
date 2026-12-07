import { describe, expect, test } from 'vitest';
import {
  type AnnualPlanComputationInput,
  computeAnnualPlan,
  getYearProgress,
} from '../../src/services/annualPlanService.js';

const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const cents = (euros: number) => BigInt(Math.round(euros * 100));

const category = (id: number, name: string) => ({
  category_id: BigInt(id),
  name,
  type: 'E',
  color_gradient: null,
  icon_key: 'category',
  exclude_from_budgets: 0,
});

const amounts = (rows: Array<[number, number, number]>) =>
  new Map(rows.map(([month, id, euros]) => [`${month}:${id}`, cents(euros)]));

const everyMonth = (id: number, euros: number): Array<[number, number, number]> =>
  ALL_MONTHS.map((month) => [month, id, euros]);

const monthly = (id: number, values: number[]): Array<[number, number, number]> =>
  values.map((euros, index) => [index + 1, id, euros]);

const baseInput = (overrides: Partial<AnnualPlanComputationInput>): AnnualPlanComputationInput => ({
  year: 2027,
  closedMonths: 4,
  currentMonth: 5,
  monthFraction: 0.5,
  yearFraction: 0.375,
  categories: [],
  budgetMonths: ALL_MONTHS,
  planned: new Map(),
  actual: new Map(),
  estimatePlanned: new Map(),
  plans: [],
  routes: [],
  ...overrides,
});

const byName = (result: ReturnType<typeof computeAnnualPlan>) =>
  Object.fromEntries(result.categories.map((item) => [item.name, item]));

describe('computeAnnualPlan', () => {
  test('matches the reference example from the brief', () => {
    const result = computeAnnualPlan(
      baseInput({
        categories: [
          category(1, 'Diversos Xana'),
          category(2, 'Entretenimento'),
          category(3, 'Diversos Tony'),
          category(4, 'Compras Domesticas'),
        ],
        planned: amounts([
          ...everyMonth(1, 100),
          ...everyMonth(2, 100),
          ...everyMonth(3, 40),
          ...everyMonth(4, 500),
        ]),
        actual: amounts([
          ...monthly(1, [20, 600, 120, 100, 42]),
          ...monthly(2, [95, 95, 95, 95, 64]),
          ...monthly(3, [30, 40, 30, 30, 11]),
          ...monthly(4, [380, 380, 380, 380, 200]),
        ]),
        plans: [
          { categoryId: 1n, margin: cents(800) },
          { categoryId: 2n, margin: cents(600) },
          { categoryId: 3n, margin: cents(600) },
        ],
        // Compras Domesticas has no yearly margin: it only sends half of its leftovers.
        routes: [{ source: 4n, destination: 2n, percent: 50 }],
      })
    );
    const categories = byName(result);

    expect(categories['Diversos Xana']).toMatchObject({
      closed_pool: 360,
      this_month_remaining: 58,
      free_now: 418,
      envelope: 2000,
      spent_ytd: 882,
      expected_to_date: 750,
      pace: 'amber',
    });
    expect(categories.Entretenimento).toMatchObject({
      received: 240,
      closed_pool: 860,
      free_now: 896,
      envelope: 2040,
      spent_ytd: 444,
      pace: 'green',
      received_from: [{ category_id: 4n, amount: 240 }],
    });
    expect(categories['Diversos Tony']).toMatchObject({
      closed_pool: 630,
      free_now: 659,
      envelope: 1080,
      spent_ytd: 141,
      pace: 'green',
    });
    expect(categories['Compras Domesticas']).toBeUndefined();
    expect(result.left_budget.total).toBe(240);
    expect(result.left_budget.months).toEqual(
      [1, 2, 3, 4].map((month) => ({
        month,
        amount: 60,
        categories: [{ category_id: 4n, amount: 60 }],
      }))
    );
    expect(result.totals).toMatchObject({ routed: 240, categories_to_watch: 1 });
  });

  test('a good month first refills the source pool, and only the rest is routed', () => {
    const result = computeAnnualPlan(
      baseInput({
        categories: [category(1, 'Source'), category(2, 'Destination')],
        planned: amounts([...everyMonth(1, 100), ...everyMonth(2, 0)]),
        actual: amounts(monthly(1, [150, 20, 0, 100])),
        plans: [
          { categoryId: 1n, margin: 0n },
          { categoryId: 2n, margin: 0n },
        ],
        routes: [{ source: 1n, destination: 2n, percent: 100 }],
      })
    );
    const categories = byName(result);
    expect(categories.Source.months.slice(0, 4).map((month) => month.routed_out)).toEqual([
      0, 30, 100, 0,
    ]);
    expect(categories.Source.closed_pool).toBe(0);
    expect(categories.Destination.closed_pool).toBe(130);
  });

  test('money received is never routed again', () => {
    const result = computeAnnualPlan(
      baseInput({
        closedMonths: 1,
        currentMonth: 2,
        categories: [category(1, 'A'), category(2, 'B')],
        planned: amounts([
          [1, 1, 100],
          [1, 2, 50],
        ]),
        actual: amounts([[1, 2, 50]]),
        plans: [
          { categoryId: 1n, margin: 0n },
          { categoryId: 2n, margin: 0n },
        ],
        routes: [
          { source: 1n, destination: 2n, percent: 100 },
          { source: 2n, destination: 1n, percent: 100 },
        ],
      })
    );
    const categories = byName(result);
    expect(categories.B).toMatchObject({ received: 100, closed_pool: 100, routed_out: 0 });
    expect(categories.A).toMatchObject({ received: 0, closed_pool: 0 });
  });

  test('an overspent month consumes the pool and is never taken back from destinations', () => {
    const result = computeAnnualPlan(
      baseInput({
        closedMonths: 2,
        currentMonth: 3,
        categories: [category(1, 'A'), category(2, 'B')],
        planned: amounts([
          [1, 1, 100],
          [2, 1, 100],
        ]),
        actual: amounts([
          [1, 1, 0],
          [2, 1, 300],
        ]),
        plans: [
          { categoryId: 1n, margin: cents(50) },
          { categoryId: 2n, margin: 0n },
        ],
        routes: [{ source: 1n, destination: 2n, percent: 100 }],
      })
    );
    const categories = byName(result);
    expect(categories.A.closed_pool).toBe(-150);
    expect(categories.B.closed_pool).toBe(100);
    expect(categories.A.pace).toBe('red');
  });

  test('ignores months without a budget and estimates future ones from the latest plan', () => {
    const result = computeAnnualPlan(
      baseInput({
        budgetMonths: [1, 3, 4, 5],
        categories: [category(1, 'A')],
        planned: amounts([
          [1, 1, 100],
          [3, 1, 100],
          [4, 1, 100],
          [5, 1, 100],
        ]),
        actual: amounts([
          [1, 1, 50],
          [2, 1, 999],
          [3, 1, 100],
          [4, 1, 100],
        ]),
        estimatePlanned: new Map([['1', cents(80)]]),
        plans: [{ categoryId: 1n, margin: 0n }],
      })
    );
    const a = result.categories[0];
    expect(a.closed_pool).toBe(50);
    expect(a.spent_ytd).toBe(250);
    expect(a.months[1]).toMatchObject({ has_budget: false, is_estimate: false, planned: 0 });
    expect(a.months[5]).toMatchObject({ has_budget: false, is_estimate: true, planned: 80 });
    expect(a.envelope).toBe(400 + 7 * 80);
  });

  test('leftover cents from rounding stay in the source', () => {
    const result = computeAnnualPlan(
      baseInput({
        closedMonths: 1,
        currentMonth: 2,
        categories: [category(1, 'A'), category(2, 'B'), category(3, 'C')],
        planned: amounts([[1, 1, 0.03]]),
        plans: [
          { categoryId: 1n, margin: 0n },
          { categoryId: 2n, margin: 0n },
          { categoryId: 3n, margin: 0n },
        ],
        routes: [
          { source: 1n, destination: 2n, percent: 50 },
          { source: 1n, destination: 3n, percent: 50 },
        ],
      })
    );
    const categories = byName(result);
    expect(categories.B.closed_pool).toBe(0.01);
    expect(categories.C.closed_pool).toBe(0.01);
    expect(categories.A.closed_pool).toBe(0.01);
  });

  test('ignores routes to categories without annual planning and categories that are not listed', () => {
    const result = computeAnnualPlan(
      baseInput({
        closedMonths: 1,
        currentMonth: 2,
        categories: [category(1, 'A'), category(2, 'Not planned')],
        planned: amounts([[1, 1, 100]]),
        plans: [
          { categoryId: 1n, margin: 0n },
          { categoryId: 99n, margin: cents(10) },
        ],
        routes: [{ source: 1n, destination: 2n, percent: 100 }],
      })
    );
    expect(result.categories.map((item) => item.name)).toEqual(['A']);
    expect(result.categories[0]).toMatchObject({ closed_pool: 100, routed_out: 0 });
  });

  test('what categories without annual planning leave unspent and do not send leaves the budget', () => {
    const result = computeAnnualPlan(
      baseInput({
        closedMonths: 2,
        currentMonth: 3,
        categories: [category(1, 'Groceries'), category(2, 'Leisure'), category(3, 'Fuel')],
        planned: amounts([
          [1, 1, 500],
          [2, 1, 500],
          [1, 3, 100],
          [2, 3, 100],
          [3, 1, 500],
        ]),
        actual: amounts([
          [1, 1, 400],
          [2, 1, 550],
          [1, 3, 100],
          [2, 3, 130],
          [3, 1, 10],
        ]),
        plans: [{ categoryId: 2n, margin: 0n }],
        routes: [{ source: 1n, destination: 2n, percent: 50 }],
      })
    );
    // Groceries has no pool: January sends 50 and lets 50 go; February's overspending is not taken back.
    expect(result.categories.map((item) => item.name)).toEqual(['Leisure']);
    expect(result.categories[0]).toMatchObject({
      received: 50,
      closed_pool: 50,
      received_from: [{ category_id: 1n, amount: 50 }],
    });
    expect(result.categories[0].months[0]).toMatchObject({
      received: 50,
      received_from: [{ category_id: 1n, amount: 50 }],
      routed_to: [],
    });
    expect(result.categories[0].months[1]).toMatchObject({ received: 0, received_from: [] });
    expect(result.left_budget).toEqual({
      total: -30,
      months: [
        { month: 1, amount: 50, categories: [{ category_id: 1n, amount: 50 }] },
        {
          month: 2,
          amount: -80,
          categories: [
            { category_id: 3n, amount: -30 },
            { category_id: 1n, amount: -50 },
          ],
        },
      ],
    });
  });

  test('each month lists what it received from and sent to every category', () => {
    const result = computeAnnualPlan(
      baseInput({
        closedMonths: 1,
        currentMonth: 2,
        categories: [category(1, 'Groceries'), category(2, 'Leisure'), category(3, 'Travel')],
        planned: amounts([
          [1, 1, 500],
          [1, 2, 100],
          [1, 3, 100],
        ]),
        actual: amounts([
          [1, 1, 400],
          [1, 2, 40],
          [1, 3, 100],
        ]),
        plans: [
          { categoryId: 1n, margin: 0n },
          { categoryId: 2n, margin: 0n },
          { categoryId: 3n, margin: 0n },
        ],
        routes: [
          { source: 1n, destination: 3n, percent: 30 },
          { source: 2n, destination: 3n, percent: 50 },
          { source: 1n, destination: 2n, percent: 20 },
        ],
      })
    );
    const categories = byName(result);
    expect(categories.Travel.months[0]).toMatchObject({
      received: 60,
      received_from: [
        { category_id: 1n, amount: 30 },
        { category_id: 2n, amount: 30 },
      ],
    });
    expect(categories.Groceries.months[0]).toMatchObject({
      routed_out: 50,
      routed_to: [
        { category_id: 3n, amount: 30 },
        { category_id: 2n, amount: 20 },
      ],
    });
  });

  test('has no pace before the year starts or in its last month', () => {
    const future = computeAnnualPlan(
      baseInput({
        closedMonths: 0,
        currentMonth: 0,
        yearFraction: 0,
        monthFraction: 0,
        categories: [category(1, 'A')],
        plans: [{ categoryId: 1n, margin: cents(10) }],
      })
    );
    expect(future.categories[0]).toMatchObject({ pace: 'none', free_now: 10, spent_ytd: 0 });

    const december = computeAnnualPlan(
      baseInput({
        closedMonths: 11,
        currentMonth: 12,
        categories: [category(1, 'A')],
        plans: [{ categoryId: 1n, margin: cents(10) }],
      })
    );
    expect(december.categories[0].pace).toBe('none');
  });
});

describe('getYearProgress', () => {
  test('mid May in the current year', () => {
    const progress = getYearProgress(2027, new Date(2027, 4, 16, 12));
    expect(progress).toMatchObject({ currentMonth: 5, closedMonths: 4 });
    expect(progress.monthFraction).toBeGreaterThan(0.45);
    expect(progress.monthFraction).toBeLessThan(0.55);
  });

  test('counts a month as closed from local midnight on the 1st', () => {
    expect(getYearProgress(2027, new Date(2027, 5, 1, 0, 0, 0))).toMatchObject({
      currentMonth: 6,
      closedMonths: 5,
      monthFraction: 0,
    });
  });

  test('past and future years', () => {
    expect(getYearProgress(2026, new Date(2027, 0, 1))).toMatchObject({
      currentMonth: 0,
      closedMonths: 12,
      yearFraction: 1,
    });
    expect(getYearProgress(2028, new Date(2027, 6, 1))).toMatchObject({
      currentMonth: 0,
      closedMonths: 0,
      yearFraction: 0,
    });
  });
});
