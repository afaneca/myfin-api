import { describe, expect, test, vi } from 'vitest';
import type { InternalApiCaller } from '../../../src/mcp/internalApi.js';
import { type ToolContext, ToolInputError } from '../../../src/mcp/tools/types.js';
import {
  YEAR_PLANNER_OFF_MESSAGE,
  dateToTimestamp,
  hasAtMostTwoDecimals,
  requireYearPlanner,
  writeTools,
} from '../../../src/mcp/tools/writeTools.js';

const tool = (name: string) => {
  const found = writeTools.find((t) => t.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const accepts = (name: string, args: unknown) => tool(name).inputSchema.safeParse(args).success;

describe('write tool list', () => {
  test('has the eleven phase 2 tools, all write access and not read-only', () => {
    expect(writeTools.map((t) => t.name).sort()).toEqual(
      [
        'create_category',
        'create_entity',
        'create_tag',
        'create_transaction',
        'delete_transaction',
        'move_year_plan_money',
        'set_budget_values',
        'set_year_plan_category',
        'set_year_plan_route',
        'update_asset_value',
        'update_transaction',
      ].sort()
    );
    for (const t of writeTools) {
      expect(t.access, t.name).toBe('write');
      expect(t.annotations?.readOnlyHint, t.name).toBe(false);
      expect(t.description, t.name).toMatch(/confirm/i);
    }
  });

  test('updates, deletes and overwrites are marked destructive', () => {
    const destructive = writeTools
      .filter((t) => t.annotations?.destructiveHint)
      .map((t) => t.name)
      .sort();
    expect(destructive).toEqual(
      [
        'delete_transaction',
        'set_budget_values',
        'set_year_plan_category',
        'set_year_plan_route',
        'update_transaction',
      ].sort()
    );
  });
});

describe('helpers', () => {
  test('amounts take at most two decimals', () => {
    expect(hasAtMostTwoDecimals(12.34)).toBe(true);
    expect(hasAtMostTwoDecimals(0.1 + 0.2)).toBe(true);
    expect(hasAtMostTwoDecimals(12.345)).toBe(false);
  });

  test('dates are stored at 09:00 UTC, like a date picked in the web app', () => {
    expect(dateToTimestamp('2026-03-01')).toBe(Date.UTC(2026, 2, 1, 9) / 1000);
  });
});

describe('input schemas', () => {
  test('create_transaction', () => {
    const base = { type: 'expense', amount: 12.5, date: '2026-12-10', account_from_id: 3 };
    expect(accepts('create_transaction', base)).toBe(true);
    expect(accepts('create_transaction', { ...base, amount: 0 })).toBe(false);
    expect(accepts('create_transaction', { ...base, amount: -4 })).toBe(false);
    expect(accepts('create_transaction', { ...base, amount: 1.234 })).toBe(false);
    expect(accepts('create_transaction', { ...base, date: '2026-02-30' })).toBe(false);
    expect(accepts('create_transaction', { ...base, date: '10/12/2026' })).toBe(false);
    expect(accepts('create_transaction', { ...base, type: 'income' })).toBe(false);
    expect(accepts('create_transaction', { ...base, type: 'refund' })).toBe(false);
    expect(
      accepts('create_transaction', { ...base, type: 'transfer', account_to_id: 4, tag_ids: [1] })
    ).toBe(true);
  });

  test('update_transaction and delete_transaction', () => {
    expect(accepts('update_transaction', { transaction_id: 1, amount: 3 })).toBe(true);
    expect(accepts('update_transaction', { transaction_id: 1, category_id: null })).toBe(true);
    expect(accepts('update_transaction', { amount: 3 })).toBe(false);
    expect(accepts('update_transaction', { transaction_id: 0, amount: 3 })).toBe(false);
    expect(accepts('delete_transaction', { transaction_id: 7 })).toBe(true);
    expect(accepts('delete_transaction', { transaction_ids: [7, 8] })).toBe(false);
  });

  test('create_category, create_entity and create_tag', () => {
    expect(accepts('create_category', { name: 'Pets' })).toBe(true);
    expect(accepts('create_category', { name: '  ' })).toBe(false);
    expect(accepts('create_category', { name: 'Pets', color: 'not-a-colour' })).toBe(false);
    expect(accepts('create_category', { name: 'Pets', icon: 'not-an-icon' })).toBe(false);
    expect(accepts('create_entity', { name: 'Bakery' })).toBe(true);
    expect(accepts('create_entity', {})).toBe(false);
    expect(accepts('create_tag', { name: 'holidays', description: 'Trips' })).toBe(true);
  });

  test('set_budget_values', () => {
    const value = { category_id: 2, planned_expenses: 100 };
    expect(accepts('set_budget_values', { budget_id: 1, values: [value] })).toBe(true);
    expect(accepts('set_budget_values', { budget_id: 1, values: [] })).toBe(false);
    expect(accepts('set_budget_values', { budget_id: 1, values: [{ category_id: 2 }] })).toBe(
      false
    );
    expect(accepts('set_budget_values', { budget_id: 1, values: [value, value] })).toBe(false);

    const items = [{ label: 'Rent', amount: 900 }];
    const withItems = (v: object) => accepts('set_budget_values', { budget_id: 1, values: [v] });
    expect(withItems({ category_id: 2, expense_items: items, income_items: [] })).toBe(true);
    // An empty list with a new amount turns the items back into one amount
    expect(withItems({ category_id: 2, expense_items: [], planned_expenses: 50 })).toBe(true);
    expect(withItems({ category_id: 2, expense_items: items, planned_expenses: 900 })).toBe(false);
    expect(withItems({ category_id: 2, income_items: items, planned_income: 900 })).toBe(false);
    expect(withItems({ category_id: 2, expense_items: [{ label: ' ', amount: 1 }] })).toBe(false);
    expect(withItems({ category_id: 2, expense_items: [{ label: 'A', amount: 1.005 }] })).toBe(
      false
    );
    expect(withItems({ category_id: 2, expense_items: [{ label: 'A', amount: -1 }] })).toBe(false);
  });

  test('Year planner tools', () => {
    expect(accepts('set_year_plan_category', { year: 2026, category_id: 1, margin: 300 })).toBe(
      true
    );
    expect(accepts('set_year_plan_category', { year: 2026, category_id: 1 })).toBe(false);
    const route = { year: 2026, source_category_id: 1, destination_category_id: 2 };
    expect(accepts('set_year_plan_route', { ...route, percent: 40 })).toBe(true);
    expect(accepts('set_year_plan_route', { ...route, percent: 0 })).toBe(true);
    expect(accepts('set_year_plan_route', { ...route, percent: 101 })).toBe(false);
    expect(accepts('set_year_plan_route', { ...route, percent: 12.5 })).toBe(false);
    expect(
      accepts('set_year_plan_route', { ...route, destination_category_id: 1, percent: 10 })
    ).toBe(false);
    expect(accepts('move_year_plan_money', { ...route, amount: 50 })).toBe(true);
    expect(
      accepts('move_year_plan_money', { ...route, destination_category_id: null, amount: 50 })
    ).toBe(true);
    expect(accepts('move_year_plan_money', { ...route, amount: 0 })).toBe(false);
  });

  test('update_asset_value', () => {
    expect(accepts('update_asset_value', { asset_id: 1, value: 1000 })).toBe(true);
    expect(accepts('update_asset_value', { asset_id: 1, value: 0, month: 3, year: 2026 })).toBe(
      true
    );
    expect(accepts('update_asset_value', { asset_id: 1, value: 1000, month: 3 })).toBe(false);
    expect(accepts('update_asset_value', { asset_id: 1, value: -1 })).toBe(false);
  });
});

// Year planner read-modify-save

const fakeContext = (handler: (route: string, request: unknown) => unknown) => {
  const call = vi.fn(async (route: string, request?: unknown) => handler(route, request));
  const api = { call, callWithLocals: vi.fn() } as unknown as InternalApiCaller;
  const ctx: ToolContext = { api, currency: 'EUR', userId: 1n, setAuditRecord: vi.fn() };
  return { ctx, call };
};

describe('Year planner', () => {
  test('fails clearly when the Year planner is off', async () => {
    const { ctx } = fakeContext(() => ({ enabled: false, year: 2026 }));
    await expect(requireYearPlanner(ctx, 2026)).rejects.toBeInstanceOf(ToolInputError);
    await expect(requireYearPlanner(ctx, 2026)).rejects.toThrow(YEAR_PLANNER_OFF_MESSAGE);
  });
});
