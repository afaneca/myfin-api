import { describe, expect, test } from 'vitest';
import {
  InternalApiError,
  MCP_READ_ROUTES,
  MCP_WRITE_ROUTES,
  createInternalApi,
  isRefusedRoute,
} from '../../../src/mcp/internalApi.js';
import { routeGroups } from '../../../src/routes/routeDefinitions.js';

const api = createInternalApi({ userId: 1n, username: 'someone' }, { allowWrites: true });

describe('in-process REST calls for MCP tools', () => {
  test.each([
    'POST /users/',
    'PUT /users/changePW/',
    'POST /auth/',
    'GET /user/backup',
    'PUT /user/restore',
    'POST /setup/init',
    'GET /user/mcp/',
    'POST /user/mcp/tokens',
    'POST /validity/',
  ])('%s is refused', async (route) => {
    expect(isRefusedRoute(route)).toBe(true);
    await expect(api.call(route as never)).rejects.toBeInstanceOf(InternalApiError);
    await expect(api.call(route as never)).rejects.toMatchObject({ status: 403 });
  });

  test('routes outside the allowlist are refused even when they exist', async () => {
    await expect(api.call('DELETE /accounts/')).rejects.toMatchObject({ status: 403 });
    await expect(api.call('GET /rules/')).rejects.toMatchObject({ status: 403 });
  });

  test('every allowlisted route exists and none is a refused route', () => {
    const registered = new Set(
      routeGroups.flatMap((group) =>
        group.routes.map((route) => `${route.method.toUpperCase()} ${group.basePath}${route.path}`)
      )
    );
    for (const route of [...MCP_READ_ROUTES, ...MCP_WRITE_ROUTES]) {
      expect(registered.has(route), route).toBe(true);
      expect(isRefusedRoute(route), route).toBe(false);
    }
  });

  test('read routes are all GET except the rules engine suggestion', () => {
    const nonGet = [...MCP_READ_ROUTES].filter((route) => !route.startsWith('GET '));
    expect(nonGet).toEqual(['POST /trxs/auto-cat-trx']);
  });
});
