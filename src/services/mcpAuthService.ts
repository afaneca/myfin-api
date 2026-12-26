import { prisma } from '../config/prisma.js';
import APIError from '../errorHandling/apiError.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  getMcpConfig,
} from '../mcp/config.js';
import {
  ClientMetadataError,
  fetchClientMetadata,
  isClientIdMetadataUrl,
} from '../mcp/oauth/clientIdMetadata.js';
import { isAllowedRedirectUri, matchRedirectUri } from '../mcp/oauth/redirectUris.js';
import {
  generateOpaqueToken,
  hashToken,
  isValidS256Challenge,
  verifyPkceS256,
} from '../mcp/oauth/tokenCrypto.js';
import { generateUuid } from '../utils/CryptoUtils.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';

export type McpAccessMode = 'full' | 'read_only';
export const MCP_ACCESS_MODES: McpAccessMode[] = ['full', 'read_only'];

export type McpGrantKind = 'oauth' | 'manual';

/** An OAuth protocol error, rendered as `{ error, error_description }`. */
export class OAuthFlowError extends Error {
  error: string;
  status: number;

  constructor(error: string, description: string, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

export type ResolvedClient = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
};

export type AuthorizationRequest = {
  client: ResolvedClient;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  resource: string;
  scope: string[];
};

export type VerifiedMcpToken = {
  userId: bigint;
  grantId: bigint;
  /** Name of the connected app or manual token, for audit logs. */
  grantName: string;
  accessMode: McpAccessMode;
  clientId: string;
  expiresAt: number;
  resource: string;
};

const now = () => DateTimeUtils.getCurrentUnixTimestamp();

const normalizeResource = (value: string) => value.replace(/#.*$/, '').replace(/\/$/, '');

const isExpectedResource = (value: unknown) =>
  typeof value === 'string' &&
  normalizeResource(value) === normalizeResource(getMcpConfig().resource);

const scopesFor = (mode: McpAccessMode) => (mode === 'full' ? ['read', 'write'] : ['read']);

/**
 * What an access token may do: its grant's current access mode, narrowed by the scope the token
 * was issued with (if any). Turning a grant to read only always wins.
 */
export const effectiveAccessMode = (
  grantMode: McpAccessMode,
  tokenScope: string | null
): McpAccessMode => {
  if (grantMode !== 'full') return 'read_only';
  if (tokenScope === null) return 'full';
  return tokenScope.split(' ').includes('write') ? 'full' : 'read_only';
};

type Tx = Prisma.TransactionClient;

/**
 * Runs `body` in a transaction that holds the user's row lock. Turning MCP off and everything that
 * issues credentials (authorization codes, grants, tokens) go through here, so they can't overlap:
 * whatever an issuer creates either commits before the shutdown revokes it, or sees MCP off.
 */
const withUserMcpLock = <T>(userId: bigint, body: (tx: Tx, enabled: boolean) => Promise<T>) =>
  prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ mcp_enabled: unknown }>>`
      SELECT mcp_enabled FROM users WHERE user_id = ${userId} FOR UPDATE`;
    const enabled = rows.length === 1 && Number(rows[0].mcp_enabled) === 1;
    return body(tx, enabled);
  });

// CLIENTS

const resolveClient = async (clientId: unknown): Promise<ResolvedClient> => {
  if (typeof clientId !== 'string' || !clientId) {
    throw new OAuthFlowError('invalid_request', 'client_id is required.');
  }
  if (isClientIdMetadataUrl(clientId)) {
    try {
      return await fetchClientMetadata(clientId);
    } catch (err) {
      const reason = err instanceof ClientMetadataError ? err.message : 'fetch failed';
      throw new OAuthFlowError('invalid_client', `Could not load client metadata: ${reason}`);
    }
  }
  const client = await prisma.mcp_oauth_clients.findUnique({ where: { client_id: clientId } });
  if (!client) throw new OAuthFlowError('invalid_client', 'Unknown client_id.');
  return {
    client_id: client.client_id,
    client_name: client.client_name,
    redirect_uris: JSON.parse(client.redirect_uris),
  };
};

/** RFC 7591 dynamic client registration, for public clients only. */
const registerClient = async (metadata: Record<string, unknown>) => {
  const redirectUris = metadata.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > 20 ||
    !redirectUris.every((uri) => isAllowedRedirectUri(uri))
  ) {
    throw new OAuthFlowError('invalid_redirect_uri', 'redirect_uris are missing or not allowed.');
  }
  const authMethod = metadata.token_endpoint_auth_method ?? 'none';
  if (authMethod !== 'none') {
    throw new OAuthFlowError(
      'invalid_client_metadata',
      'Only public clients (token_endpoint_auth_method none) are supported.'
    );
  }
  const grantTypes = (metadata.grant_types as unknown[]) ?? ['authorization_code', 'refresh_token'];
  if (
    !Array.isArray(grantTypes) ||
    !grantTypes.every((type) => type === 'authorization_code' || type === 'refresh_token')
  ) {
    throw new OAuthFlowError('invalid_client_metadata', 'Unsupported grant_types.');
  }
  const responseTypes = (metadata.response_types as unknown[]) ?? ['code'];
  if (!Array.isArray(responseTypes) || !responseTypes.every((type) => type === 'code')) {
    throw new OAuthFlowError('invalid_client_metadata', 'Unsupported response_types.');
  }
  const clientName =
    typeof metadata.client_name === 'string' && metadata.client_name.trim()
      ? metadata.client_name.trim().slice(0, 255)
      : 'Unnamed MCP client';
  const clientId = `mcp-${generateUuid()}`;
  const createdAt = now();
  await prisma.mcp_oauth_clients.create({
    data: {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: JSON.stringify(redirectUris),
      created_timestamp: createdAt,
    },
  });
  return {
    client_id: clientId,
    client_id_issued_at: createdAt,
    client_name: clientName,
    redirect_uris: redirectUris as string[],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
};

// AUTHORIZATION

const MCP_SCOPE_ORDER = ['read', 'write'];

/**
 * Scopes form a hierarchy: `write` includes `read`, since every tool that changes data needs to
 * read it too. A request for `write` alone is treated as `read write`, so the returned list is
 * always `['read']` or `['read', 'write']`.
 */
export const parseScope = (scope: unknown): string[] => {
  if (scope === undefined || scope === null || scope === '') return ['read'];
  if (typeof scope !== 'string') throw new OAuthFlowError('invalid_scope', 'Invalid scope.');
  const scopes = [...new Set(scope.split(' ').filter(Boolean))];
  if (!scopes.every((s) => s === 'read' || s === 'write')) {
    throw new OAuthFlowError('invalid_scope', 'Supported scopes are read and write.');
  }
  return scopes.includes('write') ? ['read', 'write'] : ['read'];
};

/**
 * Validates an authorization request. Errors thrown before the redirect_uri is known to be valid
 * must be shown to the user; later ones are sent back to the client's redirect_uri.
 */
const validateAuthorizationRequest = async (
  params: Record<string, unknown>
): Promise<{ request?: AuthorizationRequest; redirectError?: OAuthFlowError }> => {
  const client = await resolveClient(params.client_id);
  if (!matchRedirectUri(params.redirect_uri, client.redirect_uris)) {
    throw new OAuthFlowError('invalid_request', 'redirect_uri is missing or not registered.');
  }
  const redirectUri = params.redirect_uri as string;
  const state = typeof params.state === 'string' ? params.state : undefined;
  const base = { client, redirect_uri: redirectUri, state };
  try {
    if (params.response_type !== 'code') {
      throw new OAuthFlowError('unsupported_response_type', 'response_type must be code.');
    }
    if (params.code_challenge_method !== 'S256' || !isValidS256Challenge(params.code_challenge)) {
      throw new OAuthFlowError(
        'invalid_request',
        'PKCE with code_challenge_method S256 is required.'
      );
    }
    if (!isExpectedResource(params.resource)) {
      throw new OAuthFlowError('invalid_target', "resource must be this server's MCP endpoint.");
    }
    const scope = parseScope(params.scope);
    return {
      request: {
        ...base,
        code_challenge: params.code_challenge as string,
        resource: getMcpConfig().resource,
        scope,
      },
    };
  } catch (err) {
    if (err instanceof OAuthFlowError) return { redirectError: err };
    throw err;
  }
};

const buildRedirect = (redirectUri: string, values: Record<string, string | undefined>) => {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  url.searchParams.set('iss', getMcpConfig().publicUrl);
  return url.toString();
};

const buildErrorRedirect = (redirectUri: string, state: string | undefined, err: OAuthFlowError) =>
  buildRedirect(redirectUri, { error: err.error, error_description: err.message, state });

/** Called by the web app on behalf of the signed-in user once they approve the request. */
const approveAuthorization = async (
  userId: bigint,
  params: Record<string, unknown>,
  allowChanges: boolean
) => {
  const { request, redirectError } = await validateAuthorizationRequest(params);
  if (redirectError) throw redirectError;
  const code = generateOpaqueToken('code');
  await withUserMcpLock(userId, async (tx, enabled) => {
    if (!enabled) throw APIError.forbidden('MCP is turned off for this user.');
    // Codes only work for a minute, so the user's expired ones are of no more use
    await tx.mcp_auth_codes.deleteMany({
      where: { users_user_id: userId, expires_timestamp: { lt: now() } },
    });
    await tx.mcp_auth_codes.create({
      data: {
        code_hash: hashToken(code),
        users_user_id: userId,
        client_id: request.client.client_id,
        client_name: request.client.client_name,
        redirect_uri: request.redirect_uri,
        code_challenge: request.code_challenge,
        resource: request.resource,
        access_mode: allowChanges ? 'full' : 'read_only',
        expires_timestamp: now() + AUTH_CODE_TTL_SECONDS,
      },
    });
  });
  return { redirect_url: buildRedirect(request.redirect_uri, { code, state: request.state }) };
};

const denyAuthorization = async (params: Record<string, unknown>) => {
  const { request, redirectError } = await validateAuthorizationRequest(params);
  const state = typeof params.state === 'string' ? params.state : undefined;
  const redirectUri = request?.redirect_uri ?? (params.redirect_uri as string);
  return {
    redirect_url: buildErrorRedirect(
      redirectUri,
      state,
      redirectError ?? new OAuthFlowError('access_denied', 'The user denied the request.')
    ),
  };
};

// TOKENS

/**
 * Issues an access and a refresh token. `narrowedScope` limits the access token to fewer scopes
 * than the grant has (refresh with a scope); the refresh token always keeps the grant's scopes.
 */
const issueTokenPair = async (
  tx: Tx,
  grantId: bigint,
  accessMode: McpAccessMode,
  resource: string,
  narrowedScope?: string[]
) => {
  const accessToken = generateOpaqueToken('access');
  const refreshToken = generateOpaqueToken('refresh');
  const issuedAt = now();
  // Expired tokens of the grant are of no more use (manual tokens have no expiry)
  await tx.mcp_tokens.deleteMany({
    where: { grant_id: grantId, expires_timestamp: { lt: issuedAt } },
  });
  await tx.mcp_tokens.createMany({
    data: [
      {
        token_hash: hashToken(accessToken),
        grant_id: grantId,
        type: 'access',
        resource,
        scope: narrowedScope ? narrowedScope.join(' ') : null,
        expires_timestamp: issuedAt + ACCESS_TOKEN_TTL_SECONDS,
        created_timestamp: issuedAt,
      },
      {
        token_hash: hashToken(refreshToken),
        grant_id: grantId,
        type: 'refresh',
        resource,
        expires_timestamp: issuedAt + REFRESH_TOKEN_TTL_SECONDS,
        created_timestamp: issuedAt,
      },
    ],
  });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: (narrowedScope ?? scopesFor(accessMode)).join(' '),
  };
};

const revokeGrantById = async (grantId: bigint) => {
  await prisma.$transaction([
    prisma.mcp_grants.updateMany({
      where: { grant_id: grantId, revoked_timestamp: null },
      data: { revoked_timestamp: now() },
    }),
    prisma.mcp_tokens.deleteMany({ where: { grant_id: grantId } }),
  ]);
};

const checkTokenRequestResource = (requested: unknown, bound: string) => {
  if (requested === undefined || requested === null || requested === '') return;
  if (typeof requested !== 'string' || normalizeResource(requested) !== normalizeResource(bound)) {
    throw new OAuthFlowError('invalid_target', 'resource does not match the authorized resource.');
  }
};

const exchangeAuthorizationCode = async (params: Record<string, unknown>) => {
  if (typeof params.code !== 'string' || !params.code) {
    throw new OAuthFlowError('invalid_request', 'code is required.');
  }
  const codeHash = hashToken(params.code);
  const record = await prisma.mcp_auth_codes.findUnique({ where: { code_hash: codeHash } });
  if (!record) throw new OAuthFlowError('invalid_grant', 'Invalid authorization code.');

  if (record.used_timestamp !== null) {
    // A code used twice may have been stolen: revoke whatever the first use produced.
    if (record.grant_id !== null) await revokeGrantById(record.grant_id);
    throw new OAuthFlowError('invalid_grant', 'Authorization code was already used.');
  }
  if (Number(record.expires_timestamp) < now()) {
    throw new OAuthFlowError('invalid_grant', 'Authorization code has expired.');
  }
  if (params.client_id !== record.client_id) {
    throw new OAuthFlowError('invalid_grant', 'Authorization code was issued to another client.');
  }
  if (params.redirect_uri !== record.redirect_uri) {
    throw new OAuthFlowError(
      'invalid_grant',
      'redirect_uri does not match the authorization request.'
    );
  }
  if (!verifyPkceS256(params.code_verifier, record.code_challenge)) {
    throw new OAuthFlowError('invalid_grant', 'PKCE verification failed.');
  }
  checkTokenRequestResource(params.resource, record.resource);

  return withUserMcpLock(record.users_user_id, async (tx, enabled) => {
    // Claimed under the lock: a shutdown deletes pending codes, so a code it removed is gone here
    const claimed = await tx.mcp_auth_codes.updateMany({
      where: { code_hash: codeHash, used_timestamp: null },
      data: { used_timestamp: now() },
    });
    if (claimed.count !== 1) {
      throw new OAuthFlowError('invalid_grant', 'Authorization code was already used.');
    }
    if (!enabled) throw new OAuthFlowError('invalid_grant', 'MCP is turned off for this user.');

    const accessMode = record.access_mode as McpAccessMode;
    const grant = await tx.mcp_grants.create({
      data: {
        users_user_id: record.users_user_id,
        kind: 'oauth',
        client_id: record.client_id,
        name: record.client_name,
        access_mode: accessMode,
        created_timestamp: now(),
      },
    });
    await tx.mcp_auth_codes.update({
      where: { code_hash: codeHash },
      data: { grant_id: grant.grant_id },
    });
    return issueTokenPair(tx, grant.grant_id, accessMode, record.resource);
  });
};

const refreshAccessToken = async (params: Record<string, unknown>) => {
  if (typeof params.refresh_token !== 'string' || !params.refresh_token) {
    throw new OAuthFlowError('invalid_request', 'refresh_token is required.');
  }
  const tokenHash = hashToken(params.refresh_token);
  const token = await prisma.mcp_tokens.findUnique({
    where: { token_hash: tokenHash },
    include: { grant: true },
  });
  if (!token || token.type !== 'refresh' || token.grant.revoked_timestamp !== null) {
    throw new OAuthFlowError('invalid_grant', 'Invalid refresh token.');
  }
  if (token.consumed_timestamp !== null) {
    await revokeGrantById(token.grant_id);
    throw new OAuthFlowError('invalid_grant', 'Refresh token was already used; access revoked.');
  }
  if (token.expires_timestamp !== null && Number(token.expires_timestamp) < now()) {
    throw new OAuthFlowError('invalid_grant', 'Refresh token has expired.');
  }
  if (params.client_id !== token.grant.client_id) {
    throw new OAuthFlowError('invalid_grant', 'Refresh token was issued to another client.');
  }
  checkTokenRequestResource(params.resource, token.resource);
  // RFC 6749 section 6: a refresh may ask for fewer scopes, never more. Checked before the refresh
  // token is used up, so a refused request leaves it valid.
  let narrowedScope: string[] | undefined;
  if (params.scope !== undefined && params.scope !== '') {
    const requested = parseScope(params.scope);
    const granted = scopesFor(token.grant.access_mode as McpAccessMode);
    if (!requested.every((scope) => granted.includes(scope))) {
      throw new OAuthFlowError(
        'invalid_scope',
        `This connection only has these scopes: ${granted.join(' ')}.`
      );
    }
    narrowedScope = MCP_SCOPE_ORDER.filter((scope) => requested.includes(scope));
  }

  const result = await withUserMcpLock(token.grant.users_user_id, async (tx, enabled) => {
    const claimed = await tx.mcp_tokens.updateMany({
      where: { token_hash: tokenHash, consumed_timestamp: null },
      data: { consumed_timestamp: now() },
    });
    if (claimed.count !== 1) return { reused: true as const };
    if (!enabled) throw new OAuthFlowError('invalid_grant', 'MCP is turned off for this user.');
    // Re-read under the lock: the grant may have been revoked since the token was looked up
    const grant = await tx.mcp_grants.findUnique({ where: { grant_id: token.grant_id } });
    if (!grant || grant.revoked_timestamp !== null) {
      throw new OAuthFlowError('invalid_grant', 'Invalid refresh token.');
    }
    const accessMode = grant.access_mode as McpAccessMode;
    // The grant may have been narrowed since the checks above
    const kept = narrowedScope?.filter((s) => scopesFor(accessMode).includes(s));
    const scope = kept && kept.length === 0 ? ['read'] : kept;
    return {
      tokens: await issueTokenPair(tx, token.grant_id, accessMode, token.resource, scope),
    };
  });
  if ('reused' in result) {
    await revokeGrantById(token.grant_id);
    throw new OAuthFlowError('invalid_grant', 'Refresh token was already used; access revoked.');
  }
  return result.tokens;
};

/** RFC 7009. Revoking a refresh token ends the whole grant; unknown tokens are ignored. */
const revokeToken = async (params: Record<string, unknown>) => {
  if (typeof params.token !== 'string' || !params.token) {
    throw new OAuthFlowError('invalid_request', 'token is required.');
  }
  const token = await prisma.mcp_tokens.findUnique({
    where: { token_hash: hashToken(params.token) },
    include: { grant: true },
  });
  if (!token || token.grant.kind !== 'oauth') return;
  if (typeof params.client_id === 'string' && params.client_id !== token.grant.client_id) return;
  if (token.type === 'refresh') {
    await revokeGrantById(token.grant_id);
  } else {
    await prisma.mcp_tokens.deleteMany({ where: { token_hash: token.token_hash } });
  }
};

const LAST_USED_RESOLUTION_SECONDS = 60;

/** Checks a bearer token presented to /mcp. Returns null when it must be refused. */
const verifyAccessToken = async (token: string): Promise<VerifiedMcpToken | null> => {
  if (!token) return null;
  const record = await prisma.mcp_tokens.findUnique({
    where: { token_hash: hashToken(token) },
    include: { grant: { include: { users: { select: { mcp_enabled: true } } } } },
  });
  if (!record || (record.type !== 'access' && record.type !== 'manual')) return null;
  const { grant } = record;
  const currentTime = now();
  if (grant.revoked_timestamp !== null || !grant.users.mcp_enabled) return null;
  if (record.expires_timestamp !== null && Number(record.expires_timestamp) <= currentTime) {
    return null;
  }
  if (!isExpectedResource(record.resource)) return null;

  const lastUsed = grant.last_used_timestamp === null ? 0 : Number(grant.last_used_timestamp);
  if (currentTime - lastUsed >= LAST_USED_RESOLUTION_SECONDS) {
    void prisma.mcp_grants
      .update({ where: { grant_id: grant.grant_id }, data: { last_used_timestamp: currentTime } })
      .catch(() => undefined);
  }

  return {
    userId: grant.users_user_id,
    grantId: grant.grant_id,
    grantName: grant.name,
    accessMode: effectiveAccessMode(grant.access_mode as McpAccessMode, record.scope),
    clientId: grant.client_id ?? `manual-token-${grant.grant_id}`,
    // Manual tokens never expire; report a near-future expiry so the bearer gate accepts them.
    expiresAt:
      record.expires_timestamp === null
        ? currentTime + ACCESS_TOKEN_TTL_SECONDS
        : Number(record.expires_timestamp),
    resource: record.resource,
  };
};

/** Records that a grant was just used, without the throttling applied to every request. */
const markGrantUsed = async (grantId: bigint) => {
  await prisma.mcp_grants
    .update({ where: { grant_id: grantId }, data: { last_used_timestamp: now() } })
    .catch(() => undefined);
};

// USER-FACING MANAGEMENT (web session only)

const getMcpStatus = async (userId: bigint) => {
  const user = await prisma.users.findUniqueOrThrow({
    where: { user_id: userId },
    select: { mcp_enabled: true },
  });
  const grants = await prisma.mcp_grants.findMany({
    where: { users_user_id: userId, revoked_timestamp: null },
    orderBy: { created_timestamp: 'desc' },
  });
  const toDto = (grant: (typeof grants)[number]) => ({
    grant_id: grant.grant_id,
    name: grant.name,
    client_id: grant.client_id,
    access_mode: grant.access_mode as McpAccessMode,
    created_timestamp: Number(grant.created_timestamp),
    last_used_timestamp:
      grant.last_used_timestamp === null ? null : Number(grant.last_used_timestamp),
  });
  return {
    enabled: user.mcp_enabled,
    mcp_url: getMcpConfig().resource,
    apps: grants.filter((grant) => grant.kind === 'oauth').map(toDto),
    tokens: grants.filter((grant) => grant.kind === 'manual').map(toDto),
  };
};

const setMcpEnabled = async (userId: bigint, enabled: boolean) => {
  if (enabled) {
    await prisma.users.update({ where: { user_id: userId }, data: { mcp_enabled: true } });
    return;
  }
  // Turning MCP off disconnects every app and revokes every token and pending approval. Done by
  // user id under the user's lock, so nothing issued concurrently can survive it.
  await withUserMcpLock(userId, async (tx) => {
    await tx.users.update({ where: { user_id: userId }, data: { mcp_enabled: false } });
    await revokeAllForUser(userId, tx);
  });
};

/**
 * Disconnects every app of the user and revokes every token and pending approval. Run it in a
 * transaction that holds the user's row lock, so nothing issued at the same time survives it.
 */
const revokeAllForUser = async (userId: bigint, tx: Tx) => {
  await tx.mcp_grants.updateMany({
    where: { users_user_id: userId, revoked_timestamp: null },
    data: { revoked_timestamp: now() },
  });
  await tx.mcp_tokens.deleteMany({ where: { grant: { users_user_id: userId } } });
  await tx.mcp_auth_codes.deleteMany({ where: { users_user_id: userId } });
};

const findActiveGrantForUser = async (userId: bigint, grantId: bigint) => {
  const grant = await prisma.mcp_grants.findFirst({
    where: { grant_id: grantId, users_user_id: userId, revoked_timestamp: null },
  });
  if (!grant) throw APIError.notFound('Connection not found.');
  return grant;
};

const setGrantAccessMode = async (userId: bigint, grantId: bigint, accessMode: McpAccessMode) => {
  await findActiveGrantForUser(userId, grantId);
  await prisma.mcp_grants.update({
    where: { grant_id: grantId },
    data: { access_mode: accessMode },
  });
};

const revokeGrant = async (userId: bigint, grantId: bigint) => {
  await findActiveGrantForUser(userId, grantId);
  await revokeGrantById(grantId);
};

const createManualToken = async (userId: bigint, name: string, accessMode: McpAccessMode) => {
  const token = generateOpaqueToken('manual');
  const createdAt = now();
  const grant = await withUserMcpLock(userId, async (tx, enabled) => {
    if (!enabled) throw APIError.forbidden('MCP is turned off for this user.');
    return tx.mcp_grants.create({
      data: {
        users_user_id: userId,
        kind: 'manual',
        name,
        access_mode: accessMode,
        created_timestamp: createdAt,
        mcp_tokens: {
          create: {
            token_hash: hashToken(token),
            type: 'manual',
            resource: getMcpConfig().resource,
            created_timestamp: createdAt,
          },
        },
      },
    });
  });
  return { grant_id: grant.grant_id, name, access_mode: accessMode, token };
};

/** Looks up the client of a pending authorization request so the web app can show who is asking. */
const describeAuthorizationRequest = async (params: Record<string, unknown>) => {
  const { request, redirectError } = await validateAuthorizationRequest(params);
  if (redirectError) throw redirectError;
  return {
    client_id: request.client.client_id,
    client_name: request.client.client_name,
    redirect_uri: request.redirect_uri,
    requested_scopes: request.scope,
  };
};

export default {
  resolveClient,
  registerClient,
  validateAuthorizationRequest,
  describeAuthorizationRequest,
  approveAuthorization,
  denyAuthorization,
  buildErrorRedirect,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeToken,
  verifyAccessToken,
  markGrantUsed,
  getMcpStatus,
  setMcpEnabled,
  revokeAllForUser,
  setGrantAccessMode,
  revokeGrant,
  createManualToken,
};
