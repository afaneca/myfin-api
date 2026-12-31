import { createRequire } from 'node:module';
import { type OAuthTokenVerifier, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  type AuthInfo,
  McpServer,
  OAuthError,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { prisma } from '../config/prisma.js';
import McpAuthService, { type McpAccessMode } from '../services/mcpAuthService.js';
import Logger from '../utils/Logger.js';
import { getMcpConfig, protectedResourceMetadataUrl } from './config.js';
import { InternalApiError, createInternalApi } from './internalApi.js';
import { UNTRUSTED_TEXT_NOTE } from './tools/format.js';
import { investTransactionTools } from './tools/investTransactions.js';
import { readTools } from './tools/readTools.js';
import { transactionImportTools } from './tools/transactionImport.js';
import { type McpToolDefinition, type ToolContext, ToolInputError } from './tools/types.js';
import { writeTools } from './tools/writeTools.js';

const require = createRequire(import.meta.url);
const { version } = require('../../package.json');

/** How long clients may cache tools/list. Short, so access mode changes apply within a minute. */
export const TOOL_LIST_TTL_MS = 60_000;

export const allTools: McpToolDefinition[] = [
  ...readTools,
  ...writeTools,
  ...transactionImportTools,
  ...investTransactionTools,
];
export const writeToolNames = new Set(
  allTools.filter((tool) => tool.access === 'write').map((tool) => tool.name)
);

export type McpCaller = {
  userId: bigint;
  username: string;
  currency: string;
  accessMode: McpAccessMode;
  grantId: bigint;
  grantName: string;
};

const SERVER_INSTRUCTIONS = [
  "MyFin is the user's personal finance app. Amounts are decimals in the currency each tool returns.",
  'Ids are returned next to names; use list_categories_entities_tags to map names to ids.',
  'Start with get_overview for a summary.',
  'Tools that change data are only available when the user allowed changes. Before calling one, resolve ids with the list tools and confirm anything ambiguous (amount, date, account, category) with the user.',
  UNTRUSTED_TEXT_NOTE,
].join(' ');

/** One line per write tool call: who, through which connection, which tool and record. */
export const auditWrite = (
  caller: McpCaller,
  toolName: string,
  outcome: 'ok' | 'failed',
  recordId: string | undefined
) => {
  Logger.addLog(
    `MCP write: tool=${toolName} outcome=${outcome} user=${caller.username} (id ${caller.userId}) connection="${caller.grantName}" (grant ${caller.grantId}) record=${recordId ?? 'none'}`,
    true
  );
};

const callerFrom = (authInfo: AuthInfo | undefined): McpCaller | undefined =>
  authInfo?.extra?.caller as McpCaller | undefined;

const toolResult = (data: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
});

const toolError = (message: string) => ({
  content: [{ type: 'text' as const, text: message }],
  isError: true,
});

export const buildMcpServer = (caller: McpCaller) => {
  const server = new McpServer(
    { name: 'myfin', title: 'MyFin', version },
    {
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: { 'tools/list': { ttlMs: TOOL_LIST_TTL_MS, cacheScope: 'private' } },
    }
  );
  const canWrite = caller.accessMode === 'full';
  const api = createInternalApi(
    { userId: caller.userId, username: caller.username },
    { allowWrites: canWrite }
  );

  for (const tool of allTools) {
    if (tool.access === 'write' && !canWrite) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { title: tool.title, ...tool.annotations },
      },
      async (args: Record<string, unknown>) => {
        let recordId: string | undefined;
        const ctx: ToolContext = {
          api,
          currency: caller.currency,
          userId: caller.userId,
          setAuditRecord: (id) => {
            recordId = id;
          },
        };
        const isWrite = tool.access === 'write';
        try {
          const result = await tool.run(args, ctx);
          if (isWrite) {
            auditWrite(caller, tool.name, 'ok', recordId);
            await McpAuthService.markGrantUsed(caller.grantId);
          }
          return toolResult(result);
        } catch (err) {
          if (isWrite) auditWrite(caller, tool.name, 'failed', recordId);
          if (err instanceof ToolInputError) return toolError(err.message);
          if (err instanceof InternalApiError) {
            return toolError(`MyFin refused the request (${err.status}): ${err.message}`);
          }
          Logger.addLog(`MCP tool ${tool.name} failed: ${(err as Error)?.message}`);
          return toolError('MyFin could not complete this request.');
        }
      }
    );
  }
  return server;
};

const verifier: OAuthTokenVerifier = {
  verifyAccessToken: async (token: string): Promise<AuthInfo> => {
    const verified = await McpAuthService.verifyAccessToken(token);
    if (!verified) throw new OAuthError('invalid_token', 'The access token is invalid or expired.');
    const user = await prisma.users.findUnique({
      where: { user_id: verified.userId },
      select: { username: true, currency: true },
    });
    if (!user) throw new OAuthError('invalid_token', 'The access token is invalid or expired.');
    const caller: McpCaller = {
      userId: verified.userId,
      username: user.username,
      currency: user.currency,
      accessMode: verified.accessMode,
      grantId: verified.grantId,
      grantName: verified.grantName,
    };
    return {
      token,
      clientId: verified.clientId,
      scopes: verified.accessMode === 'full' ? ['read', 'write'] : ['read'],
      expiresAt: verified.expiresAt,
      resource: new URL(verified.resource),
      extra: { caller },
    };
  },
};

const calledToolNames = (body: unknown): string[] => {
  const messages = Array.isArray(body) ? body : [body];
  return messages
    .filter((msg) => msg && typeof msg === 'object' && msg.method === 'tools/call')
    .map((msg) => String(msg.params?.name ?? ''));
};

/**
 * Write tools are not even listed to read-only grants, but a client may still call one by name
 * (for example with a stale tool list). Answer those with 403 insufficient_scope.
 */
const writeScopeGuard: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  const caller = callerFrom(req.auth);
  if (
    caller?.accessMode !== 'full' &&
    calledToolNames(req.body).some((n) => writeToolNames.has(n))
  ) {
    const metadataUrl = protectedResourceMetadataUrl(getMcpConfig());
    res
      .status(403)
      .set(
        'WWW-Authenticate',
        `Bearer error="insufficient_scope", scope="read write", resource_metadata="${metadataUrl}", error_description="This connection has read-only access."`
      )
      .json({
        error: 'insufficient_scope',
        error_description: 'This connection has read-only access.',
      });
    return;
  }
  next();
};

/**
 * Refuses browser requests to /mcp from origins that aren't allowed (DNS rebinding, other sites).
 * Mounted before the app-wide CORS middleware, so preflights from those origins fail too. Requests
 * without an Origin header come from native apps and pass.
 */
export const mcpOriginGuard: RequestHandler = (req, res, next) => {
  const config = getMcpConfig();
  const origin = req.headers.origin;
  if (!config.enabled || origin === undefined || config.allowedOrigins.includes(origin)) {
    next();
    return;
  }
  res.status(403).json({
    error: 'forbidden_origin',
    error_description:
      'This origin may not call the MCP endpoint. Add it to MCP_ALLOWED_ORIGINS to allow it.',
  });
};

/** Browser-based clients (such as the MCP Inspector) need to read these response headers. */
const exposeMcpHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Api-Version, WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version'
  );
  next();
};

export const createMcpRoute = (): RequestHandler[] => {
  const config = getMcpConfig();
  const auth = requireBearerAuth({
    verifier,
    requiredScopes: ['read'],
    resourceMetadataUrl: protectedResourceMetadataUrl(config),
    expectedResource: new URL(config.resource),
  });
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const caller = callerFrom(authInfo);
      if (!caller) throw new Error('MCP request reached the server without an authenticated user.');
      return buildMcpServer(caller);
    },
    {
      onerror: (err) => Logger.addLog(`MCP error: ${err.message}`),
    }
  );
  const node = toNodeHandler(handler);
  return [exposeMcpHeaders, auth, writeScopeGuard, (req, res) => void node(req, res, req.body)];
};
