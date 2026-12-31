import type { RequestHandler } from 'express';
import { routeGroups } from '../routes/routeDefinitions.js';
import { type InternalSession, attachInternalSession } from '../utils/internalSession.js';

/**
 * Runs REST controllers in-process for MCP tools. The user that the MCP token belongs to is
 * attached to the request in memory, so the controllers' own validation and ownership checks run
 * exactly as they do for the web and mobile apps. Nothing goes over the network and the rate
 * limiter does not see these calls.
 */

export type RouteKey = `${'GET' | 'POST' | 'PUT' | 'DELETE'} /${string}`;

/** Routes MCP tools may call. Anything else is refused, whatever the tool asks for. */
export const MCP_READ_ROUTES = new Set<RouteKey>([
  'GET /accounts/',
  'GET /accounts/stats/balance-snapshots/',
  'GET /user/categoriesEntitiesTags',
  'GET /trxs/filteredByPage/:page',
  'GET /trxs/inMonthAndCategory',
  'POST /trxs/auto-cat-trx',
  'POST /trxs/import/step1',
  'GET /budgets/list/summary',
  'GET /budgets/filteredByPage/:page',
  'GET /budgets/:id',
  'GET /budgets/annual/:year',
  'GET /budgets/annual/:year/summary',
  'GET /budgets/annual/:year/config',
  'GET /stats/userStats',
  'GET /stats/dashboard/month-by-month',
  'GET /stats/dashboard/month-expenses-income-distribution',
  'GET /stats/category-expenses-evolution',
  'GET /stats/category-income-evolution',
  'GET /stats/year-by-year-income-expense-distribution',
  'GET /stats/stats/monthly-patrimony-projections',
  'GET /invest/assets/summary',
  'GET /invest/assets/stats',
  'GET /invest/trx/filteredByPage/:page',
  'GET /goals/',
]);

/**
 * Routes only write tools may call, and only for grants with full access. Deletes are limited to
 * single transactions and investment transactions: accounts, categories, entities, tags, budgets
 * and assets can't be deleted.
 */
export const MCP_WRITE_ROUTES = new Set<RouteKey>([
  'POST /trxs/step1',
  'DELETE /trxs/',
  'POST /cats/',
  'POST /entities/',
  'POST /tags/',
  'PUT /budgets/:id',
  'PUT /budgets/annual/:year/config',
  'PUT /invest/assets/:id/value',
  'POST /invest/trx/',
  'DELETE /invest/trx/:id',
]);

/** Never reachable from MCP, even if added to an allowlist by mistake. */
const REFUSED_PREFIXES = [
  '/users',
  '/auth',
  '/validity',
  '/setup',
  '/user/backup',
  '/user/restore',
  '/user/mcp',
];

export class InternalApiError extends Error {
  status: number;
  rationale?: string;

  constructor(status: number, message: string, rationale?: string) {
    super(message);
    this.status = status;
    this.rationale = rationale;
  }
}

/**
 * For tools that call a service directly: its errors (APIError, with an HTTP status) are reported
 * like a REST call's. Use as `.catch(rethrowServiceError)`.
 */
export const rethrowServiceError = (err: unknown): never => {
  const apiError = err as { code?: unknown; message: string; rationale?: string };
  if (typeof apiError?.code === 'number') {
    throw new InternalApiError(apiError.code, apiError.message, apiError.rationale);
  }
  throw err;
};

type HandlerEntry = { handler: RequestHandler; template: string };

let handlerIndex: Map<string, HandlerEntry> | undefined;

const getHandlerIndex = () => {
  if (handlerIndex) return handlerIndex;
  handlerIndex = new Map();
  for (const group of routeGroups) {
    for (const route of group.routes) {
      const handler = group.controller[route.handlerName];
      if (typeof handler !== 'function') continue;
      const path = `${group.basePath}${route.path === '/' ? '/' : route.path}`;
      const key = `${route.method.toUpperCase()} ${path}`;
      if (!handlerIndex.has(key)) handlerIndex.set(key, { handler, template: path });
    }
  }
  return handlerIndex;
};

export const isRefusedRoute = (key: string) => {
  const path = key.slice(key.indexOf(' ') + 1);
  return REFUSED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
};

export type InternalRequest = {
  params?: Record<string, string | number | bigint>;
  query?: Record<string, string | number | boolean | bigint | undefined>;
  body?: Record<string, unknown>;
};

const stringifyValues = (values: Record<string, unknown> = {}) => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) result[key] = String(value);
  }
  return result;
};

/** Plain JSON, as the HTTP client would have seen it (BigInts already converted). */
const toPlainJson = (value: unknown) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

export type InternalApiResult<T> = {
  data: T;
  /** Values the controller left in res.locals, such as the id of a created record. */
  locals: Record<string, unknown>;
};

export type InternalApiCaller = {
  call: <T = unknown>(route: RouteKey, request?: InternalRequest) => Promise<T>;
  callWithLocals: <T = unknown>(
    route: RouteKey,
    request?: InternalRequest
  ) => Promise<InternalApiResult<T>>;
};

export const createInternalApi = (
  session: InternalSession,
  options: { allowWrites: boolean }
): InternalApiCaller => {
  const callWithLocals = async <T>(
    route: RouteKey,
    request: InternalRequest = {}
  ): Promise<InternalApiResult<T>> => {
    const allowed =
      MCP_READ_ROUTES.has(route) || (options.allowWrites && MCP_WRITE_ROUTES.has(route));
    if (!allowed || isRefusedRoute(route)) {
      throw new InternalApiError(403, `Route ${route} is not available to MCP tools.`);
    }
    const entry = getHandlerIndex().get(route);
    if (!entry) throw new InternalApiError(500, `Route ${route} is not registered.`);

    const method = route.slice(0, route.indexOf(' '));
    const headers: Record<string, string> = {};
    const req = attachInternalSession(
      {
        method,
        url: entry.template,
        path: entry.template,
        params: stringifyValues(request.params),
        query: stringifyValues(request.query),
        body: request.body ?? {},
        headers,
        get: (name: string) => headers[name.toLowerCase()],
        header: (name: string) => headers[name.toLowerCase()],
      },
      session
    );

    const locals: Record<string, unknown> = {};
    return new Promise<InternalApiResult<T>>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      let statusCode = 200;
      const res = {
        locals,
        status(code: number) {
          statusCode = code;
          return res;
        },
        json(body: unknown) {
          settle(() => {
            if (statusCode >= 400) reject(new InternalApiError(statusCode, String(body)));
            else resolve({ data: toPlainJson(body) as T, locals: toPlainJson(locals) ?? {} });
          });
          return res;
        },
        send(body: unknown) {
          return res.json(body);
        },
        end() {
          return res.json(undefined);
        },
        set: () => res,
        setHeader: () => res,
        header: () => res,
      };
      const next = (err?: unknown) => {
        settle(() => {
          const error = err as
            | { code?: unknown; name?: string; message?: string; rationale?: string }
            | undefined;
          if (typeof error?.code === 'number') {
            reject(
              new InternalApiError(error.code, error.message || 'Request failed.', error.rationale)
            );
          } else if (error?.name === 'ValidationError') {
            reject(new InternalApiError(400, error.message));
          } else {
            reject(new InternalApiError(500, 'Internal error.'));
          }
        });
      };
      Promise.resolve(entry.handler(req as never, res as never, next))
        .then(() =>
          settle(() => reject(new InternalApiError(500, `Route ${route} sent no response.`)))
        )
        .catch((err) => next(err));
    });
  };

  return {
    callWithLocals,
    call: async <T>(route: RouteKey, request?: InternalRequest) =>
      (await callWithLocals<T>(route, request)).data,
  };
};
