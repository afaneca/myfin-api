import { describe, expect, test } from 'vitest';
import {
  type YearSummaryCategoryInput,
  type YearSummaryInput,
  buildYearSummary,
  getLastMonthToDate,
} from '../../src/services/budgetYearSummaryService.js';

const category = (id: number, name: string, excluded = 0): YearSummaryCategoryInput => ({
  category_id: BigInt(id),
  name,
  type: 'E',
  color_gradient: null,
  icon_key: 'category',
  exclude_from_budgets: excluded,
});

const monthly = (id: number, amountsInEuros: Record<number, number>) =>
  Object.entries(amountsInEuros).map(([month, amount]) => ({
    month: Number(month),
    category_id: BigInt(id),
    amount: BigInt(Math.round(amount * 100)),
  }));

const baseInput = (overrides: Partial<YearSummaryInput> = {}): YearSummaryInput => ({
  year: 2027,
  lastMonthToDate: 5,
  categories: [],
  budgetMonths: [1, 2, 3, 4, 5],
  planned: [],
  actual: [],
  investment: [],
  ...overrides,
});

describe('getLastMonthToDate', () => {
  test('counts the whole year for past years and nothing for future years', () => {
    const now = new Date(2027, 4, 15, 12);
    expect(getLastMonthToDate(2026, now)).toBe(12);
    expect(getLastMonthToDate(2027, now)).toBe(5);
    expect(getLastMonthToDate(2028, now)).toBe(0);
  });

  test('switches month exactly at local midnight', () => {
    expect(getLastMonthToDate(2027, new Date(2027, 4, 31, 23, 59, 59))).toBe(5);
    expect(getLastMonthToDate(2027, new Date(2027, 5, 1, 0, 0, 0))).toBe(6);
  });

  test('handles the year rollover', () => {
    expect(getLastMonthToDate(2027, new Date(2027, 11, 31, 23, 59, 59))).toBe(12);
    expect(getLastMonthToDate(2027, new Date(2028, 0, 1, 0, 0, 0))).toBe(12);
    expect(getLastMonthToDate(2028, new Date(2028, 0, 1, 0, 0, 0))).toBe(1);
  });
});

describe('buildYearSummary', () => {
  test('matches the reference example spending to mid May', () => {
    const plannedEveryMonth = (id: number, amount: number) =>
      monthly(id, Object.fromEntries([1, 2, 3, 4, 5].map((month) => [month, amount])));
    const summary = buildYearSummary(
      baseInput({
        categories: [
          category(1, 'Diversos Xana'),
          category(2, 'Entretenimento'),
          category(3, 'Diversos Tony'),
        ],
        planned: [
          ...plannedEveryMonth(1, 100),
          ...plannedEveryMonth(2, 100),
          ...plannedEveryMonth(3, 40),
        ],
        actual: [
          ...monthly(1, { 1: 20, 2: 600, 3: 120, 4: 100, 5: 42 }),
          ...monthly(2, { 1: 95, 2: 95, 3: 95, 4: 95, 5: 64 }),
          ...monthly(3, { 1: 30, 2: 40, 3: 30, 4: 30, 5: 11 }),
        ],
      })
    );

    const byName = Object.fromEntries(summary.categories.map((item) => [item.name, item]));
    expect(byName['Diversos Xana']).toMatchObject({ planned_ytd: 500, actual_ytd: 882 });
    expect(byName.Entretenimento).toMatchObject({ planned_ytd: 500, actual_ytd: 444 });
    expect(byName['Diversos Tony']).toMatchObject({ planned_ytd: 200, actual_ytd: 141 });
    expect(summary.totals).toMatchObject({ planned_ytd: 1200, actual_ytd: 1467 });
  });

  test('ignores months without a budget and reports their spending separately', () => {
    const summary = buildYearSummary(
      baseInput({
        categories: [category(1, 'Misc')],
        budgetMonths: [1, 3],
        planned: monthly(1, { 1: 50, 3: 50 }),
        actual: monthly(1, { 1: 10, 2: 300, 3: 20, 4: 5 }),
      })
    );
    const misc = summary.categories[0];
    expect(misc).toMatchObject({ planned_ytd: 100, actual_ytd: 30, unbudgeted_actual_ytd: 305 });
    expect(misc.months[1]).toEqual({ month: 2, has_budget: false, planned: 0, actual: 300 });
    expect(summary.budget_months).toEqual([1, 3]);
  });

  test('counts a budgeted month without a category row as planned zero', () => {
    const summary = buildYearSummary(
      baseInput({
        categories: [category(1, 'Misc')],
        budgetMonths: [1],
        actual: monthly(1, { 1: 25 }),
      })
    );
    expect(summary.categories[0]).toMatchObject({ planned_ytd: 0, actual_ytd: 25 });
  });

  test('only counts months up to date in the year-to-date totals, but the whole year in planned_year', () => {
    const summary = buildYearSummary(
      baseInput({
        lastMonthToDate: 2,
        categories: [category(1, 'Misc')],
        budgetMonths: [1, 2, 3, 12],
        planned: monthly(1, { 1: 10, 2: 10, 3: 10, 12: 500 }),
        actual: monthly(1, { 1: 5, 2: 5, 3: 99 }),
      })
    );
    expect(summary.categories[0]).toMatchObject({
      planned_ytd: 20,
      actual_ytd: 10,
      unbudgeted_actual_ytd: 0,
      planned_year: 530,
    });
  });

  test('a future year counts nothing to date', () => {
    const summary = buildYearSummary(
      baseInput({
        lastMonthToDate: 0,
        categories: [category(1, 'Misc')],
        budgetMonths: [1],
        planned: monthly(1, { 1: 10 }),
      })
    );
    expect(summary.categories[0]).toMatchObject({
      planned_ytd: 0,
      actual_ytd: 0,
      planned_year: 10,
    });
  });

  test('subtracts investment account movements from the actual amount', () => {
    const summary = buildYearSummary(
      baseInput({
        categories: [category(1, 'Misc')],
        budgetMonths: [1],
        planned: monthly(1, { 1: 100 }),
        actual: monthly(1, { 1: 80 }),
        investment: monthly(1, { 1: 30 }),
      })
    );
    expect(summary.categories[0].months[0].actual).toBe(50);
  });

  test('lists excluded categories but leaves them out of the totals', () => {
    const summary = buildYearSummary(
      baseInput({
        categories: [category(1, 'Kept'), category(2, 'Excluded', 1)],
        budgetMonths: [1],
        planned: [...monthly(1, { 1: 10 }), ...monthly(2, { 1: 1000 })],
        actual: [...monthly(1, { 1: 4 }), ...monthly(2, { 1: 900 })],
      })
    );
    expect(summary.categories.map((item) => item.name)).toEqual(['Kept', 'Excluded']);
    expect(summary.totals).toMatchObject({ planned_ytd: 10, actual_ytd: 4 });
  });

  test('omits categories with no planned or actual amount in the year', () => {
    const summary = buildYearSummary(
      baseInput({
        categories: [category(1, 'Empty'), category(2, 'Used')],
        actual: monthly(2, { 1: 1 }),
      })
    );
    expect(summary.categories.map((item) => item.name)).toEqual(['Used']);
  });

  test('keeps cent precision', () => {
    const summary = buildYearSummary(
      baseInput({
        categories: [category(1, 'Misc')],
        budgetMonths: [1, 2, 3],
        planned: monthly(1, { 1: 0.1, 2: 0.2, 3: 0.3 }),
        actual: monthly(1, { 1: 0.01, 2: 0.02 }),
      })
    );
    expect(summary.categories[0]).toMatchObject({ planned_ytd: 0.6, actual_ytd: 0.03 });
  });
});
