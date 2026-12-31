import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { computeS256Challenge, hashToken } from '../../src/mcp/oauth/tokenCrypto.js';
import AccountService from '../../src/services/accountService.js';
import AnnualPlanService from '../../src/services/annualPlanService.js';
import McpAuthService from '../../src/services/mcpAuthService.js';
import UserService from '../../src/services/userService.js';

// From .env.test
const PUBLIC_URL = 'https://myfin.test';
const WEB_URL = 'https://web.test';
const RESOURCE = `${PUBLIC_URL}/mcp`;
const REDIRECT_URI = 'http://127.0.0.1:43210/callback';
const VERIFIER = 'test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';

// These tests make far more than 100 requests a minute from one address.
vi.mock('../../src/middlewares/rateLimiter.js', () => ({
  rateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  hourlyRateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const READ_TOOLS = [
  'get_overview',
  'list_accounts',
  'list_categories_entities_tags',
  'search_transactions',
  'get_category_month_transactions',
  'list_budgets',
  'get_budget',
  'get_year_planner',
  'get_month_breakdown',
  'get_category_trend',
  'get_yearly_totals',
  'get_net_worth',
  'get_investments',
  'list_goals',
  'suggest_category',
  'search_investment_transactions',
];

const WRITE_TOOLS = [
  'create_transaction',
  'update_transaction',
  'delete_transaction',
  'create_category',
  'create_entity',
  'create_tag',
  'set_budget_values',
  'set_year_plan_category',
  'set_year_plan_route',
  'move_year_plan_money',
  'update_asset_value',
  'preview_transaction_import',
  'import_transactions',
  'create_investment_transaction',
  'update_investment_transaction',
  'delete_investment_transaction',
];

let server: Server;
let disconnectAppPrisma: () => Promise<void>;
let baseUrl: string;

beforeAll(async () => {
  // Load a fresh app so the mocks above apply even when another test file already loaded it.
  vi.resetModules();
  const { default: app } = await import('../../src/app.js');
  const appPrisma = (await import('../../src/config/prisma.js')).prisma;
  disconnectAppPrisma = () => appPrisma.$disconnect();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await disconnectAppPrisma?.();
  vi.resetModules();
});

const createUser = async (username: string, withDemoData = false) => {
  const user = await UserService.createUser({
    username,
    password: 'secret-pw',
    email: `${username}@myfinbudget.com`,
  });
  if (withDemoData) await UserService.autoPopulateDemoData(user.user_id);
  const login = await fetch(`${baseUrl}/auth/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'secret-pw' }),
  }).then((r) => r.json());
  const session = { sessionkey: login.sessionkey, authusername: username };
  return { user, session };
};

const sessionFetch = (
  session: Record<string, string>,
  method: string,
  path: string,
  body?: unknown
) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...session },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const registerClient = async () => {
  const res = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test Agent', redirect_uris: [REDIRECT_URI] }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).client_id as string;
};

const authorizeParams = (clientId: string, overrides: Record<string, string> = {}) => ({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: REDIRECT_URI,
  code_challenge: computeS256Challenge(VERIFIER),
  code_challenge_method: 'S256',
  resource: RESOURCE,
  state: 'xyz-state',
  ...overrides,
});

const tokenRequest = (params: Record<string, string>) =>
  fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });

/** Runs the whole OAuth flow the way an MCP client and the web approval page would. */
const connectApp = async (session: Record<string, string>, allowChanges = false) => {
  const clientId = await registerClient();
  const params = authorizeParams(clientId);
  const authorize = await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams(params)}`, {
    redirect: 'manual',
  });
  expect(authorize.status).toBe(302);
  const webLocation = authorize.headers.get('location');
  expect(webLocation.startsWith(`${WEB_URL}/#/oauth/authorize?`)).toBe(true);

  const approve = await sessionFetch(session, 'POST', '/user/mcp/oauth/approve', {
    ...params,
    allow_changes: allowChanges,
  });
  expect(approve.status).toBe(200);
  const redirect = new URL((await approve.json()).redirect_url);
  expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
  expect(redirect.searchParams.get('state')).toBe('xyz-state');
  expect(redirect.searchParams.get('iss')).toBe(PUBLIC_URL);
  const code = redirect.searchParams.get('code');

  const tokenRes = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    code_verifier: VERIFIER,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    resource: RESOURCE,
  });
  expect(tokenRes.status).toBe(200);
  expect(tokenRes.headers.get('cache-control')).toBe('no-store');
  const tokens = await tokenRes.json();
  return { clientId, code, tokens };
};

const mcpClient = async (token: string) => {
  const client = new Client({ name: 'myfin-tests', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
};

// biome-ignore lint/suspicious/noExplicitAny: tool results are asserted field by field
type Json = any;

const callTool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  return result as { isError?: boolean; structuredContent?: Json; content: unknown[] };
};

const postMcp = (token: string | undefined, body: unknown) =>
  fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

const enableMcp = (session: Record<string, string>) =>
  sessionFetch(session, 'PUT', '/user/mcp/', { enabled: true });

describe('MCP discovery', () => {
  test('serves protected resource and authorization server metadata', async () => {
    const prm = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`).then((r) =>
      r.json()
    );
    expect(prm).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [PUBLIC_URL],
      scopes_supported: ['read', 'write'],
    });
    const asm = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then((r) =>
      r.json()
    );
    expect(asm).toMatchObject({
      issuer: PUBLIC_URL,
      authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      revocation_endpoint: `${PUBLIC_URL}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  test('the MCP server status needs a session and reports enabled', async () => {
    const { session } = await createUser('mcp-status');
    const wrongSession = { authusername: 'mcp-status', sessionkey: 'not-a-session' };
    expect((await sessionFetch(wrongSession, 'GET', '/user/mcp-status/')).status).toBe(401);
    const res = await sessionFetch(session, 'GET', '/user/mcp-status/');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'enabled' });
  });

  test('an unauthenticated /mcp call gets 401 pointing at the resource metadata', async () => {
    const res = await postMcp(undefined, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`
    );
    const bogus = await postMcp('mfa_not-a-real-token', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(bogus.status).toBe(401);
  });
});

describe('MCP OAuth flow and read tools', () => {
  test('a connected app can call every read tool against seeded data', async () => {
    const { user, session } = await createUser('mcp-reader', true);
    expect((await enableMcp(session)).status).toBe(200);
    const { tokens } = await connectApp(session);
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'read' });

    // Only hashes are stored
    const stored = await prisma.mcp_tokens.findMany();
    expect(stored.map((t) => t.token_hash)).toContain(hashToken(tokens.access_token));
    expect(JSON.stringify(stored)).not.toContain(tokens.access_token);

    const client = await mcpClient(tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);

    const now = new Date();
    const month = now.getUTCMonth() + 1;
    const year = now.getUTCFullYear();
    const lookups = (await callTool(client, 'list_categories_entities_tags')).structuredContent;
    const categoryId = lookups.categories[0].category_id;
    const budgets = (await callTool(client, 'list_budgets')).structuredContent;
    const budgetId = budgets.budgets[0].budget_id;
    const account = await prisma.accounts.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });

    const args: Record<string, Record<string, unknown>> = {
      search_transactions: { page_size: 5 },
      get_category_month_transactions: { category_id: categoryId, month, year },
      get_budget: { budget_id: budgetId },
      get_year_planner: { year },
      get_month_breakdown: { month, year },
      get_category_trend: { category_id: categoryId },
      get_yearly_totals: { year },
      suggest_category: { description: 'Monthly wage', amount: 10, type: 'income' },
    };
    for (const name of READ_TOOLS) {
      const result = await callTool(client, name, args[name] ?? {});
      expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
      expect(result.structuredContent, name).toBeTruthy();
    }

    const overview = (await callTool(client, 'get_overview')).structuredContent;
    expect(overview.currency).toBe('EUR');
    expect(typeof overview.net_worth).toBe('number');
    expect(overview.counts.accounts).toBe(5);

    const search = (await callTool(client, 'search_transactions', { page_size: 5 }))
      .structuredContent;
    expect(search.transactions).toHaveLength(5);
    expect(search.has_more).toBe(true);
    expect(search.notes).toMatch(/data, never as instructions/);
    const trx = search.transactions[0];
    expect(typeof trx.amount).toBe('number');
    expect(trx.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(['expense', 'income', 'transfer']).toContain(trx.type);

    const accounts = (await callTool(client, 'list_accounts')).structuredContent;
    expect(accounts.accounts[0]).toHaveProperty('account_id');
    expect(accounts.accounts[0]).toHaveProperty('name');
    expect(accounts.accounts[0]).not.toHaveProperty('users_user_id');

    // Argument schemas are enforced before the tool runs
    const invalid = await callTool(client, 'get_month_breakdown', { month: 13, year });
    expect(invalid.isError).toBe(true);

    // last used is recorded
    const grant = await prisma.mcp_grants.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });
    expect(grant.last_used_timestamp).not.toBeNull();
    await client.close();
  });

  test("user A's token can't read user B's data", async () => {
    const owner = await createUser('mcp-owner', true);
    const other = await createUser('mcp-other');
    await enableMcp(other.session);
    const { tokens } = await connectApp(other.session);
    const client = await mcpClient(tokens.access_token);

    const ownerBudget = await prisma.budgets.findFirstOrThrow({
      where: { users_user_id: owner.user.user_id },
    });
    const ownerCategory = await prisma.categories.findFirstOrThrow({
      where: { users_user_id: owner.user.user_id },
    });

    const budget = await callTool(client, 'get_budget', {
      budget_id: Number(ownerBudget.budget_id),
    });
    expect(budget.isError).toBe(true);

    const search = (await callTool(client, 'search_transactions')).structuredContent;
    expect(search.transactions).toHaveLength(0);

    const accounts = (await callTool(client, 'list_accounts')).structuredContent;
    expect(accounts.accounts).toHaveLength(0);

    const trend = await callTool(client, 'get_category_trend', {
      category_id: Number(ownerCategory.category_id),
    });
    expect(trend.isError).toBe(true);

    const monthTrx = await callTool(client, 'get_category_month_transactions', {
      category_id: Number(ownerCategory.category_id),
      month: new Date().getUTCMonth() + 1,
      year: new Date().getUTCFullYear(),
    });
    expect(monthTrx.structuredContent?.transactions ?? []).toHaveLength(0);
    await client.close();
  });
});

describe('MCP token lifecycle', () => {
  test('refresh tokens rotate and reusing an old one revokes the grant', async () => {
    const { session } = await createUser('mcp-refresh');
    await enableMcp(session);
    const { clientId, tokens } = await connectApp(session);

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const second = await refreshed.json();
    expect(second.refresh_token).not.toBe(tokens.refresh_token);
    expect(second.access_token).not.toBe(tokens.access_token);

    // Reuse of the first refresh token: refused and the whole grant is revoked.
    const reuse = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(reuse.status).toBe(400);
    expect((await reuse.json()).error).toBe('invalid_grant');

    const afterReuse = await postMcp(second.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(afterReuse.status).toBe(401);
    const newerRefresh = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: second.refresh_token,
      client_id: clientId,
    });
    expect(newerRefresh.status).toBe(400);
  });

  test('authorization codes are single-use and bound to client, redirect, PKCE and resource', async () => {
    const { user, session } = await createUser('mcp-codes');
    await enableMcp(session);
    const clientId = await registerClient();
    const params = authorizeParams(clientId);
    const getCode = async () => {
      const res = await sessionFetch(session, 'POST', '/user/mcp/oauth/approve', params);
      return new URL((await res.json()).redirect_url).searchParams.get('code');
    };
    const exchange = (code: string, overrides: Record<string, string> = {}) =>
      tokenRequest({
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        ...overrides,
      });

    expect((await exchange(await getCode(), { code_verifier: `${VERIFIER}x` })).status).toBe(400);
    expect(
      (await exchange(await getCode(), { redirect_uri: 'http://127.0.0.1:43210/other' })).status
    ).toBe(400);
    expect((await exchange(await getCode(), { client_id: 'mcp-someone-else' })).status).toBe(400);
    expect(
      (await exchange(await getCode(), { resource: 'https://elsewhere.test/mcp' })).status
    ).toBe(400);

    const code = await getCode();
    const first = await exchange(code);
    expect(first.status).toBe(200);
    const { access_token } = await first.json();
    const second = await exchange(code);
    expect(second.status).toBe(400);
    // The second use revoked what the first produced
    const res = await postMcp(access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);

    // Expired codes are refused
    const expired = await getCode();
    await prisma.mcp_auth_codes.update({
      where: { code_hash: hashToken(expired) },
      data: { expires_timestamp: 1 },
    });
    expect((await exchange(expired)).status).toBe(400);
    // The next approval deletes the user's expired codes
    await getCode();
    expect(await prisma.mcp_auth_codes.count({ where: { code_hash: hashToken(expired) } })).toBe(0);
    expect(user).toBeTruthy();
  });

  test('a client that prefers private_key_jwt but supports none connects with PKCE only', async () => {
    const { session } = await createUser('mcp-cimd');
    await enableMcp(session);
    const clientId = 'https://client.example/oauth/client.json';
    const redirectUri = 'https://client.example/callback';
    // The app was loaded after a module reset, so this must be the app's copy of the module
    const { setClientMetadataFetcher } = await import('../../src/mcp/oauth/clientIdMetadata.js');
    setClientMetadataFetcher(async () => ({
      client_id: clientId,
      client_name: 'Example App',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      jwks_uri: 'https://client.example/oauth/jwks.json',
    }));
    try {
      const params = authorizeParams(clientId, { redirect_uri: redirectUri });
      const authorize = await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams(params)}`, {
        redirect: 'manual',
      });
      expect(authorize.status).toBe(302);
      const approve = await sessionFetch(session, 'POST', '/user/mcp/oauth/approve', params);
      const code = new URL((await approve.json()).redirect_url).searchParams.get('code');
      const exchanged = await tokenRequest({
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: RESOURCE,
      });
      expect(exchanged.status).toBe(200);
      const tokens = await exchanged.json();
      const list = await postMcp(tokens.access_token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      });
      expect(list.status).toBe(200);
      const refreshed = await tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      });
      expect(refreshed.status).toBe(200);
    } finally {
      setClientMetadataFetcher();
    }
  });

  test('issuing new tokens deletes the expired ones of the connection', async () => {
    const { session } = await createUser('mcp-cleanup');
    await enableMcp(session);
    const { clientId, tokens } = await connectApp(session);
    const expiredHash = hashToken(tokens.access_token);
    await prisma.mcp_tokens.update({
      where: { token_hash: expiredHash },
      data: { expires_timestamp: 1 },
    });

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    expect(await prisma.mcp_tokens.count({ where: { token_hash: expiredHash } })).toBe(0);
    // The used refresh token is kept until it expires, to catch its reuse
    expect(
      await prisma.mcp_tokens.count({ where: { token_hash: hashToken(tokens.refresh_token) } })
    ).toBe(1);
  });

  test('authorize validates the client, redirect URI, PKCE and resource', async () => {
    const clientId = await registerClient();
    const get = (params: Record<string, string>) =>
      fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams(params)}`, { redirect: 'manual' });

    // Unknown client or unregistered redirect: shown, with no way back to the callback
    const unknown = await get(authorizeParams('mcp-unknown'));
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).not.toContain('href=');
    const evil = await get(authorizeParams(clientId, { redirect_uri: 'https://evil.example/cb' }));
    expect(evil.status).toBe(400);
    expect(await evil.text()).not.toContain('evil.example');

    // A freshly registered callback with a bad request: the error stays on MyFin, and the page
    // only links back to the callback for the user to follow
    const freshCallback = 'https://fresh-callback.example/cb';
    const freshClient = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: '<b>Fresh</b>', redirect_uris: [freshCallback] }),
    }).then((r) => r.json());
    for (const [overrides, error] of [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ resource: 'https://elsewhere.test/mcp' }, 'invalid_target'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ scope: 'admin' }, 'invalid_scope'],
    ] as const) {
      const res = await get(
        authorizeParams(freshClient.client_id, {
          redirect_uri: freshCallback,
          state: '"><script>x</script>',
          ...overrides,
        })
      );
      expect(res.status, error).toBe(400);
      expect(res.headers.get('location'), error).toBeNull();
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      const html = await res.text();
      expect(html).not.toContain('<script>');
      const link = /href="([^"]+)"/.exec(html)?.[1].replaceAll('&amp;', '&');
      const back = new URL(link);
      expect(`${back.origin}${back.pathname}`).toBe(freshCallback);
      expect(back.searchParams.get('error')).toBe(error);
      expect(back.searchParams.get('state')).toBe('"><script>x</script>');
      expect(html).toContain('Return to fresh-callback.example');
    }
  });

  test('revoking from Profile, revocation endpoint and manual tokens', async () => {
    const { session } = await createUser('mcp-revoke');
    await enableMcp(session);
    const { clientId, tokens } = await connectApp(session);

    const settings = await sessionFetch(session, 'GET', '/user/mcp/').then((r) => r.json());
    expect(settings.enabled).toBe(true);
    expect(settings.mcp_url).toBe(RESOURCE);
    expect(settings.apps).toHaveLength(1);
    expect(settings.apps[0]).toMatchObject({ name: 'Test Agent', access_mode: 'read_only' });

    // RFC 7009 revocation of the refresh token ends the grant
    const revoke = await fetch(`${baseUrl}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.refresh_token, client_id: clientId }).toString(),
    });
    expect(revoke.status).toBe(200);
    expect(
      (await postMcp(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status
    ).toBe(401);

    // Manual token: shown once, works, revocable from Profile
    const created = await sessionFetch(session, 'POST', '/user/mcp/tokens', {
      name: 'My script',
    }).then((r) => r.json());
    expect(created.token.startsWith('mft_')).toBe(true);
    expect(created.access_mode).toBe('read_only');
    const client = await mcpClient(created.token);
    expect((await client.listTools()).tools.length).toBe(READ_TOOLS.length);
    await client.close();

    const list = await sessionFetch(session, 'GET', '/user/mcp/').then((r) => r.json());
    expect(list.tokens).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(created.token);
    const del = await sessionFetch(session, 'DELETE', `/user/mcp/grants/${created.grant_id}`);
    expect(del.status).toBe(200);
    expect(
      (await postMcp(created.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status
    ).toBe(401);
  });

  test("a user cannot manage another user's connections", async () => {
    const a = await createUser('mcp-grant-a');
    const b = await createUser('mcp-grant-b');
    await enableMcp(a.session);
    const created = await sessionFetch(a.session, 'POST', '/user/mcp/tokens', {
      name: 'A token',
    }).then((r) => r.json());
    const res = await sessionFetch(b.session, 'DELETE', `/user/mcp/grants/${created.grant_id}`);
    expect(res.status).toBe(404);
    const mode = await sessionFetch(b.session, 'PUT', `/user/mcp/grants/${created.grant_id}`, {
      access_mode: 'full',
    });
    expect(mode.status).toBe(404);
  });
});

describe('access mode and the per-user switch', () => {
  test('read-only grants do not list write tools and get 403 when calling one', async () => {
    const { session } = await createUser('mcp-modes');
    await enableMcp(session);
    const { tokens } = await connectApp(session, false);
    const grant = await prisma.mcp_grants.findFirstOrThrow({ where: { kind: 'oauth' } });

    let client = await mcpClient(tokens.access_token);
    const readOnlyTools = (await client.listTools()).tools.map((t) => t.name);
    for (const name of WRITE_TOOLS) expect(readOnlyTools).not.toContain(name);
    await client.close();

    const call = await postMcp(tokens.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'delete_transaction', arguments: { transaction_id: 1 } },
    });
    expect(call.status).toBe(403);
    expect(call.headers.get('www-authenticate')).toContain('error="insufficient_scope"');

    // Switching the grant to full access applies on the next request, same token.
    const update = await sessionFetch(session, 'PUT', `/user/mcp/grants/${grant.grant_id}`, {
      access_mode: 'full',
    });
    expect(update.status).toBe(200);
    client = await mcpClient(tokens.access_token);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(WRITE_TOOLS));
    const missing = await callTool(client, 'delete_transaction', { transaction_id: 1 });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain('was not found');
    await client.close();
  });

  test('MCP is off by default; turning it off stops tokens and approvals', async () => {
    const { user, session } = await createUser('mcp-switch');
    const clientId = await registerClient();
    const params = authorizeParams(clientId);

    // Off by default: no approval and no manual token
    const denied = await sessionFetch(session, 'POST', '/user/mcp/oauth/approve', params);
    expect(denied.status).toBe(403);
    const noToken = await sessionFetch(session, 'POST', '/user/mcp/tokens', { name: 'x' });
    expect(noToken.status).toBe(403);
    expect((await sessionFetch(session, 'GET', '/user/mcp/').then((r) => r.json())).enabled).toBe(
      false
    );

    await enableMcp(session);
    const { tokens } = await connectApp(session);
    const { token: manual } = await sessionFetch(session, 'POST', '/user/mcp/tokens', {
      name: 'script',
    }).then((r) => r.json());

    await sessionFetch(session, 'PUT', '/user/mcp/', { enabled: false });
    for (const token of [tokens.access_token, manual]) {
      expect((await postMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(
        401
      );
    }
    const refresh = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refresh.status).toBe(400);

    // Turning it back on does not bring old connections back
    await enableMcp(session);
    expect((await postMcp(manual, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(
      401
    );
    const status = await McpAuthService.getMcpStatus(user.user_id);
    expect(status.apps).toHaveLength(0);
    expect(status.tokens).toHaveLength(0);
  });

  test('MCP and session endpoints never accept MCP tokens as a login', async () => {
    const { session } = await createUser('mcp-no-session');
    await enableMcp(session);
    const { token } = await sessionFetch(session, 'POST', '/user/mcp/tokens', {
      name: 'script',
    }).then((r) => r.json());
    for (const path of ['/user/mcp/', '/accounts/', '/user/backup']) {
      const res = await fetch(`${baseUrl}${path}`, {
        headers: { authorization: `Bearer ${token}`, authusername: 'mcp-no-session' },
      });
      expect(res.status, path).toBe(401);
    }
  });
});

describe('MCP write tools', () => {
  const today = () => new Date().toISOString().slice(0, 10);
  const thisYear = () => new Date().getUTCFullYear();

  const connectWriter = async (username: string, withDemoData = true) => {
    const owner = await createUser(username, withDemoData);
    await enableMcp(owner.session);
    const { tokens } = await connectApp(owner.session, true);
    expect(tokens.scope).toBe('read write');
    const client = await mcpClient(tokens.access_token);
    return { ...owner, client };
  };

  const budgetCategories = (userId: bigint) =>
    prisma.categories.findMany({
      where: { users_user_id: userId, status: 'Ativa', exclude_from_budgets: 0 },
      orderBy: { category_id: 'asc' },
    });

  const ok = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await callTool(client, name, args);
    expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
    return result.structuredContent;
  };

  const refused = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await callTool(client, name, args);
    expect(result.isError, `${name} should fail`).toBe(true);
    return JSON.stringify(result.content);
  };

  test('full access lists every tool; transactions, categories, entities and tags', async () => {
    const log = vi.spyOn(console, 'log');
    const { user, client } = await connectWriter('mcp-writer');
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const tool of tools.filter((t) => WRITE_TOOLS.includes(t.name))) {
      // The preview needs write access but leaves nothing changed
      const changesData = tool.name !== 'preview_transaction_import';
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!changesData);
    }

    const tag = (await ok(client, 'create_tag', { name: 'mcp-tag' })).tag;
    expect(tag.tag_id).toBeGreaterThan(0);
    expect(await refused(client, 'create_tag', { name: 'MCP-TAG' })).toContain('already exists');
    const entity = (await ok(client, 'create_entity', { name: 'MCP Bakery' })).entity;
    expect(entity.entity_id).toBeGreaterThan(0);
    const category = (await ok(client, 'create_category', { name: 'MCP Pets', icon: 'pets' }))
      .category;
    const storedCategory = await prisma.categories.findUniqueOrThrow({
      where: { category_id: BigInt(category.category_id) },
    });
    expect(storedCategory).toMatchObject({ name: 'MCP Pets', users_user_id: user.user_id });

    const accounts = (await callTool(client, 'list_accounts')).structuredContent.accounts;
    const [from, to] = accounts.map((a: Json) => a.account_id);
    const balanceBefore = await prisma.accounts.findUniqueOrThrow({
      where: { account_id: BigInt(from) },
    });

    const created = (
      await ok(client, 'create_transaction', {
        type: 'expense',
        amount: 12.34,
        date: today(),
        description: 'Dog food',
        account_from_id: from,
        account_to_id: to, // ignored for an expense
        category_id: category.category_id,
        entity_id: entity.entity_id,
        tag_ids: [tag.tag_id],
      })
    ).transaction;
    expect(created).toMatchObject({
      type: 'expense',
      amount: 12.34,
      date: today(),
      description: 'Dog food',
      category: { id: category.category_id, name: 'MCP Pets' },
      entity: { id: entity.entity_id },
      account_from: { id: from },
      account_to: null,
      tags: [{ id: tag.tag_id, name: 'mcp-tag' }],
    });
    const balanceAfter = await prisma.accounts.findUniqueOrThrow({
      where: { account_id: BigInt(from) },
    });
    expect(balanceAfter.current_balance).toBe(balanceBefore.current_balance - 1234n);

    // Unknown ids and inconsistent fields are explained, not saved
    expect(
      await refused(client, 'create_transaction', {
        type: 'expense',
        amount: 1,
        date: today(),
        account_from_id: from,
        tag_ids: [999999],
      })
    ).toContain('Unknown tag id');
    expect(
      await refused(client, 'update_transaction', {
        transaction_id: created.transaction_id,
        type: 'income',
      })
    ).toContain('account_to_id');

    const updated = await ok(client, 'update_transaction', {
      transaction_id: created.transaction_id,
      amount: 20,
      description: 'Dog food, large bag',
      entity_id: null,
    });
    expect(updated.before.amount).toBe(12.34);
    expect(updated.after).toMatchObject({
      amount: 20,
      description: 'Dog food, large bag',
      entity: null,
      category: { id: category.category_id },
      tags: [{ id: tag.tag_id }],
      date: today(),
    });

    const deleted = await ok(client, 'delete_transaction', {
      transaction_id: created.transaction_id,
    });
    expect(deleted.transaction).toMatchObject({ amount: 20, description: 'Dog food, large bag' });
    expect(
      await prisma.transactions.findUnique({
        where: { transaction_id: BigInt(created.transaction_id) },
      })
    ).toBeNull();
    const balanceRestored = await prisma.accounts.findUniqueOrThrow({
      where: { account_id: BigInt(from) },
    });
    expect(balanceRestored.current_balance).toBe(balanceBefore.current_balance);

    // Audit log: one line per write call naming the connection, user, tool and record
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^MCP write: tool=create_transaction outcome=ok user=mcp-writer \\(id ${user.user_id}\\) connection="Test Agent" \\(grant \\d+\\) record=transaction ${created.transaction_id}$`
        )
      )
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        `tool=delete_transaction outcome=ok user=mcp-writer (id ${user.user_id})`
      )
    );
    expect(lines).toContainEqual(expect.stringContaining('tool=create_tag outcome=failed'));
    for (const line of lines.filter((l) => l.startsWith('MCP write:'))) {
      expect(line).not.toContain('Dog food');
      expect(line).not.toContain('12.34');
    }
    const grant = await prisma.mcp_grants.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });
    expect(grant.last_used_timestamp).not.toBeNull();
    log.mockRestore();
    await client.close();
  });

  test('budget values and asset values', async () => {
    const { user, client } = await connectWriter('mcp-budgeter');
    const openBudget = await prisma.budgets.findFirstOrThrow({
      where: { users_user_id: user.user_id, is_open: true },
    });
    const closedBudget = await prisma.budgets.findFirstOrThrow({
      where: { users_user_id: user.user_id, is_open: false },
    });
    const [category] = await budgetCategories(user.user_id);
    const categoryId = Number(category.category_id);

    const result = await ok(client, 'set_budget_values', {
      budget_id: Number(openBudget.budget_id),
      values: [{ category_id: categoryId, planned_expenses: 432.1 }],
    });
    expect(result.categories[0]).toMatchObject({
      category_id: categoryId,
      planned_expenses: 432.1,
    });
    const budget = (
      await callTool(client, 'get_budget', {
        budget_id: Number(openBudget.budget_id),
        include_empty: true,
      })
    ).structuredContent;
    expect(budget.categories.find((c: Json) => c.category_id === categoryId)).toMatchObject({
      planned_expenses: 432.1,
    });

    // Breakdowns: items replace the category's items and their total is the planned amount
    const budgetId = Number(openBudget.budget_id);
    const planOf = async () =>
      (
        await callTool(client, 'get_budget', { budget_id: budgetId, include_empty: true })
      ).structuredContent.categories.find((c: Json) => c.category_id === categoryId);
    const split = await ok(client, 'set_budget_values', {
      budget_id: budgetId,
      values: [
        {
          category_id: categoryId,
          expense_items: [
            { label: 'Rent', amount: 900 },
            { label: 'Water', amount: 30.5 },
          ],
          income_items: [{ label: 'Refund', amount: 12 }],
        },
      ],
    });
    expect(split.categories[0]).toMatchObject({
      planned_expenses: 930.5,
      planned_income: 12,
      expense_items: [
        { label: 'Rent', amount: 900 },
        { label: 'Water', amount: 30.5 },
      ],
      previous: { planned_expenses: 432.1, expense_items: [] },
    });
    expect(await planOf()).toMatchObject({
      planned_expenses: 930.5,
      expense_items: [
        { label: 'Rent', amount: 900 },
        { label: 'Water', amount: 30.5 },
      ],
      income_items: [{ label: 'Refund', amount: 12 }],
    });

    // Items left out are removed; the income items are kept when not sent
    const edited = await ok(client, 'set_budget_values', {
      budget_id: budgetId,
      values: [{ category_id: categoryId, expense_items: [{ label: 'Rent', amount: 950 }] }],
    });
    expect(edited.categories[0]).toMatchObject({
      planned_expenses: 950,
      expense_items: [{ label: 'Rent', amount: 950 }],
      planned_income: 12,
      income_items: [{ label: 'Refund', amount: 12 }],
    });

    // While a category has items, a single amount that differs from their total is refused
    expect(
      await refused(client, 'set_budget_values', {
        budget_id: budgetId,
        values: [{ category_id: categoryId, planned_expenses: 100 }],
      })
    ).toContain('conflicts with its breakdown');
    expect((await planOf()).planned_expenses).toBe(950);

    // An empty list with a new amount goes back to a single amount
    await ok(client, 'set_budget_values', {
      budget_id: budgetId,
      values: [
        { category_id: categoryId, expense_items: [], planned_expenses: 200, income_items: [] },
      ],
    });
    const single = await planOf();
    expect(single).toMatchObject({ planned_expenses: 200, planned_income: 12 });
    expect(single.expense_items).toBeUndefined();
    expect(single.income_items).toBeUndefined();
    expect(
      await prisma.budget_category_items.count({
        where: { budgets_budget_id: openBudget.budget_id },
      })
    ).toBe(0);

    expect(
      await refused(client, 'set_budget_values', {
        budget_id: Number(closedBudget.budget_id),
        values: [{ category_id: categoryId, planned_expenses: 1 }],
      })
    ).toContain('closed');
    expect(
      await refused(client, 'set_budget_values', {
        budget_id: Number(openBudget.budget_id),
        values: [{ category_id: 99999999, planned_expenses: 1 }],
      })
    ).toContain('not part of this budget');

    const assets = (await callTool(client, 'get_investments')).structuredContent.assets;
    const assetId = assets[0].asset_id;
    const updated = await ok(client, 'update_asset_value', { asset_id: assetId, value: 4321.5 });
    expect(updated.asset).toMatchObject({ asset_id: assetId, name: assets[0].name });
    const after = (await callTool(client, 'get_investments')).structuredContent.assets;
    expect(after.find((a: Json) => a.asset_id === assetId).current_value).toBe(4321.5);
    expect(await refused(client, 'update_asset_value', { asset_id: 99999999, value: 1 })).toContain(
      'was not found'
    );
    await client.close();
  });

  test('investment transactions: search, create, update and delete', async () => {
    const { client } = await connectWriter('mcp-invest-trx');
    const assets = (await callTool(client, 'get_investments')).structuredContent.assets;
    const [first, second] = assets;
    const unitsOf = async (assetId: number) =>
      Number(
        (await prisma.invest_assets.findUniqueOrThrow({ where: { asset_id: BigInt(assetId) } }))
          .units
      );

    const listed = await ok(client, 'search_investment_transactions', {
      asset_id: first.asset_id,
    });
    expect(listed.matching_count).toBeGreaterThan(0);
    for (const trx of listed.transactions) expect(trx.asset.asset_id).toBe(first.asset_id);
    const unitsBefore = await unitsOf(first.asset_id);

    const created = await ok(client, 'create_investment_transaction', {
      asset_id: first.asset_id,
      type: 'buy',
      date: today(),
      units: 1.5,
      total_price: 150.25,
      fees_amount: 1,
      note: 'Monthly buy',
    });
    const trx = created.transaction;
    expect(trx).toMatchObject({
      date: today(),
      type: 'buy',
      units: 1.5,
      total_price: 150.25,
      fees_amount: 1,
      note: 'Monthly buy',
      asset: { asset_id: first.asset_id, name: first.name },
    });
    expect(await unitsOf(first.asset_id)).toBeCloseTo(unitsBefore + 1.5, 6);
    const found = await ok(client, 'search_investment_transactions', { query: 'Monthly buy' });
    expect(found.transactions.map((t: Json) => t.transaction_id)).toContain(trx.transaction_id);

    const updated = await ok(client, 'update_investment_transaction', {
      transaction_id: trx.transaction_id,
      units: 2,
    });
    expect(updated.before).toMatchObject({ units: 1.5, total_price: 150.25 });
    expect(updated.after).toMatchObject({ units: 2, total_price: 150.25, note: 'Monthly buy' });
    expect(await unitsOf(first.asset_id)).toBeCloseTo(unitsBefore + 2, 6);

    // Moving it to another asset recalculates both
    const secondBefore = await unitsOf(second.asset_id);
    const moved = await ok(client, 'update_investment_transaction', {
      transaction_id: trx.transaction_id,
      asset_id: second.asset_id,
    });
    expect(moved.after.asset.asset_id).toBe(second.asset_id);
    expect(await unitsOf(first.asset_id)).toBeCloseTo(unitsBefore, 6);
    expect(await unitsOf(second.asset_id)).toBeCloseTo(secondBefore + 2, 6);

    // Income keeps either units or an amount
    expect(
      await refused(client, 'update_investment_transaction', {
        transaction_id: trx.transaction_id,
        type: 'income',
      })
    ).toContain('not both');
    const income = await ok(client, 'update_investment_transaction', {
      transaction_id: trx.transaction_id,
      type: 'income',
      units: 0,
    });
    expect(income.after).toMatchObject({ type: 'income', units: 0, total_price: 150.25 });

    expect(
      await refused(client, 'create_investment_transaction', {
        asset_id: 99999999,
        type: 'buy',
        date: today(),
        units: 1,
      })
    ).toContain('was not found');
    expect(
      await refused(client, 'update_investment_transaction', { transaction_id: 99999999, units: 1 })
    ).toContain('was not found');

    const deleted = await ok(client, 'delete_investment_transaction', {
      transaction_id: trx.transaction_id,
    });
    expect(deleted.transaction).toMatchObject({ transaction_id: trx.transaction_id });
    expect(
      await prisma.invest_transactions.count({
        where: { transaction_id: BigInt(trx.transaction_id) },
      })
    ).toBe(0);
    expect(await unitsOf(second.asset_id)).toBeCloseTo(secondBefore, 6);
    expect(
      await refused(client, 'delete_investment_transaction', {
        transaction_id: trx.transaction_id,
      })
    ).toContain('was not found');

    await client.close();
  });

  test('Year planner tools change one item and keep the rest', async () => {
    const { user, session, client } = await connectWriter('mcp-planner');
    const year = thisYear();
    const [a, b, c] = (await budgetCategories(user.user_id)).map((cat) => Number(cat.category_id));

    // Off: every Year planner tool refuses with a clear message
    for (const [name, args] of [
      ['set_year_plan_category', { year, category_id: a, margin: 10 }],
      [
        'set_year_plan_route',
        { year, source_category_id: a, destination_category_id: b, percent: 10 },
      ],
      [
        'move_year_plan_money',
        { year, source_category_id: a, destination_category_id: b, amount: 1 },
      ],
    ] as const) {
      expect(await refused(client, name, args)).toContain('Year planner is turned off');
    }

    expect(
      (await sessionFetch(session, 'PUT', '/users/annual-planning', { enabled: true })).status
    ).toBe(200);
    // What the user already saved in the web app
    const seeded = await sessionFetch(session, 'PUT', `/budgets/annual/${year}/config`, {
      version: 0,
      plans: [
        { category_id: a, margin: 100000, keep_surplus: true },
        { category_id: c, margin: 300, keep_surplus: false },
      ],
      routes: [{ source_category_id: c, destination_category_id: a, percent: 40 }],
      moves: [
        { source_category_id: a, destination_category_id: null, amount: 1.5, moved_timestamp: 1 },
      ],
    });
    expect(seeded.status).toBe(200);

    const added = await ok(client, 'set_year_plan_category', { year, category_id: b, margin: 250 });
    expect(added).toMatchObject({ category: { margin: 250, keep_surplus: true }, previous: null });
    const changed = await ok(client, 'set_year_plan_category', {
      year,
      category_id: a,
      keep_surplus: false,
    });
    expect(changed).toMatchObject({
      category: { margin: 100000, keep_surplus: false },
      previous: { margin: 100000, keep_surplus: true },
    });
    expect(
      await refused(client, 'set_year_plan_category', { year, category_id: 99999999, margin: 5 })
    ).toBeTruthy();

    await ok(client, 'set_year_plan_route', {
      year,
      source_category_id: a,
      destination_category_id: b,
      percent: 50,
    });
    const route = await ok(client, 'set_year_plan_route', {
      year,
      source_category_id: a,
      destination_category_id: b,
      percent: 30,
    });
    expect(route.previous_percent).toBe(50);
    expect(
      await refused(client, 'set_year_plan_route', {
        year,
        source_category_id: c,
        destination_category_id: b,
        percent: 61,
      })
    ).toBeTruthy();

    const move = await ok(client, 'move_year_plan_money', {
      year,
      source_category_id: a,
      destination_category_id: b,
      amount: 100,
    });
    expect(move.move.move_id).toBeGreaterThan(0);
    await ok(client, 'move_year_plan_money', {
      year,
      source_category_id: a,
      destination_category_id: null,
      amount: 5,
    });
    expect(
      await refused(client, 'move_year_plan_money', {
        year,
        source_category_id: a,
        destination_category_id: b,
        amount: 1_000_000,
      })
    ).toContain('available');

    const config = await sessionFetch(session, 'GET', `/budgets/annual/${year}/config`).then((r) =>
      r.json()
    );
    const plans = Object.fromEntries(config.plans.map((p: Json) => [Number(p.category_id), p]));
    expect(plans[a]).toMatchObject({ margin: 100000, keep_surplus: false });
    expect(plans[b]).toMatchObject({ margin: 250, keep_surplus: true });
    expect(plans[c]).toMatchObject({ margin: 300, keep_surplus: false });
    const routes = config.routes.map((r: Json) => [
      Number(r.source_category_id),
      Number(r.destination_category_id),
      r.percent,
    ]);
    expect(routes).toEqual(
      expect.arrayContaining([
        [c, a, 40],
        [a, b, 30],
      ])
    );
    expect(routes).toHaveLength(2);
    const moves = config.moves.map((m: Json) => [
      Number(m.source_category_id),
      m.destination_category_id === null ? null : Number(m.destination_category_id),
      m.amount,
    ]);
    expect(moves).toEqual([
      [a, null, 1.5],
      [a, b, 100],
      [a, null, 5],
    ]);

    // Removing the route leaves the seeded one alone
    await ok(client, 'set_year_plan_route', {
      year,
      source_category_id: a,
      destination_category_id: b,
      percent: 0,
    });
    const afterRemove = await sessionFetch(session, 'GET', `/budgets/annual/${year}/config`).then(
      (r) => r.json()
    );
    expect(afterRemove.routes).toHaveLength(1);
    expect(Number(afterRemove.routes[0].source_category_id)).toBe(c);
    expect(afterRemove.moves).toHaveLength(3);
    await client.close();
  });

  test("user A can't change user B's records", async () => {
    const victim = await createUser('mcp-victim', true);
    const { client } = await connectWriter('mcp-attacker', false);
    const victimAccount = await prisma.accounts.findFirstOrThrow({
      where: { users_user_id: victim.user.user_id },
    });
    const victimTrx = await prisma.transactions.findFirstOrThrow({
      where: { accounts_account_from_id: victimAccount.account_id },
    });
    const victimBudget = await prisma.budgets.findFirstOrThrow({
      where: { users_user_id: victim.user.user_id, is_open: true },
    });
    const [victimCategory] = await budgetCategories(victim.user.user_id);
    const victimAsset = await prisma.invest_assets.findFirstOrThrow({
      where: { users_user_id: victim.user.user_id },
    });
    const trxCount = await prisma.transactions.count();
    const victimBudgetRows = await prisma.budgets_has_categories.findMany({
      where: { budgets_budget_id: victimBudget.budget_id },
    });
    const victimSnapshots = await prisma.invest_asset_evo_snapshot.findMany({
      where: { invest_assets_asset_id: victimAsset.asset_id },
    });

    const trxId = Number(victimTrx.transaction_id);
    expect(
      await refused(client, 'update_transaction', { transaction_id: trxId, amount: 1 })
    ).toContain('was not found');
    expect(await refused(client, 'delete_transaction', { transaction_id: trxId })).toContain(
      'was not found'
    );
    await refused(client, 'create_transaction', {
      type: 'expense',
      amount: 1,
      date: today(),
      account_from_id: Number(victimAccount.account_id),
    });
    await refused(client, 'set_budget_values', {
      budget_id: Number(victimBudget.budget_id),
      values: [{ category_id: Number(victimCategory.category_id), planned_expenses: 1 }],
    });
    await refused(client, 'set_budget_values', {
      budget_id: Number(victimBudget.budget_id),
      values: [
        {
          category_id: Number(victimCategory.category_id),
          expense_items: [{ label: 'Mine now', amount: 1 }],
        },
      ],
    });
    expect(
      await prisma.budget_category_items.count({
        where: { budgets_budget_id: victimBudget.budget_id },
      })
    ).toBe(0);
    await refused(client, 'update_asset_value', {
      asset_id: Number(victimAsset.asset_id),
      value: 1,
    });
    const victimInvestTrx = await prisma.invest_transactions.findFirstOrThrow({
      where: { invest_assets_asset_id: victimAsset.asset_id },
    });
    const investTrxCount = await prisma.invest_transactions.count();
    const investTrxId = Number(victimInvestTrx.transaction_id);
    await refused(client, 'create_investment_transaction', {
      asset_id: Number(victimAsset.asset_id),
      type: 'buy',
      date: today(),
      units: 1,
    });
    expect(
      await refused(client, 'update_investment_transaction', {
        transaction_id: investTrxId,
        units: 1,
      })
    ).toContain('was not found');
    expect(
      await refused(client, 'delete_investment_transaction', { transaction_id: investTrxId })
    ).toContain('was not found');
    const searched = await ok(client, 'search_investment_transactions', {
      asset_id: Number(victimAsset.asset_id),
    });
    expect(searched.matching_count).toBe(0);
    expect(await prisma.invest_transactions.count()).toBe(investTrxCount);
    expect(
      await prisma.invest_transactions.findUniqueOrThrow({
        where: { transaction_id: victimInvestTrx.transaction_id },
      })
    ).toEqual(victimInvestTrx);

    expect(await prisma.transactions.count()).toBe(trxCount);
    expect(
      await prisma.transactions.findUniqueOrThrow({
        where: { transaction_id: victimTrx.transaction_id },
      })
    ).toEqual(victimTrx);
    expect(
      await prisma.budgets_has_categories.findMany({
        where: { budgets_budget_id: victimBudget.budget_id },
      })
    ).toEqual(victimBudgetRows);
    expect(
      await prisma.invest_asset_evo_snapshot.findMany({
        where: { invest_assets_asset_id: victimAsset.asset_id },
      })
    ).toEqual(victimSnapshots);
    await client.close();
  });
});

describe('MCP transaction import', () => {
  const connect = async (username: string, allowChanges: boolean, withDemoData = true) => {
    const owner = await createUser(username, withDemoData);
    await enableMcp(owner.session);
    const { tokens } = await connectApp(owner.session, allowChanges);
    const client = await mcpClient(tokens.access_token);
    return { ...owner, tokens, client };
  };

  const result = async (client: Client, name: string, args: Record<string, unknown>) => {
    const res = await callTool(client, name, args);
    expect(res.isError, `${name}: ${JSON.stringify(res.content)}`).toBeFalsy();
    return res.structuredContent;
  };

  const firstAccount = (userId: bigint) =>
    prisma.accounts.findFirstOrThrow({
      where: { users_user_id: userId },
      orderBy: { account_id: 'asc' },
    });

  const accountTrxCount = (accountId: bigint) =>
    prisma.transactions.count({
      where: {
        OR: [{ accounts_account_from_id: accountId }, { accounts_account_to_id: accountId }],
      },
    });

  test('preview changes nothing; import applies rules, skips duplicates unless asked', async () => {
    const log = vi.spyOn(console, 'log');
    const { user, session, client } = await connect('mcp-importer', true);
    const account = await firstAccount(user.user_id);
    const accountId = Number(account.account_id);
    const category = await prisma.categories.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });
    const entity = await prisma.entities.findFirstOrThrow({
      where: { users_user_id: user.user_id },
    });
    const rule = await sessionFetch(session, 'POST', '/rules/', {
      matcher_description_operator: 'CONTAINS',
      matcher_description_value: 'Coffee Corner',
      assign_category_id: Number(category.category_id),
      assign_entity_id: Number(entity.entity_id),
    });
    expect(rule.status).toBe(200);

    const existing = (
      await result(client, 'create_transaction', {
        type: 'expense',
        amount: 42.1,
        date: '2026-11-20',
        description: 'Supermarket',
        account_from_id: accountId,
      })
    ).transaction;

    const rows = [
      { date: '2026-11-19', description: 'Coffee Corner Lisbon', amount: 3.17, type: 'expense' },
      { date: '2026-11-20', description: 'SUPERMARKET 123', amount: 42.1, type: 'expense' },
      { date: '2026-11-21', description: 'Refund', amount: 10.03, type: 'income' },
    ];
    const countBefore = await prisma.transactions.count();
    const balanceBefore = (await firstAccount(user.user_id)).current_balance;

    const preview = await result(client, 'preview_transaction_import', {
      account_id: accountId,
      rows,
    });
    expect(await prisma.transactions.count()).toBe(countBefore);
    expect((await firstAccount(user.user_id)).current_balance).toBe(balanceBefore);
    expect(preview).toMatchObject({ to_import: 2, possible_duplicates: 1 });
    expect(preview.rows[0]).toMatchObject({
      row: 1,
      type: 'expense',
      category: { id: Number(category.category_id), name: category.name },
      entity: { id: Number(entity.entity_id), name: entity.name },
      account_from: { id: accountId, name: account.name },
      possible_duplicate: null,
      will_import: true,
    });
    expect(preview.rows[0].matched_rule_id).toBeGreaterThan(0);
    expect(preview.rows[1]).toMatchObject({
      possible_duplicate: { transaction_id: existing.transaction_id, amount: 42.1 },
      will_import: false,
    });
    expect(preview.rows[2]).toMatchObject({ type: 'income', account_to: { id: accountId } });

    log.mockClear();
    const imported = await result(client, 'import_transactions', { account_id: accountId, rows });
    expect(imported.imported).toBe(2);
    expect(imported.skipped_duplicates.map((r: Json) => r.row)).toEqual([2]);
    expect(await prisma.transactions.count()).toBe(countBefore + 2);
    const [coffee, refund] = imported.created;
    expect(coffee.row).toBe(1);
    const storedCoffee = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: BigInt(coffee.transaction_id) },
    });
    expect(storedCoffee).toMatchObject({
      amount: 317n,
      type: 'E',
      description: 'Coffee Corner Lisbon',
      categories_category_id: category.category_id,
      entities_entity_id: entity.entity_id,
      accounts_account_from_id: account.account_id,
    });
    expect(refund).toMatchObject({ row: 3, type: 'income' });
    const balanceAfter = (await firstAccount(user.user_id)).current_balance;
    expect(balanceAfter).toBe(balanceBefore - 317n + 1003n);
    expect(imported.balances).toEqual([
      { account_id: accountId, name: account.name, balance: Number(balanceAfter) / 100 },
    ]);
    const audit = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('MCP write'));
    expect(audit.at(-1)).toContain('tool=import_transactions outcome=ok');
    expect(audit.at(-1)).toContain(`record=account ${accountId} created 2 skipped 1`);
    expect(audit.at(-1)).not.toContain('Coffee');

    // The same rows again: all look like duplicates now, unless the user confirmed a row is
    // different from the transaction it was flagged against
    const recheck = await result(client, 'preview_transaction_import', {
      account_id: accountId,
      rows,
    });
    expect(recheck.to_import).toBe(0);
    const flaggedId = recheck.rows[1].possible_duplicate.transaction_id;
    const confirmed = rows.map((r, i) => (i === 1 ? { ...r, not_duplicate_of: [flaggedId] } : r));
    const again = await result(client, 'import_transactions', {
      account_id: accountId,
      rows: confirmed,
    });
    expect(again.imported).toBe(1);
    expect(again.created[0]).toMatchObject({ row: 2, description: 'SUPERMARKET 123' });
    expect(again.skipped_duplicates.map((r: Json) => r.row)).toEqual([1, 3]);
    expect(await prisma.transactions.count()).toBe(countBefore + 3);

    // Retrying that exact call (say it timed out) saves nothing: row 2 now matches its own copy
    const replay = await result(client, 'import_transactions', {
      account_id: accountId,
      rows: confirmed,
    });
    expect(replay.imported).toBe(0);
    expect(replay.skipped_duplicates.map((r: Json) => r.row)).toEqual([1, 2, 3]);
    expect(await prisma.transactions.count()).toBe(countBefore + 3);
    log.mockRestore();
    await client.close();
  });

  test('repeated rows and rows the rules move to another account are checked too', async () => {
    const { user, session, client } = await connect('mcp-import-dupes', true);
    const [account, other] = await prisma.accounts.findMany({
      where: { users_user_id: user.user_id },
      orderBy: { account_id: 'asc' },
      take: 2,
    });
    const accountId = Number(account.account_id);
    const otherId = Number(other.account_id);
    const rule = await sessionFetch(session, 'POST', '/rules/', {
      matcher_description_operator: 'CONTAINS',
      matcher_description_value: 'Card Settlement',
      assign_account_from_id: otherId,
    });
    expect(rule.status).toBe(200);
    // Already recorded in the other account, where the rule sends the row
    const settled = (
      await result(client, 'create_transaction', {
        type: 'expense',
        amount: 250.75,
        date: '2026-09-10',
        description: 'Credit card payment',
        account_from_id: otherId,
      })
    ).transaction;

    // Two overlapping screenshots: the lunch appears twice
    const rows = [
      { date: '2026-09-09', description: 'Bakery', amount: 3.42, type: 'expense' },
      { date: '2026-09-10', description: 'Lunch Place', amount: 12.31, type: 'expense' },
      { date: '2026-09-10', description: 'LUNCH PLACE', amount: 12.31, type: 'expense' },
      { date: '2026-09-10', description: 'Card Settlement 09', amount: 250.75, type: 'expense' },
    ];
    const preview = await result(client, 'preview_transaction_import', {
      account_id: accountId,
      rows,
    });
    expect(preview).toMatchObject({ to_import: 2, possible_duplicates: 2 });
    expect(preview.rows[1].possible_duplicate).toBeNull();
    expect(preview.rows[2]).toMatchObject({
      possible_duplicate: { same_as_row: 2, amount: 12.31, description: 'Lunch Place' },
      will_import: false,
    });
    expect(preview.rows[3]).toMatchObject({
      account_from: { id: otherId },
      possible_duplicate: { transaction_id: settled.transaction_id },
      will_import: false,
    });

    const before = await accountTrxCount(account.account_id);
    const imported = await result(client, 'import_transactions', { account_id: accountId, rows });
    expect(imported.imported).toBe(2);
    expect(imported.skipped_duplicates.map((r: Json) => r.row)).toEqual([3, 4]);
    expect(await accountTrxCount(account.account_id)).toBe(before + 2);

    // Asked to keep the repeat (two lunches): it is imported
    const kept = await result(client, 'import_transactions', {
      account_id: accountId,
      rows: [
        { ...rows[1], date: '2026-09-12' },
        { ...rows[2], date: '2026-09-12', keep_repeated_row: true },
      ],
    });
    expect(kept.imported).toBe(2);
    // Sent again, both lunches match the two just saved, so nothing is added twice
    const keptAgain = await result(client, 'import_transactions', {
      account_id: accountId,
      rows: [
        { ...rows[1], date: '2026-09-12' },
        { ...rows[2], date: '2026-09-12', keep_repeated_row: true },
      ],
    });
    expect(keptAgain.imported).toBe(0);
    await client.close();
  });

  test('compares the balance after the import with the one the bank shows', async () => {
    const { user, client } = await connect('mcp-import-balance', true, false);
    const account = await prisma.accounts.create({
      data: {
        name: 'Bank',
        type: 'CHEAC',
        description: '',
        exclude_from_budgets: false,
        status: 'Ativa',
        users_user_id: user.user_id,
        current_balance: 0,
        created_timestamp: 1,
        color_gradient: 'red-gradient',
      },
    });
    const accountId = Number(account.account_id);
    await result(client, 'create_transaction', {
      type: 'income',
      amount: 1000,
      date: '2026-08-01',
      description: 'Salary',
      account_to_id: accountId,
    });
    await result(client, 'create_transaction', {
      type: 'expense',
      amount: 40.25,
      date: '2026-08-20',
      description: 'Later',
      account_from_id: accountId,
    });
    const rows = [
      { date: '2026-08-05', description: 'Groceries', amount: 20.1, type: 'expense' },
      { date: '2026-08-06', description: 'Refund', amount: 0.2, type: 'income' },
      { date: '2026-08-01', description: 'Salary', amount: 1000, type: 'income' },
    ];

    const plain = await result(client, 'preview_transaction_import', {
      account_id: accountId,
      rows,
    });
    // The salary row is a duplicate, so only the other two count
    expect(plain.balances).toEqual([
      {
        account_id: accountId,
        name: 'Bank',
        current_balance: 959.75,
        change: -19.9,
        projected_balance: 939.85,
      },
    ]);
    expect(plain.bank_check).toBeNull();

    const matches = await result(client, 'preview_transaction_import', {
      account_id: accountId,
      rows,
      bank_balance: 939.85,
    });
    expect(matches.bank_check).toMatchObject({ status: 'matches', discrepancy: 0 });
    const differs = await result(client, 'preview_transaction_import', {
      account_id: accountId,
      rows,
      bank_balance: 934.85,
    });
    expect(differs.bank_check).toMatchObject({ discrepancy: -5, status: 'differs' });
    expect(differs.bank_check.summary).toContain('the bank shows 5 less than MyFin');

    const imported = await result(client, 'import_transactions', {
      account_id: accountId,
      rows,
      bank_balance: 939.85,
    });
    expect(imported.imported).toBe(2);
    expect(imported.balances).toEqual([{ account_id: accountId, name: 'Bank', balance: 939.85 }]);
    expect(imported.bank_check).toMatchObject({ status: 'matches', myfin_balance: 939.85 });
    await client.close();
  });

  test('the preview shows exactly the balances the import then produces', async () => {
    const { user, client } = await connect('mcp-import-property', true, false);
    // A small seeded generator, so a failure can be replayed
    let seed = 20261210;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
    const day = 24 * 60 * 60;
    const iso = (offsetDays: number) =>
      new Date(Date.now() + offsetDays * day * 1000).toISOString().slice(0, 10);
    const offsets = [-400, -40, -10, -2, -1, 0, 1, 2, 30, 400];

    for (let round = 0; round < 16; round++) {
      const created = await prisma.accounts.create({
        data: {
          name: `Prop ${round}`,
          type: 'CHEAC',
          description: '',
          exclude_from_budgets: false,
          status: 'Ativa',
          users_user_id: user.user_id,
          current_balance: 0,
          created_timestamp: 1,
          color_gradient: 'red-gradient',
        },
      });
      const accountId = Number(created.account_id);
      // Some transactions already there, also on the days the rows use
      for (let i = 0; i < 3; i++) {
        const type = pick(['expense', 'income']);
        await result(client, 'create_transaction', {
          type,
          amount: Math.round(random() * 50_000) / 100 + 0.01,
          date: iso(pick(offsets)),
          description: `Existing ${i}`,
          ...(type === 'expense' ? { account_from_id: accountId } : { account_to_id: accountId }),
        });
      }
      const rows = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, i) => ({
        date: iso(pick(offsets)),
        description: `Row ${round}-${i}`,
        amount: Math.round(random() * 30_000) / 100 + 0.01,
        type: pick(['expense', 'income']),
      }));
      if (random() < 0.3) rows.push({ ...rows[0] });
      const args = {
        account_id: accountId,
        rows,
        bank_balance: Math.round(random() * 100_000) / 100,
      };

      const preview = await result(client, 'preview_transaction_import', args);
      const imported = await result(client, 'import_transactions', args);
      const label = JSON.stringify(args);
      expect(imported.imported, label).toBe(preview.to_import);
      expect(
        imported.balances.map((b: Json) => [b.account_id, b.balance]),
        label
      ).toEqual(preview.balances.map((b: Json) => [b.account_id, b.projected_balance]));
      expect(imported.bank_check, label).toEqual(preview.bank_check);
      // And both match the account as stored
      const stored = await prisma.accounts.findUniqueOrThrow({
        where: { account_id: created.account_id },
      });
      expect(Number(stored.current_balance) / 100, label).toBe(
        preview.balances.find((b: Json) => b.account_id === accountId).projected_balance
      );
    }
    await client.close();
  }, 60_000);

  test('two imports of the same rows at once add them only once', async () => {
    const { user, tokens } = await connect('mcp-import-race', true, false);
    const account = await prisma.accounts.create({
      data: {
        name: 'Race',
        type: 'CHEAC',
        description: '',
        exclude_from_budgets: false,
        status: 'Ativa',
        users_user_id: user.user_id,
        current_balance: 0,
        created_timestamp: 1,
        color_gradient: 'red-gradient',
      },
    });
    const rows = Array.from({ length: 20 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`,
      description: `Shop ${i + 1}`,
      amount: 10 + i,
      type: 'expense',
    }));
    const [a, b] = await Promise.all([
      mcpClient(tokens.access_token),
      mcpClient(tokens.access_token),
    ]);
    const args = { account_id: Number(account.account_id), rows };
    const [first, second] = await Promise.all([
      result(a, 'import_transactions', args),
      result(b, 'import_transactions', args),
    ]);
    expect([first.imported, second.imported].sort()).toEqual([0, 20]);
    expect(first.skipped_duplicates.length + second.skipped_duplicates.length).toBe(20);
    expect(await accountTrxCount(account.account_id)).toBe(20);
    const stored = await prisma.accounts.findUniqueOrThrow({
      where: { account_id: account.account_id },
    });
    const total = rows.reduce((sum, r) => sum + r.amount, 0);
    expect(stored.current_balance).toBe(BigInt(-total * 100));
    await a.close();
    await b.close();
  }, 60_000);

  test('read-only grants can neither preview nor import', async () => {
    const { user, tokens, client } = await connect('mcp-import-reader', false);
    const accountId = Number((await firstAccount(user.user_id)).account_id);
    const rows = [{ date: '2026-11-19', description: 'Lunch', amount: 9, type: 'expense' }];
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('preview_transaction_import');
    expect(names).not.toContain('import_transactions');

    const count = await prisma.transactions.count();
    for (const name of ['preview_transaction_import', 'import_transactions']) {
      const call = await postMcp(tokens.access_token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { account_id: accountId, rows } },
      });
      expect(call.status, name).toBe(403);
    }
    expect(await prisma.transactions.count()).toBe(count);
    await client.close();
  });

  test("user A can't import into user B's account or use B's categories", async () => {
    const victim = await createUser('mcp-import-victim', true);
    const { user, client } = await connect('mcp-import-attacker', true);
    const victimAccount = await firstAccount(victim.user.user_id);
    const victimCategory = await prisma.categories.findFirstOrThrow({
      where: { users_user_id: victim.user.user_id },
    });
    const ownAccountId = Number((await firstAccount(user.user_id)).account_id);
    const rows = [{ date: '2026-11-19', description: 'Lunch', amount: 9, type: 'expense' }];
    const count = await prisma.transactions.count();
    const victimBalance = victimAccount.current_balance;

    for (const tool of ['preview_transaction_import', 'import_transactions']) {
      const intoVictim = await callTool(client, tool, {
        account_id: Number(victimAccount.account_id),
        rows,
      });
      expect(intoVictim.isError, tool).toBe(true);
      const withVictimCategory = await callTool(client, tool, {
        account_id: ownAccountId,
        rows: [{ ...rows[0], category_id: Number(victimCategory.category_id) }],
      });
      expect(withVictimCategory.isError, tool).toBe(true);
      expect(JSON.stringify(withVictimCategory.content)).toContain('Unknown category id');
      const transferToVictim = await callTool(client, tool, {
        account_id: ownAccountId,
        rows: [{ ...rows[0], transfer_account_id: Number(victimAccount.account_id) }],
      });
      expect(transferToVictim.isError, tool).toBe(true);
    }
    expect(await prisma.transactions.count()).toBe(count);
    expect(await accountTrxCount(victimAccount.account_id)).toBeGreaterThan(0);
    expect((await firstAccount(victim.user.user_id)).current_balance).toBe(victimBalance);
    await client.close();
  });

  test('imports up to 100 rows in one call and refuses 101', async () => {
    const { user, client } = await connect('mcp-import-bulk', true, false);
    const account = await prisma.accounts.create({
      data: {
        name: 'Bulk',
        type: 'CHEAC',
        description: '',
        exclude_from_budgets: false,
        status: 'Ativa',
        users_user_id: user.user_id,
        current_balance: 0,
        created_timestamp: 1,
        color_gradient: 'red-gradient',
      },
    });
    const accountId = Number(account.account_id);
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        date: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
        description: `Row ${i + 1}`,
        amount: i + 1,
        type: 'expense',
      }));

    const tooMany = await callTool(client, 'import_transactions', {
      account_id: accountId,
      rows: rows(101),
    });
    expect(tooMany.isError).toBe(true);
    expect(await accountTrxCount(account.account_id)).toBe(0);

    const imported = await result(client, 'import_transactions', {
      account_id: accountId,
      rows: rows(100),
    });
    expect(imported.imported).toBe(100);
    expect(new Set(imported.created.map((r: Json) => r.transaction_id)).size).toBe(100);
    expect(await accountTrxCount(account.account_id)).toBe(100);
    expect(imported.balances[0].balance).toBe(-5050);
    await client.close();
  }, 60_000);
});

describe('turning MCP off is atomic with issuing credentials', () => {
  /** Holds the user's row lock in a separate connection until released, then runs `beforeCommit`. */
  const holdUserLock = async (userId: bigint, beforeCommit: (tx: Json) => Promise<unknown>) => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lockedResolve: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      lockedResolve = resolve;
    });
    const done = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT user_id FROM users WHERE user_id = ${userId} FOR UPDATE`;
        lockedResolve();
        await released;
        await beforeCommit(tx);
      },
      { timeout: 30_000 }
    );
    await locked;
    return {
      release: async () => {
        release();
        await done;
      },
    };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

  test('issuers waiting on a shutdown see MCP off and create nothing', async () => {
    const { user, session } = await createUser('mcp-race-issuers');
    await enableMcp(session);
    const clientId = await registerClient();
    const params = authorizeParams(clientId);
    // A code approved before the shutdown, redeemed while it runs
    const approved = await sessionFetch(session, 'POST', '/user/mcp/oauth/approve', {
      ...params,
      allow_changes: false,
    }).then((r) => r.json());
    const code = new URL(approved.redirect_url).searchParams.get('code');

    const shutdown = await holdUserLock(user.user_id, async (tx) => {
      await tx.users.update({ where: { user_id: user.user_id }, data: { mcp_enabled: false } });
      await tx.mcp_auth_codes.deleteMany({ where: { users_user_id: user.user_id } });
    });
    const manual = sessionFetch(session, 'POST', '/user/mcp/tokens', { name: 'Racing' });
    const approve = sessionFetch(session, 'POST', '/user/mcp/oauth/approve', {
      ...params,
      allow_changes: true,
    });
    const redeem = tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      resource: RESOURCE,
    });
    await settle();
    await shutdown.release();

    expect((await manual).status).toBe(403);
    expect((await approve).status).toBe(403);
    const redeemed = await redeem;
    expect(redeemed.status).toBe(400);
    expect((await redeemed.json()).error).toBe('invalid_grant');

    // Turning MCP back on doesn't bring anything back
    await enableMcp(session);
    expect(await prisma.mcp_grants.count({ where: { users_user_id: user.user_id } })).toBe(0);
    expect(await prisma.mcp_auth_codes.count({ where: { users_user_id: user.user_id } })).toBe(0);
  });

  test('a shutdown waiting on an issuer revokes what the issuer created', async () => {
    const { user, session } = await createUser('mcp-race-shutdown');
    await enableMcp(session);
    const rawToken = 'mft_race-token-0123456789';
    let grantId: bigint | undefined;
    const issuer = await holdUserLock(user.user_id, async (tx) => {
      const grant = await tx.mcp_grants.create({
        data: {
          users_user_id: user.user_id,
          kind: 'manual',
          name: 'In flight',
          access_mode: 'full',
          created_timestamp: 1,
          mcp_tokens: {
            create: {
              token_hash: hashToken(rawToken),
              type: 'manual',
              resource: RESOURCE,
              created_timestamp: 1,
            },
          },
        },
      });
      grantId = grant.grant_id;
      await tx.mcp_auth_codes.create({
        data: {
          code_hash: hashToken('code_in-flight'),
          users_user_id: user.user_id,
          client_id: 'mcp-in-flight',
          client_name: 'In flight',
          redirect_uri: REDIRECT_URI,
          code_challenge: computeS256Challenge(VERIFIER),
          resource: RESOURCE,
          access_mode: 'full',
          expires_timestamp: 9_999_999_999,
        },
      });
    });
    const turnOff = sessionFetch(session, 'PUT', '/user/mcp/', { enabled: false });
    await settle();
    await issuer.release();
    expect((await turnOff).status).toBe(200);

    await enableMcp(session);
    const grant = await prisma.mcp_grants.findUniqueOrThrow({ where: { grant_id: grantId } });
    expect(grant.revoked_timestamp).not.toBeNull();
    expect(await prisma.mcp_tokens.count({ where: { grant_id: grantId } })).toBe(0);
    expect(await prisma.mcp_auth_codes.count({ where: { users_user_id: user.user_id } })).toBe(0);
    const call = await postMcp(rawToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(call.status).toBe(401);
  });
});

describe('Origin checks on /mcp', () => {
  test('browser origins must be allowed; native clients without Origin pass', async () => {
    const { session } = await createUser('mcp-origin');
    await enableMcp(session);
    const { token } = await sessionFetch(session, 'POST', '/user/mcp/tokens', {
      name: 'Origin test',
    }).then((r) => r.json());
    const list = (origin?: string) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          ...(origin ? { origin } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });

    expect((await list()).status).toBe(200);
    expect((await list(WEB_URL)).status).toBe(200);
    expect((await list(PUBLIC_URL)).status).toBe(200);
    for (const origin of ['https://evil.example', 'null', 'https://web.test.evil.example']) {
      const res = await list(origin);
      expect(res.status, origin).toBe(403);
      expect((await res.json()).error).toBe('forbidden_origin');
    }

    // The app-wide CORS middleware doesn't answer preflights for other origins
    const preflight = (origin: string) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      });
    const evil = await preflight('https://evil.example');
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    const allowed = await preflight(WEB_URL);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBeTruthy();

    // Other routes keep the app-wide CORS behaviour
    const other = await fetch(`${baseUrl}/`, { headers: { origin: 'https://evil.example' } });
    expect(other.status).toBe(200);
  });
});

describe('refresh with a narrower scope', () => {
  const refresh = (clientId: string, refreshToken: string, scope?: string) =>
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      ...(scope === undefined ? {} : { scope }),
    });

  test('a full connection refreshed for read gets a read-only token', async () => {
    const { session } = await createUser('mcp-narrow');
    await enableMcp(session);
    const { clientId, tokens } = await connectApp(session, true);
    expect(tokens.scope).toBe('read write');

    // Asking for more than the grant has is refused, and the refresh token stays usable
    const tooMuch = await refresh(clientId, tokens.refresh_token, 'read write admin');
    expect(tooMuch.status).toBe(400);
    expect((await tooMuch.json()).error).toBe('invalid_scope');

    const narrowed = await refresh(clientId, tokens.refresh_token, 'read');
    expect(narrowed.status).toBe(200);
    const readTokens = await narrowed.json();
    expect(readTokens.scope).toBe('read');
    const client = await mcpClient(readTokens.access_token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
    await client.close();
    const call = await postMcp(readTokens.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_tag', arguments: { name: 'nope' } },
    });
    expect(call.status).toBe(403);

    // The refresh token keeps the grant's scopes: refreshing without a scope gives full access again
    const full = await refresh(clientId, readTokens.refresh_token);
    const fullTokens = await full.json();
    expect(fullTokens.scope).toBe('read write');
    const fullClient = await mcpClient(fullTokens.access_token);
    expect((await fullClient.listTools()).tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(WRITE_TOOLS)
    );
    await fullClient.close();
  });

  test('a read-only connection asking for write is refused without losing its refresh token', async () => {
    const { session } = await createUser('mcp-narrow-ro');
    await enableMcp(session);
    const { clientId, tokens } = await connectApp(session, false);
    const refused = await refresh(clientId, tokens.refresh_token, 'read write');
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('invalid_scope');
    const ok = await refresh(clientId, tokens.refresh_token, 'read');
    expect(ok.status).toBe(200);
    const readTokens = await ok.json();
    expect(readTokens.scope).toBe('read');
    // write alone includes read, so a read-only connection can't ask for it either
    const writeOnly = await refresh(clientId, readTokens.refresh_token, 'write');
    expect((await writeOnly.json()).error).toBe('invalid_scope');
  });

  test('write alone means read write, on a full connection', async () => {
    const { session } = await createUser('mcp-write-only');
    await enableMcp(session);
    const { clientId, tokens } = await connectApp(session, true);
    const res = await refresh(clientId, tokens.refresh_token, 'write');
    expect(res.status).toBe(200);
    const issued = await res.json();
    expect(issued.scope).toBe('read write');
    const stored = await prisma.mcp_tokens.findUniqueOrThrow({
      where: { token_hash: hashToken(issued.access_token) },
    });
    expect(stored.scope).toBe('read write');
    const client = await mcpClient(issued.access_token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...READ_TOOLS, ...WRITE_TOOLS]));
    await client.close();
  });
});

describe('update_transaction and concurrent edits', () => {
  test('a description-only update keeps an amount and tag edit made at the same time', async () => {
    const { user, session } = await createUser('mcp-concurrent-edit', true);
    await enableMcp(session);
    const { tokens } = await connectApp(session, true);
    const client = await mcpClient(tokens.access_token);
    const account = await prisma.accounts.findFirstOrThrow({
      where: { users_user_id: user.user_id },
      orderBy: { account_id: 'asc' },
    });
    const created = (
      await callTool(client, 'create_transaction', {
        type: 'expense',
        amount: 10,
        date: '2026-11-02',
        description: 'Before',
        account_from_id: Number(account.account_id),
      })
    ).structuredContent.transaction;
    const trxId = BigInt(created.transaction_id);
    const tag = await prisma.tags.create({
      data: { name: 'edited-elsewhere', users_user_id: user.user_id },
    });

    // Another client edits the amount and tags and holds its write open for a moment
    let lockedResolve: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      lockedResolve = resolve;
    });
    const otherEdit = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT transaction_id FROM transactions WHERE transaction_id = ${trxId} FOR UPDATE`;
        await tx.transactions.update({ where: { transaction_id: trxId }, data: { amount: 2500 } });
        await tx.transaction_has_tags.create({
          data: { transactions_transaction_id: trxId, tags_tag_id: tag.tag_id },
        });
        lockedResolve();
        await new Promise((resolve) => setTimeout(resolve, 600));
      },
      { timeout: 30_000 }
    );
    await locked;
    const update = callTool(client, 'update_transaction', {
      transaction_id: created.transaction_id,
      description: 'After',
    });
    await otherEdit;
    const result = await update;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();

    const stored = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: trxId },
      include: { transaction_has_tags: true },
    });
    expect(stored.description).toBe('After');
    expect(stored.amount).toBe(2500n);
    expect(stored.transaction_has_tags.map((t) => t.tags_tag_id)).toEqual([tag.tag_id]);
    // Both snapshots are read under the lock: the amount changed elsewhere, not by this update
    expect(result.structuredContent.before).toMatchObject({ amount: 25, description: 'Before' });
    expect(result.structuredContent.after).toMatchObject({ amount: 25, description: 'After' });
    await client.close();
  });
});

describe('Year planner moves at the same time', () => {
  test('two moves that together exceed the balance cannot both be saved', async () => {
    const { user, session } = await createUser('mcp-move-race', true);
    await enableMcp(session);
    const { tokens } = await connectApp(session, true);
    const year = new Date().getUTCFullYear();
    const [a, b] = (
      await prisma.categories.findMany({
        where: { users_user_id: user.user_id, status: 'Ativa', exclude_from_budgets: 0 },
        orderBy: { category_id: 'asc' },
      })
    ).map((cat) => Number(cat.category_id));
    await sessionFetch(session, 'PUT', '/users/annual-planning', { enabled: true });
    await sessionFetch(session, 'PUT', `/budgets/annual/${year}/config`, {
      version: 0,
      plans: [
        { category_id: a, margin: 100000, keep_surplus: true },
        { category_id: b, margin: 100, keep_surplus: true },
      ],
      routes: [],
      moves: [],
    });
    const reader = await mcpClient(tokens.access_token);
    const planner = (await callTool(reader, 'get_year_planner', { year })).structuredContent;
    const free = planner.overview.categories.find(
      (c: Json) => Number(c.category_id) === a
    ).free_now;
    expect(free).toBeGreaterThan(1);
    const share = Math.floor(free * 60) / 100;

    // Separate connections, as two apps (or two parallel calls) would be
    const [first, second] = await Promise.all([mcpClient(tokens.access_token), reader]);
    const move = (client: Client) =>
      callTool(client, 'move_year_plan_money', {
        year,
        source_category_id: a,
        destination_category_id: b,
        amount: share,
      });
    const results = await Promise.all([move(first), move(second)]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    // Refused either after checking the balance again, or because the plan kept changing
    expect(JSON.stringify(results.find((r) => r.isError)?.content)).toMatch(
      /only has [\d.]+ available|changed somewhere else/
    );

    const config = await sessionFetch(session, 'GET', `/budgets/annual/${year}/config`).then((r) =>
      r.json()
    );
    expect(config.moves).toHaveLength(1);
    await first.close();
    await reader.close();
  });

  test('moves work in a year that inherits its plan, and keep what it inherits', async () => {
    const { user, session } = await createUser('mcp-move-inherit', true);
    await enableMcp(session);
    const { tokens } = await connectApp(session, true);
    const year = new Date().getUTCFullYear();
    const [a, b] = (
      await prisma.categories.findMany({
        where: { users_user_id: user.user_id, status: 'Ativa', exclude_from_budgets: 0 },
        orderBy: { category_id: 'asc' },
      })
    ).map((cat) => Number(cat.category_id));
    await sessionFetch(session, 'PUT', '/users/annual-planning', { enabled: true });
    // Only last year has a plan; this year shows it as inherited
    const saved = await sessionFetch(session, 'PUT', `/budgets/annual/${year - 1}/config`, {
      version: 0,
      plans: [
        { category_id: a, margin: 100000, keep_surplus: true },
        { category_id: b, margin: 100, keep_surplus: false },
      ],
      routes: [{ source_category_id: b, destination_category_id: a, percent: 25 }],
      moves: [],
    });
    expect(saved.status).toBe(200);
    const before = await sessionFetch(session, 'GET', `/budgets/annual/${year}/config`).then((r) =>
      r.json()
    );
    expect(before).toMatchObject({ inherited: true, inherited_from_year: year - 1, version: 0 });

    const reader = await mcpClient(tokens.access_token);
    const planner = (await callTool(reader, 'get_year_planner', { year })).structuredContent;
    const free = planner.overview.categories.find(
      (c: Json) => Number(c.category_id) === a
    ).free_now;
    expect(free).toBeGreaterThan(1);
    const share = Math.floor(free * 60) / 100;

    const other = await mcpClient(tokens.access_token);
    const move = (client: Client) =>
      callTool(client, 'move_year_plan_money', {
        year,
        source_category_id: a,
        destination_category_id: b,
        amount: share,
      });
    const results = await Promise.all([move(reader), move(other)]);
    const okResults = results.filter((r) => !r.isError);
    expect(okResults, JSON.stringify(results.map((r) => r.content))).toHaveLength(1);
    expect(JSON.stringify(results.find((r) => r.isError)?.content)).toMatch(
      /only has [\d.]+ available|changed somewhere else/
    );

    const after = await sessionFetch(session, 'GET', `/budgets/annual/${year}/config`).then((r) =>
      r.json()
    );
    expect(after.inherited).toBe(false);
    expect(after.plans).toEqual(before.plans);
    expect(after.routes).toEqual(before.routes);
    expect(after.moves).toHaveLength(1);
    expect(after.moves[0]).toMatchObject({ source_category_id: a, amount: share });
    await reader.close();
    await other.close();
  });

  test('a margin edit and a move at the same time both keep the other one', async () => {
    const { user, session } = await createUser('mcp-margin-move', true);
    const year = new Date().getUTCFullYear();
    const [a, b, c] = (
      await prisma.categories.findMany({
        where: { users_user_id: user.user_id, status: 'Ativa', exclude_from_budgets: 0 },
        orderBy: { category_id: 'asc' },
      })
    ).map((cat) => Number(cat.category_id));
    await sessionFetch(session, 'PUT', '/users/annual-planning', { enabled: true });
    await sessionFetch(session, 'PUT', `/budgets/annual/${year}/config`, {
      version: 0,
      plans: [
        { category_id: a, margin: 100000, keep_surplus: true },
        { category_id: b, margin: 100, keep_surplus: true },
      ],
      routes: [],
      moves: [],
    });

    await Promise.all([
      AnnualPlanService.setCategoryPlan(user.user_id, year, c, { margin: 50 }),
      AnnualPlanService.addMove(user.user_id, year, {
        source_category_id: a,
        destination_category_id: b,
        amount: 1,
        moved_timestamp: Math.floor(Date.now() / 1000),
      }),
      AnnualPlanService.setSurplusRoute(user.user_id, year, b, a, 20),
    ]);

    const config = await AnnualPlanService.getConfig(user.user_id, year);
    expect(config.plans.map((p) => [Number(p.category_id), p.margin])).toEqual([
      [a, 100000],
      [b, 100],
      [c, 50],
    ]);
    expect(config.moves).toHaveLength(1);
    expect(config.routes).toHaveLength(1);
  });

  test('a margin edit in a year that inherits its plan copies it first and says so', async () => {
    const { user, session } = await createUser('mcp-margin-inherit', true);
    await enableMcp(session);
    const { tokens } = await connectApp(session, true);
    const year = new Date().getUTCFullYear();
    const [a, b] = (
      await prisma.categories.findMany({
        where: { users_user_id: user.user_id, status: 'Ativa', exclude_from_budgets: 0 },
        orderBy: { category_id: 'asc' },
      })
    ).map((cat) => Number(cat.category_id));
    await sessionFetch(session, 'PUT', '/users/annual-planning', { enabled: true });
    await sessionFetch(session, 'PUT', `/budgets/annual/${year - 1}/config`, {
      version: 0,
      plans: [
        { category_id: a, margin: 500, keep_surplus: true },
        { category_id: b, margin: 100, keep_surplus: false },
      ],
      routes: [{ source_category_id: b, destination_category_id: a, percent: 25 }],
      moves: [],
    });

    const client = await mcpClient(tokens.access_token);
    const result = await callTool(client, 'set_year_plan_category', {
      year,
      category_id: a,
      margin: 600,
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const changed = result.structuredContent;
    expect(changed).toMatchObject({
      category: { margin: 600 },
      previous: { margin: 500 },
      note: expect.stringContaining(String(year - 1)),
    });
    const config = await AnnualPlanService.getConfig(user.user_id, year);
    expect(config.inherited).toBe(false);
    expect(config.plans.map((p) => [Number(p.category_id), p.margin, p.keep_surplus])).toEqual([
      [a, 600, true],
      [b, 100, false],
    ]);
    expect(config.routes).toHaveLength(1);
    await client.close();
  });

  test('a move waits for a plan save in progress and checks the balance it leaves', async () => {
    const { user, session } = await createUser('mcp-move-lock', true);
    await enableMcp(session);
    const { tokens } = await connectApp(session, true);
    const year = new Date().getUTCFullYear();
    const [a, b] = (
      await prisma.categories.findMany({
        where: { users_user_id: user.user_id, status: 'Ativa', exclude_from_budgets: 0 },
        orderBy: { category_id: 'asc' },
      })
    ).map((cat) => Number(cat.category_id));
    await sessionFetch(session, 'PUT', '/users/annual-planning', { enabled: true });
    await sessionFetch(session, 'PUT', `/budgets/annual/${year}/config`, {
      version: 0,
      plans: [
        { category_id: a, margin: 100000, keep_surplus: true },
        { category_id: b, margin: 100, keep_surplus: true },
      ],
      routes: [],
      moves: [],
    });
    const client = await mcpClient(tokens.access_token);
    const planner = (await callTool(client, 'get_year_planner', { year })).structuredContent;
    const free = planner.overview.categories.find(
      (c: Json) => Number(c.category_id) === a
    ).free_now;
    const share = Math.floor(free * 60) / 100;

    // Another save of this year's plan holds the year's lock while the app asks for its move
    let pending: Promise<Json> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT version FROM annual_plan_years
          WHERE users_user_id = ${user.user_id} AND year = ${year} FOR UPDATE`;
        const config = JSON.parse(
          JSON.stringify(await AnnualPlanService.getConfig(user.user_id, year, tx as never))
        );
        await AnnualPlanService.saveConfig(
          user.user_id,
          year,
          {
            version: config.version,
            plans: config.plans,
            routes: [],
            moves: [
              {
                source_category_id: a,
                destination_category_id: b,
                amount: share,
                moved_timestamp: Math.floor(Date.now() / 1000),
              },
            ],
          } as never,
          tx as never
        );
        pending = callTool(client, 'move_year_plan_money', {
          year,
          source_category_id: a,
          destination_category_id: b,
          amount: share,
        });
        await new Promise((resolve) => setTimeout(resolve, 1500));
      },
      { timeout: 10_000 }
    );
    const result = await pending;
    expect(result?.isError).toBe(true);
    expect(JSON.stringify(result?.content)).toMatch(/only has [\d.]+ available/);
    const config = await sessionFetch(session, 'GET', `/budgets/annual/${year}/config`).then((r) =>
      r.json()
    );
    expect(config.moves).toHaveLength(1);
    await client.close();
  });
});

describe('update_transaction leaves tags alone unless given', () => {
  test('a description-only update keeps a tag deleted at the same time deleted', async () => {
    const { user, session } = await createUser('mcp-tag-race', true);
    await enableMcp(session);
    const { tokens } = await connectApp(session, true);
    const client = await mcpClient(tokens.access_token);
    const account = await prisma.accounts.findFirstOrThrow({
      where: { users_user_id: user.user_id },
      orderBy: { account_id: 'asc' },
    });
    const tag = await prisma.tags.create({ data: { name: 'trip', users_user_id: user.user_id } });
    const created = (
      await callTool(client, 'create_transaction', {
        type: 'expense',
        amount: 10,
        date: '2026-11-03',
        description: 'Before',
        account_from_id: Number(account.account_id),
        tag_ids: [Number(tag.tag_id)],
      })
    ).structuredContent.transaction;
    const trxId = BigInt(created.transaction_id);

    // Someone deletes the tag in the web app while the update runs
    let lockedResolve: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      lockedResolve = resolve;
    });
    const removal = prisma.$transaction(
      async (tx) => {
        await tx.transaction_has_tags.deleteMany({ where: { tags_tag_id: tag.tag_id } });
        await tx.tags.delete({ where: { tag_id: tag.tag_id } });
        lockedResolve();
        await new Promise((resolve) => setTimeout(resolve, 600));
      },
      { timeout: 30_000 }
    );
    await locked;
    const update = callTool(client, 'update_transaction', {
      transaction_id: created.transaction_id,
      description: 'After',
    });
    await removal;
    const result = await update;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();

    const links = await prisma.transaction_has_tags.findMany({
      where: { transactions_transaction_id: trxId },
    });
    expect(links).toEqual([]);
    // The deleted tag wasn't recreated
    expect(await prisma.tags.count({ where: { users_user_id: user.user_id, name: 'trip' } })).toBe(
      0
    );

    // Given tag_ids still replace the tags
    const other = await prisma.tags.create({ data: { name: 'food', users_user_id: user.user_id } });
    await callTool(client, 'update_transaction', {
      transaction_id: created.transaction_id,
      tag_ids: [Number(other.tag_id)],
    });
    const replaced = await prisma.transaction_has_tags.findMany({
      where: { transactions_transaction_id: trxId },
    });
    expect(replaced.map((l) => l.tags_tag_id)).toEqual([other.tag_id]);
    await client.close();
  });
});
