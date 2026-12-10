import { prisma } from '../../config/prisma.js';
import AnnualPlanService from '../../services/annualPlanService.js';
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
 */
export const updateYearPlan = async (
  ctx: ToolContext,
  year: number,
  change: (draft: YearPlanPayload, current: Json) => void
): Promise<YearPlanUpdate> => {
  for (let attempt = 1; ; attempt++) {
    const before = await ctx.api.call<Json>('GET /budgets/annual/:year/config', {
      params: { year },
    });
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

/** The source category doesn't have the money (available is null when it has no yearly margin). */
export class YearPlanMoveRefused extends Error {
  available: number | null;

  constructor(available: number | null) {
    super('Not enough available');
    this.available = available;
  }
}

const isWriteConflict = (err: Json) =>
  err?.code === 'P2034' ||
  err?.meta?.driverAdapterError?.cause?.kind === 'TransactionWriteConflict' ||
  String(err?.meta?.driverAdapterError?.message).includes('TransactionWriteConflict');

/**
 * Records one Year planner move. The year's row is locked first, the same lock every save of that
 * year takes, and the source's available money is worked out and checked inside that transaction,
 * so no other save of the plan (moves, margins, routes) can land between the check and the save.
 * Budgets and transactions aren't part of that lock: an expense added at the same moment changes
 * the balance just as it would a second after the move, and the Year planner shows the result.
 *
 * A year without a plan of its own shows the latest earlier year's margins and routes. Taking the
 * lock creates the year's row, which would hide them, so when the locked year is new (version 0)
 * that earlier year's margins and routes are saved as its own first, as the web app does the first
 * time such a year is saved. Everything is read after the lock, so nothing comes from before it.
 */
export const saveYearPlanMove = async (
  userId: bigint,
  year: number,
  move: YearPlanPayload['moves'][number]
): Promise<{ saved: Json; available: number }> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const available = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT IGNORE INTO annual_plan_years (users_user_id, year, version, updated_timestamp)
          VALUES (${userId}, ${year}, 0, 0)`;
        const locked = await tx.$queryRaw<Array<{ version: number }>>`
          SELECT version FROM annual_plan_years
          WHERE users_user_id = ${userId} AND year = ${year}
          FOR UPDATE`;
        if (Number(locked[0]?.version ?? 0) === 0) {
          const earlier = await tx.annual_plan_years.findFirst({
            where: { users_user_id: userId, year: { lt: year } },
            orderBy: { year: 'desc' },
          });
          if (earlier) {
            const inherited = toYearPlanPayload(
              JSON.parse(
                JSON.stringify(await AnnualPlanService.getConfig(userId, earlier.year, tx as never))
              )
            );
            await AnnualPlanService.saveConfig(
              userId,
              year,
              { ...inherited, version: 0, moves: [] },
              tx as never
            );
          }
        }
        const overview = (await AnnualPlanService.getOverview(
          userId,
          year,
          new Date(),
          tx as never
        )) as Json;
        const source = (overview.categories ?? []).find(
          (cat: Json) => Number(cat.category_id) === move.source_category_id
        );
        if (!source) throw new YearPlanMoveRefused(null);
        const free = Math.round(Number(source.free_now) * 100) / 100;
        if (move.amount > free + 0.0001) throw new YearPlanMoveRefused(free);

        const current = await AnnualPlanService.getConfig(userId, year, tx as never);
        const draft = toYearPlanPayload(JSON.parse(JSON.stringify(current)));
        draft.moves.push(move);
        await AnnualPlanService.saveConfig(userId, year, draft, tx as never);
        return free;
      });
      // Read after commit: inside the transaction the service reads the saved result elsewhere
      const saved = JSON.parse(JSON.stringify(await AnnualPlanService.getConfig(userId, year)));
      return { saved, available };
    } catch (err) {
      if (!isWriteConflict(err) || attempt >= 2) throw err;
    }
  }
};
