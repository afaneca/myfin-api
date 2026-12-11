export type McpConfig = {
  enabled: boolean;
  /**
   * Required settings that are unset. MCP stays off while this is non-empty, even when MCP_ENABLED
   * is true, so servers upgrading without the new settings keep starting.
   */
  missing: string[];
  /** Public base URL of the API, without a trailing slash. Also the OAuth issuer. */
  publicUrl: string;
  /** Public URL of the web app, without a trailing slash. */
  webUrl: string;
  /** The protected resource identifier: `<publicUrl>/mcp`. */
  resource: string;
  /**
   * Browser origins allowed to call /mcp: the web app, the API itself and MCP_ALLOWED_ORIGINS.
   * Requests without an Origin header (native apps, CLIs) aren't affected.
   */
  allowedOrigins: string[];
};

export const MCP_SCOPES = ['read', 'write'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 24 * 60 * 60;
export const AUTH_CODE_TTL_SECONDS = 60;

const trimTrailingSlash = (url: string) => url.replace(/\/+$/, '');

/** Returns undefined when the value is unset. Throws when it is set but not a valid URL. */
const parseHttpUrl = (name: string, value: string | undefined): string | undefined => {
  if (!value || !value.trim()) return undefined;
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

const isMcpSwitchedOn = () => (process.env.MCP_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

const DISABLED: Omit<McpConfig, 'missing'> = {
  enabled: false,
  publicUrl: '',
  webUrl: '',
  resource: '',
  allowedOrigins: [],
};

/** Comma-separated origins, e.g. "https://inspector.example, http://localhost:6274". */
const parseOrigins = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => new URL(parseHttpUrl('MCP_ALLOWED_ORIGINS', entry) as string).origin);

/**
 * Reads and validates the MCP settings from the environment. When MCP is enabled but
 * MCP_PUBLIC_URL or MYFIN_WEB_URL is unset, MCP is turned off and `missing` names them. Throws only
 * when a URL is set to an invalid value.
 */
export const loadMcpConfig = (): McpConfig => {
  if (!isMcpSwitchedOn()) return { ...DISABLED, missing: [] };
  const publicUrl = parseHttpUrl('MCP_PUBLIC_URL', process.env.MCP_PUBLIC_URL);
  const webUrl = parseHttpUrl('MYFIN_WEB_URL', process.env.MYFIN_WEB_URL);
  const missing = [...(publicUrl ? [] : ['MCP_PUBLIC_URL']), ...(webUrl ? [] : ['MYFIN_WEB_URL'])];
  if (!publicUrl || !webUrl) return { ...DISABLED, missing };
  const allowedOrigins = [
    ...new Set([
      new URL(webUrl).origin,
      new URL(publicUrl).origin,
      ...parseOrigins(process.env.MCP_ALLOWED_ORIGINS),
    ]),
  ];
  return {
    enabled: true,
    missing,
    publicUrl,
    webUrl,
    resource: `${publicUrl}/mcp`,
    allowedOrigins,
  };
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

export type McpServerStatus = 'enabled' | 'disabled' | 'not_configured';

/**
 * MCP availability on this server, for the web app: `disabled` when MCP_ENABLED=false,
 * `not_configured` when MCP_PUBLIC_URL or MYFIN_WEB_URL is missing, otherwise `enabled`.
 */
export const getMcpServerStatus = (): McpServerStatus => {
  const config = getMcpConfig();
  if (config.enabled) return 'enabled';
  return config.missing.length > 0 ? 'not_configured' : 'disabled';
};

/** Whether MCP is on server-wide: MCP_ENABLED is not false and both URLs are set. */
export const isMcpEnabled = () => getMcpConfig().enabled;

/** Test helper: forget the cached config so the next read picks up changed env vars. */
export const resetMcpConfigCache = () => {
  cachedConfig = undefined;
};
