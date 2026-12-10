import { describe, expect, test, vi } from 'vitest';
import { type InternalApiCaller, InternalApiError } from '../../../src/mcp/internalApi.js';
import { type ToolContext, ToolInputError } from '../../../src/mcp/tools/types.js';
import {
  accountProblem,
  dateToTimestamp,
  hasAtMostTwoDecimals,
  writeTools,
} from '../../../src/mcp/tools/writeTools.js';
import {
  YEAR_PLANNER_OFF_MESSAGE,
  requireYearPlanner,
  toYearPlanPayload,
  updateYearPlan,
} from '../../../src/mcp/tools/yearPlan.js';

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

  test('dates become noon UTC so the day never shifts', () => {
    expect(dateToTimestamp('2026-03-01')).toBe(Date.UTC(2026, 2, 1, 12) / 1000);
  });

  test('accounts must match the transaction type', () => {
    expect(accountProblem('expense', 1, undefined)).toBeNull();
    expect(accountProblem('expense', undefined, 2)).toMatch(/account_from_id/);
    expect(accountProblem('income', undefined, 2)).toBeNull();
    expect(accountProblem('income', 1, null)).toMatch(/account_to_id/);
    expect(accountProblem('transfer', 1, 2)).toBeNull();
    expect(accountProblem('transfer', 1, null)).toMatch(/both/);
    expect(accountProblem('transfer', 1, 1)).toMatch(/different/);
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

const savedConfig = (version: number) => ({
  year: 2026,
  version,
  inherited: false,
  inherited_from_year: null,
  plans: [
    { category_id: '10', margin: 500, keep_surplus: true },
    { category_id: '11', margin: 120.5, keep_surplus: false },
  ],
  routes: [{ source_category_id: '12', destination_category_id: '10', percent: 40 }],
  moves: [
    {
      move_id: '7',
      source_category_id: '10',
      destination_category_id: null,
      amount: 25,
      moved_timestamp: 1765000000,
    },
  ],
});

const fakeContext = (handler: (route: string, request: unknown) => unknown) => {
  const call = vi.fn(async (route: string, request?: unknown) => handler(route, request));
  const api = { call, callWithLocals: vi.fn() } as unknown as InternalApiCaller;
  const ctx: ToolContext = { api, currency: 'EUR', userId: 1n, setAuditRecord: vi.fn() };
  return { ctx, call };
};

describe('Year planner read-modify-save', () => {
  test('the payload keeps every plan, route and move as saved', () => {
    expect(toYearPlanPayload(savedConfig(3))).toEqual({
      version: 3,
      plans: [
        { category_id: 10, margin: 500, keep_surplus: true },
        { category_id: 11, margin: 120.5, keep_surplus: false },
      ],
      routes: [{ source_category_id: 12, destination_category_id: 10, percent: 40 }],
      moves: [
        {
          source_category_id: 10,
          destination_category_id: null,
          amount: 25,
          moved_timestamp: 1765000000,
        },
      ],
    });
  });

  test('changes one item and saves with the version it read', async () => {
    const puts: Array<{ body: Record<string, unknown> }> = [];
    const { ctx } = fakeContext((route, request) => {
      if (route === 'GET /budgets/annual/:year/config') return savedConfig(3);
      puts.push(request as { body: Record<string, unknown> });
      return savedConfig(4);
    });
    await updateYearPlan(ctx, 2026, (draft) => {
      draft.plans[0].margin = 800;
    });
    expect(puts).toHaveLength(1);
    const expected = toYearPlanPayload(savedConfig(3));
    expected.plans[0].margin = 800;
    expect(puts[0].body).toEqual(expected);
  });

  test('re-reads and retries once on a version conflict', async () => {
    let version = 3;
    const bodies: Array<Record<string, unknown>> = [];
    const { ctx, call } = fakeContext((route, request) => {
      if (route === 'GET /budgets/annual/:year/config') return savedConfig(version);
      bodies.push((request as { body: Record<string, unknown> }).body);
      if (bodies.length === 1) {
        version = 4; // someone else saved in between
        throw new InternalApiError(409, 'The annual plan was changed somewhere else.');
      }
      return savedConfig(5);
    });
    const change = vi.fn((draft) => {
      draft.routes.push({ source_category_id: 11, destination_category_id: 10, percent: 20 });
    });
    await updateYearPlan(ctx, 2026, change);
    expect(change).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(4);
    expect(bodies.map((b) => b.version)).toEqual([3, 4]);
    expect(bodies[1].routes).toHaveLength(2);
    expect(bodies[1].moves).toHaveLength(1);
  });

  test('a move checks the balance again after a conflict and refuses what no longer fits', async () => {
    // Category 10 has 60 free; someone else moves 50 between our check and our save
    let version = 3;
    let free = 60;
    const bodies: Array<Record<string, unknown>> = [];
    const order: string[] = [];
    const { ctx } = fakeContext((route, request) => {
      order.push(route);
      if (route === 'GET /budgets/annual/:year/config') return savedConfig(version);
      if (route === 'GET /budgets/annual/:year') {
        return { enabled: true, categories: [{ category_id: 10, free_now: free }] };
      }
      bodies.push((request as { body: Record<string, unknown> }).body);
      version = 4;
      free = 10;
      throw new InternalApiError(409, 'The annual plan was changed somewhere else.');
    });
    const result = await tool('move_year_plan_money')
      .run({ year: 2026, source_category_id: 10, destination_category_id: 11, amount: 40 }, ctx)
      .catch((err) => err);
    expect(result).toBeInstanceOf(ToolInputError);
    expect(result.message).toMatch(/only has 10/);
    expect(bodies).toHaveLength(1);
    // The balance is read after the configuration it is checked against, on every attempt
    expect(order.slice(1)).toEqual([
      'GET /budgets/annual/:year/config',
      'GET /budgets/annual/:year',
      'PUT /budgets/annual/:year/config',
      'GET /budgets/annual/:year/config',
      'GET /budgets/annual/:year',
    ]);
  });

  test('gives up with a clear error after a second conflict', async () => {
    const { ctx, call } = fakeContext((route) => {
      if (route === 'GET /budgets/annual/:year/config') return savedConfig(3);
      throw new InternalApiError(409, 'conflict');
    });
    await expect(updateYearPlan(ctx, 2026, () => {})).rejects.toThrow(/Nothing was saved/);
    expect(call).toHaveBeenCalledTimes(4);
  });

  test('other errors are not retried', async () => {
    const { ctx, call } = fakeContext((route) => {
      if (route === 'GET /budgets/annual/:year/config') return savedConfig(3);
      throw new InternalApiError(400, 'A category cannot send more than 100% of its surplus.');
    });
    await expect(updateYearPlan(ctx, 2026, () => {})).rejects.toMatchObject({ status: 400 });
    expect(call).toHaveBeenCalledTimes(2);
  });

  test('fails clearly when the Year planner is off', async () => {
    const { ctx } = fakeContext(() => ({ enabled: false, year: 2026 }));
    await expect(requireYearPlanner(ctx, 2026)).rejects.toBeInstanceOf(ToolInputError);
    await expect(requireYearPlanner(ctx, 2026)).rejects.toThrow(YEAR_PLANNER_OFF_MESSAGE);
  });

  test('set_year_plan_route removes only the route it names', async () => {
    let body: Record<string, unknown> | undefined;
    const { ctx } = fakeContext((route, request) => {
      if (route === 'GET /budgets/annual/:year') return { enabled: true };
      if (route === 'GET /budgets/annual/:year/config') return savedConfig(3);
      body = (request as { body: Record<string, unknown> }).body;
      return savedConfig(4);
    });
    await tool('set_year_plan_route').run(
      { year: 2026, source_category_id: 12, destination_category_id: 10, percent: 0 },
      ctx
    );
    expect(body?.routes).toEqual([]);
    expect(body?.plans).toEqual(toYearPlanPayload(savedConfig(3)).plans);
    expect(body?.moves).toEqual(toYearPlanPayload(savedConfig(3)).moves);
  });

  test('move_year_plan_money refuses more than the source has available', async () => {
    const { ctx, call } = fakeContext((route) => {
      if (route === 'GET /budgets/annual/:year') {
        return { enabled: true, categories: [{ category_id: '10', free_now: 40 }] };
      }
      return savedConfig(3);
    });
    await expect(
      tool('move_year_plan_money').run(
        { year: 2026, source_category_id: 10, destination_category_id: 11, amount: 50 },
        ctx
      )
    ).rejects.toThrow(/only has 40 EUR available/);
    expect(call.mock.calls.map(([route]) => route)).not.toContain(
      'PUT /budgets/annual/:year/config'
    );
  });
});
