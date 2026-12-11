import { lookup as dnsLookup } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isAllowedRedirectUri } from './redirectUris.js';

/**
 * OAuth Client ID Metadata Documents: a client whose client_id is an https URL publishes its
 * metadata (name, redirect URIs) at that URL. The fetch refuses anything but https on public
 * addresses, follows no redirects, and is bounded in time and size.
 */

export type ClientMetadata = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
};

export class ClientMetadataError extends Error {}

export const CIMD_TIMEOUT_MS = 5000;
export const CIMD_MAX_BYTES = 16 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 100;

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['100::', 64],
  ['2001:db8::', 32],
  // 6to4 addresses carry an IPv4 address, which may be a private one
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

const embeddedIpv4 = (address: string): string | null => {
  const lower = address.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) forms
  const dotted = lower.match(/^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return null;
};

/** True for loopback, private, link-local, reserved and other non-public addresses. */
export const isNonPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return true;
};

/** Whether a client_id is a URL that should be resolved as a Client ID Metadata Document. */
export const isClientIdMetadataUrl = (clientId: unknown): clientId is string => {
  if (typeof clientId !== 'string' || clientId.length > 2000) return false;
  if (!clientId.startsWith('https://')) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.hash || url.username || url.password) return false;
  if (url.pathname === '/' || url.pathname === '') return false;
  const rawPath = clientId
    .slice('https://'.length)
    .replace(/^[^/]*/, '')
    .split(/[?#]/)[0];
  if (rawPath.split('/').some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) return false;
  return true;
};

/**
 * Whether the client can call the token endpoint without authenticating (PKCE only), the one method
 * this server offers. Clients that can use several methods list them in
 * token_endpoint_auth_methods_supported and pick one the server advertises; their
 * token_endpoint_auth_method is then only a preference (ChatGPT prefers private_key_jwt).
 */
const supportsPublicClientAuth = (doc: Record<string, unknown>) => {
  const preferred = doc.token_endpoint_auth_method;
  const supported = doc.token_endpoint_auth_methods_supported;
  return (
    preferred === undefined ||
    preferred === 'none' ||
    (Array.isArray(supported) && supported.includes('none'))
  );
};

/** Validates a fetched metadata document against the URL it was fetched from. */
export const parseClientMetadataDocument = (clientId: string, body: unknown): ClientMetadata => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ClientMetadataError('Client metadata document is not a JSON object.');
  }
  const doc = body as Record<string, unknown>;
  if (doc.client_id !== clientId) {
    throw new ClientMetadataError('Client metadata document client_id does not match its URL.');
  }
  if (
    !Array.isArray(doc.redirect_uris) ||
    doc.redirect_uris.length === 0 ||
    doc.redirect_uris.length > 20 ||
    !doc.redirect_uris.every((uri) => isAllowedRedirectUri(uri))
  ) {
    throw new ClientMetadataError('Client metadata document has invalid redirect_uris.');
  }
  if (!supportsPublicClientAuth(doc)) {
    throw new ClientMetadataError(
      'Only public clients (token_endpoint_auth_method none) are supported.'
    );
  }
  if (doc.client_secret !== undefined || doc.client_secret_expires_at !== undefined) {
    throw new ClientMetadataError('Client metadata documents must not contain a client secret.');
  }
  const fallbackName = new URL(clientId).hostname;
  const name =
    typeof doc.client_name === 'string' && doc.client_name.trim()
      ? doc.client_name.trim().slice(0, 255)
      : fallbackName;
  return { client_id: clientId, client_name: name, redirect_uris: doc.redirect_uris as string[] };
};

type Fetcher = (url: string) => Promise<unknown>;

const safeLookup: typeof dnsLookup = ((hostname, options, callback) => {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'object' && options ? options : {};
  dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err, undefined, undefined);
    const list = addresses as unknown as { address: string; family: number }[];
    if (list.length === 0 || list.some((entry) => isNonPublicAddress(entry.address))) {
      return cb(
        new ClientMetadataError(`Refusing to fetch from non-public address for ${hostname}.`),
        undefined,
        undefined
      );
    }
    if ((opts as { all?: boolean }).all) return cb(null, list as never, undefined);
    return cb(null, list[0].address, list[0].family);
  });
}) as typeof dnsLookup;

type FetchOptions = {
  /** https.request, or http.request in tests. */
  request: typeof https.request;
  /** Total time for connecting, the response and its whole body. */
  deadlineMs: number;
  /** Refuse non-public addresses. Only tests against a local server turn this off. */
  publicOnly: boolean;
};

/**
 * Fetches a JSON document with one absolute deadline (a slow server can't keep the request open by
 * sending a byte now and then), at most CIMD_MAX_BYTES of body, and closes any response it doesn't
 * use.
 */
export const createJsonFetcher =
  (options: FetchOptions): Fetcher =>
  (clientId) =>
    new Promise((resolve, reject) => {
      const url = new URL(clientId);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (options.publicOnly && isIP(host) && isNonPublicAddress(host)) {
        reject(new ClientMetadataError('Refusing to fetch from a non-public address.'));
        return;
      }
      let finished = false;
      let response: IncomingMessage | undefined;
      const finish = (error: Error | null, value?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        if (error) {
          response?.destroy();
          request.destroy();
          reject(error);
        } else {
          resolve(value);
        }
      };
      const deadline = setTimeout(
        () => finish(new ClientMetadataError('Client metadata fetch timed out.')),
        options.deadlineMs
      );
      const request = options.request(
        url,
        {
          method: 'GET',
          headers: { accept: 'application/json', 'user-agent': 'MyFin-API' },
          ...(options.publicOnly ? { lookup: safeLookup } : {}),
        },
        (res) => {
          response = res;
          if (res.statusCode !== 200) {
            finish(new ClientMetadataError(`Client metadata fetch returned ${res.statusCode}.`));
            return;
          }
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > CIMD_MAX_BYTES) {
            finish(new ClientMetadataError('Client metadata document is too large.'));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > CIMD_MAX_BYTES) {
              finish(new ClientMetadataError('Client metadata document is too large.'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              finish(new ClientMetadataError('Client metadata document is not valid JSON.'));
            }
          });
          res.on('error', (err) => finish(new ClientMetadataError(err.message)));
        }
      );
      request.on('error', (err) =>
        finish(err instanceof ClientMetadataError ? err : new ClientMetadataError(err.message))
      );
      request.end();
    });

const httpsFetchJson = createJsonFetcher({
  request: https.request,
  deadlineMs: CIMD_TIMEOUT_MS,
  publicOnly: true,
});

let fetcher: Fetcher = httpsFetchJson;
const cache = new Map<string, { value: ClientMetadata; expiresAt: number }>();

/** Test hook: replace the network fetch. Pass nothing to restore the real one. */
export const setClientMetadataFetcher = (custom?: Fetcher) => {
  fetcher = custom ?? httpsFetchJson;
  cache.clear();
};

export const fetchClientMetadata = async (clientId: string): Promise<ClientMetadata> => {
  if (!isClientIdMetadataUrl(clientId)) {
    throw new ClientMetadataError('client_id is not a valid metadata document URL.');
  }
  const cached = cache.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const value = parseClientMetadataDocument(clientId, await fetcher(clientId));
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(clientId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
};
