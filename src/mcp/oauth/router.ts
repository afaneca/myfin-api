import express, { type Request, type Response, type Router } from 'express';
import { hourlyRateLimiter } from '../../middlewares/rateLimiter.js';
import McpAuthService, { OAuthFlowError } from '../../services/mcpAuthService.js';
import Logger from '../../utils/Logger.js';
import { MCP_SCOPES, getMcpConfig } from '../config.js';

export const protectedResourceMetadata = () => {
  const config = getMcpConfig();
  return {
    resource: config.resource,
    authorization_servers: [config.publicUrl],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'MyFin',
  };
};

export const authorizationServerMetadata = () => {
  const { publicUrl } = getMcpConfig();
  return {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/oauth/authorize`,
    token_endpoint: `${publicUrl}/oauth/token`,
    registration_endpoint: `${publicUrl}/oauth/register`,
    revocation_endpoint: `${publicUrl}/oauth/revoke`,
    scopes_supported: [...MCP_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
};

const sendOAuthError = (res: Response, err: unknown) => {
  if (err instanceof OAuthFlowError) {
    res.status(err.status).json({ error: err.error, error_description: err.message });
    return;
  }
  Logger.addLog(err as string);
  res.status(500).json({ error: 'server_error', error_description: 'Unexpected error.' });
};

const noStore = (_req: Request, res: Response, next: () => void) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  next();
};

const queryParams = (req: Request): Record<string, unknown> => {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(req.query)) {
    // Repeated parameters are invalid in OAuth requests; keep only plain strings.
    if (typeof value === 'string') params[key] = value;
  }
  return params;
};

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string
  );

const callbackHost = (redirectUri: string) => {
  const url = new URL(redirectUri);
  return url.host || url.protocol.replace(':', '');
};

/**
 * Shows an authorization error on MyFin. Callbacks come from clients that registered themselves,
 * so the browser is never sent to one automatically: when the callback is known to be registered,
 * the page links back to it and the user decides whether to follow.
 */
export const authorizeErrorPage = (message: string, returnUrl?: string) => {
  const back = returnUrl
    ? `<p><a href="${escapeHtml(returnUrl)}" rel="noreferrer">Return to ${escapeHtml(callbackHost(returnUrl))}</a></p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MyFin</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>
</head>
<body>
<h1>MyFin could not connect this app</h1>
<p>${escapeHtml(message)}</p>
${back}
</body>
</html>`;
};

const sendAuthorizeError = (res: Response, message: string, returnUrl?: string) => {
  res
    .status(400)
    .set(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    )
    .set('X-Frame-Options', 'DENY')
    .set('Referrer-Policy', 'no-referrer')
    .type('html')
    .send(authorizeErrorPage(message, returnUrl));
};

const authorize = async (req: Request, res: Response) => {
  const params = queryParams(req);
  try {
    const { redirectError } = await McpAuthService.validateAuthorizationRequest(params);
    if (redirectError) {
      const state = typeof params.state === 'string' ? params.state : undefined;
      sendAuthorizeError(
        res,
        redirectError.message,
        McpAuthService.buildErrorRedirect(params.redirect_uri as string, state, redirectError)
      );
      return;
    }
    const search = new URLSearchParams(params as Record<string, string>).toString();
    res.redirect(302, `${getMcpConfig().webUrl}/#/oauth/authorize?${search}`);
  } catch (err) {
    if (err instanceof OAuthFlowError) {
      // The client or redirect_uri is unknown, so there is nowhere safe to send the user back to.
      sendAuthorizeError(res, err.message);
      return;
    }
    sendOAuthError(res, err);
  }
};

const token = async (req: Request, res: Response) => {
  const params = (req.body ?? {}) as Record<string, unknown>;
  try {
    if (params.grant_type === 'authorization_code') {
      res.json(await McpAuthService.exchangeAuthorizationCode(params));
    } else if (params.grant_type === 'refresh_token') {
      res.json(await McpAuthService.refreshAccessToken(params));
    } else {
      throw new OAuthFlowError('unsupported_grant_type', 'Unsupported grant_type.');
    }
  } catch (err) {
    sendOAuthError(res, err);
  }
};

const register = async (req: Request, res: Response) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new OAuthFlowError('invalid_client_metadata', 'Expected a JSON object.');
    }
    res.status(201).json(await McpAuthService.registerClient(body));
  } catch (err) {
    sendOAuthError(res, err);
  }
};

const revoke = async (req: Request, res: Response) => {
  try {
    await McpAuthService.revokeToken((req.body ?? {}) as Record<string, unknown>);
    res.status(200).end();
  } catch (err) {
    sendOAuthError(res, err);
  }
};

export const REGISTER_LIMIT_PER_HOUR = 20;
export const AUTHORIZE_LIMIT_PER_HOUR = 60;

export const createOAuthRouter = (): Router => {
  const router = express.Router();
  router.get(
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/{*rest}'],
    (_req, res) => {
      res.json(protectedResourceMetadata());
    }
  );
  router.get(
    ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/{*rest}'],
    (_req, res) => {
      res.json(authorizationServerMetadata());
    }
  );
  // Each registration stores a client and each authorization may fetch a client's metadata URL
  router.get('/oauth/authorize', hourlyRateLimiter(AUTHORIZE_LIMIT_PER_HOUR), authorize);
  router.post('/oauth/token', noStore, token);
  router.post('/oauth/register', hourlyRateLimiter(REGISTER_LIMIT_PER_HOUR), noStore, register);
  router.post('/oauth/revoke', revoke);
  return router;
};
