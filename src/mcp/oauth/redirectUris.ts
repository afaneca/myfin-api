const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const FORBIDDEN_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'about:',
]);

const parse = (uri: unknown): URL | null => {
  if (typeof uri !== 'string' || uri.length > 2000) return null;
  try {
    return new URL(uri);
  } catch {
    return null;
  }
};

const isLoopbackHttp = (url: URL) => url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);

/**
 * Whether a client may register this redirect URI: https, http on a loopback address (native apps,
 * RFC 8252) or a private-use scheme. Fragments and credentials are never allowed.
 */
export const isAllowedRedirectUri = (uri: unknown): uri is string => {
  const url = parse(uri);
  if (!url) return false;
  if (url.hash || url.username || url.password) return false;
  if (FORBIDDEN_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return isLoopbackHttp(url);
  // Private-use URI schemes for native apps, e.g. com.example.app:/callback or cursor://...
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
};

/**
 * Matches a redirect_uri from a request against the registered ones. Comparison is an exact string
 * match, except that loopback http redirects may use any port (RFC 8252 section 7.3).
 */
export const matchRedirectUri = (requested: unknown, registered: string[]): boolean => {
  if (typeof requested !== 'string' || !isAllowedRedirectUri(requested)) return false;
  if (registered.includes(requested)) return true;

  const requestedUrl = parse(requested);
  if (!requestedUrl || !isLoopbackHttp(requestedUrl)) return false;
  return registered.some((candidate) => {
    const url = parse(candidate);
    return (
      !!url &&
      isLoopbackHttp(url) &&
      url.hostname === requestedUrl.hostname &&
      url.pathname === requestedUrl.pathname &&
      url.search === requestedUrl.search
    );
  });
};
