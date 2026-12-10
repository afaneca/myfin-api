import { InternalApiError } from '../internalApi.js';
import { type ToolContext, ToolInputError } from './types.js';

/**
 * Read-modify-save for the Year planner configuration. The REST API saves a whole year at once
 * (plans, surplus routes and moves) guarded by a version number, so the tools read the current
 * configuration, change one item, and send everything else back exactly as it was. The payload
 * matches what the web app's Year planner dialog sends.
 */

// biome-ignore lint/suspicious/noExplicitAny: REST payloads are untyped JSON
type Json = any;

export type YearPlanPayload = {
  version: number;
  plans: Array<{ category_id: number; margin: number; keep_surplus: boolean }>;
  routes: Array<{ source_category_id: number; destination_category_id: number; percent: number }>;
  moves: Array<{
    source_category_id: number;
    destination_category_id: number | null;
    amount: number;
    moved_timestamp: number;
  }>;
};

export const YEAR_PLANNER_OFF_MESSAGE =
  'The Year planner is turned off for this user, so yearly margins, surplus routes and moves cannot be changed. They can turn it on in MyFin under Profile > Year planner.';

/** Turns the saved configuration (GET .../config) into the body of PUT .../config. */
export const toYearPlanPayload = (config: Json): YearPlanPayload => ({
  version: Number(config.version ?? 0),
  plans: (config.plans ?? []).map((plan: Json) => ({
    category_id: Number(plan.category_id),
    margin: Number(plan.margin),
    keep_surplus: plan.keep_surplus !== false,
  })),
  routes: (config.routes ?? []).map((route: Json) => ({
    source_category_id: Number(route.source_category_id),
    destination_category_id: Number(route.destination_category_id),
    percent: Number(route.percent),
  })),
  moves: (config.moves ?? []).map((move: Json) => ({
    source_category_id: Number(move.source_category_id),
    destination_category_id:
      move.destination_category_id === null ? null : Number(move.destination_category_id),
    amount: Number(move.amount),
    moved_timestamp: Number(move.moved_timestamp),
  })),
});

/** Fails with a clear message when the user has the Year planner off. Returns the year overview. */
export const requireYearPlanner = async (ctx: ToolContext, year: number): Promise<Json> => {
  const overview = await ctx.api.call<Json>('GET /budgets/annual/:year', { params: { year } });
  if (!overview || overview.enabled === false) throw new ToolInputError(YEAR_PLANNER_OFF_MESSAGE);
  return overview;
};

export type YearPlanUpdate = {
  /** The configuration as it was before the change. */
  before: Json;
  /** The configuration as saved, returned by the API. */
  saved: Json;
};

/**
 * Applies `change` to the current configuration of `year` and saves it. When someone else saved in
 * between (version conflict), reads again and retries once.
 *
 * `check` runs on every attempt after the configuration is read and before it is saved, so what it
 * checks (such as the money a category has available) is based on that version or a newer one;
 * the save is guarded by the version read, so a change in between makes it retry and check again.
 */
export const updateYearPlan = async (
  ctx: ToolContext,
  year: number,
  change: (draft: YearPlanPayload, current: Json) => void,
  check?: () => Promise<void>
): Promise<YearPlanUpdate> => {
  for (let attempt = 1; ; attempt++) {
    const before = await ctx.api.call<Json>('GET /budgets/annual/:year/config', {
      params: { year },
    });
    if (check) await check();
    const draft = toYearPlanPayload(before);
    change(draft, before);
    try {
      const saved = await ctx.api.call<Json>('PUT /budgets/annual/:year/config', {
        params: { year },
        body: draft,
      });
      return { before, saved };
    } catch (err) {
      if (!(err instanceof InternalApiError) || err.status !== 409) throw err;
      if (attempt >= 2) {
        throw new ToolInputError(
          `The Year planner for ${year} kept changing while saving (it is probably being edited somewhere else). Nothing was saved. Read it again with get_year_planner and retry.`
        );
      }
    }
  }
};
