export type McpConfig = {
  enabled: boolean;
  /** Public base URL of the API, without a trailing slash. Also the OAuth issuer. */
  publicUrl: string;
  /** Public URL of the web app, without a trailing slash. */
  webUrl: string;
  /** The protected resource identifier: `<publicUrl>/mcp`. */
  resource: string;
};

export const MCP_SCOPES = ['read', 'write'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 24 * 60 * 60;
export const AUTH_CODE_TTL_SECONDS = 60;

const trimTrailingSlash = (url: string) => url.replace(/\/+$/, '');

const parseHttpUrl = (name: string, value: string | undefined): string => {
  if (!value || !value.trim()) {
    throw new Error(
      `${name} is required when MCP is enabled. Set it, or set MCP_ENABLED=false to turn MCP off.`
    );
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${name} must be an absolute URL (got "${value}").`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must use http or https (got "${value}").`);
  }
  if (url.search || url.hash) {
    throw new Error(`${name} must not contain a query string or fragment (got "${value}").`);
  }
  return trimTrailingSlash(url.toString());
};

export const isMcpEnabled = () =>
  (process.env.MCP_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

/**
 * Reads and validates the MCP settings from the environment. Throws a descriptive error when MCP is
 * enabled but its required settings are missing or invalid.
 */
export const loadMcpConfig = (): McpConfig => {
  if (!isMcpEnabled()) {
    return { enabled: false, publicUrl: '', webUrl: '', resource: '' };
  }
  const publicUrl = parseHttpUrl('MCP_PUBLIC_URL', process.env.MCP_PUBLIC_URL);
  const webUrl = parseHttpUrl('MYFIN_WEB_URL', process.env.MYFIN_WEB_URL);
  return { enabled: true, publicUrl, webUrl, resource: `${publicUrl}/mcp` };
};

/**
 * Where clients find the protected resource metadata. Kept under MCP_PUBLIC_URL so it also works
 * when the API is served under a path prefix.
 */
export const protectedResourceMetadataUrl = (config: McpConfig) =>
  `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;

let cachedConfig: McpConfig | undefined;

export const getMcpConfig = (): McpConfig => {
  if (!cachedConfig) cachedConfig = loadMcpConfig();
  return cachedConfig;
};

/** Test helper: forget the cached config so the next read picks up changed env vars. */
export const resetMcpConfigCache = () => {
  cachedConfig = undefined;
};
