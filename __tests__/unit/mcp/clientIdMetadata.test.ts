import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import {
  CIMD_MAX_BYTES,
  createJsonFetcher,
  fetchClientMetadata,
  isClientIdMetadataUrl,
  isNonPublicAddress,
  parseClientMetadataDocument,
  setClientMetadataFetcher,
} from '../../../src/mcp/oauth/clientIdMetadata.js';

const CLIENT_ID = 'https://client.example/oauth/metadata.json';

afterEach(() => setClientMetadataFetcher());

describe('client ID metadata document URLs', () => {
  test('accepts https URLs with a path', () => {
    expect(isClientIdMetadataUrl(CLIENT_ID)).toBe(true);
  });

  test('refuses other schemes, bare origins, fragments, credentials and dot segments', () => {
    expect(isClientIdMetadataUrl('http://client.example/metadata.json')).toBe(false);
    expect(isClientIdMetadataUrl('https://client.example/')).toBe(false);
    expect(isClientIdMetadataUrl('https://client.example')).toBe(false);
    expect(isClientIdMetadataUrl('https://client.example/m.json#x')).toBe(false);
    expect(isClientIdMetadataUrl('https://u:p@client.example/m.json')).toBe(false);
    expect(isClientIdMetadataUrl('https://client.example/a/../m.json')).toBe(false);
    expect(isClientIdMetadataUrl('https://client.example/a/%2e%2e/m.json')).toBe(false);
    expect(isClientIdMetadataUrl('mcp-1234')).toBe(false);
  });
});

describe('non-public addresses', () => {
  test.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:192.168.0.1',
    '64:ff9b::10.0.0.1',
    '2002:c0a8:101::1',
    'not-an-ip',
  ])('%s is refused', (address) => {
    expect(isNonPublicAddress(address)).toBe(true);
  });

  test.each(['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'])('%s is public', (address) => {
    expect(isNonPublicAddress(address)).toBe(false);
  });
});

describe('client metadata document validation', () => {
  const valid = {
    client_id: CLIENT_ID,
    client_name: 'Example App',
    redirect_uris: ['https://client.example/callback'],
  };

  test('accepts a valid document', () => {
    expect(parseClientMetadataDocument(CLIENT_ID, valid)).toEqual(valid);
  });

  test('requires client_id to equal the URL', () => {
    expect(() =>
      parseClientMetadataDocument(CLIENT_ID, { ...valid, client_id: 'https://other.example/m' })
    ).toThrow(/does not match/);
  });

  test('requires valid redirect URIs', () => {
    expect(() => parseClientMetadataDocument(CLIENT_ID, { ...valid, redirect_uris: [] })).toThrow();
    expect(() =>
      parseClientMetadataDocument(CLIENT_ID, {
        ...valid,
        redirect_uris: ['http://evil.example/cb'],
      })
    ).toThrow();
  });

  test('accepts a client that prefers another auth method but also supports none', () => {
    // What ChatGPT publishes
    const doc = {
      ...valid,
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      jwks_uri: 'https://client.example/jwks.json',
    };
    expect(parseClientMetadataDocument(CLIENT_ID, doc)).toEqual(valid);
  });

  test('refuses clients that only support private_key_jwt', () => {
    const doc = { ...valid, token_endpoint_auth_method: 'private_key_jwt' };
    expect(() => parseClientMetadataDocument(CLIENT_ID, doc)).toThrow(/public clients/);
    expect(() =>
      parseClientMetadataDocument(CLIENT_ID, {
        ...doc,
        token_endpoint_auth_methods_supported: ['private_key_jwt'],
      })
    ).toThrow(/public clients/);
  });

  test('refuses confidential clients', () => {
    expect(() =>
      parseClientMetadataDocument(CLIENT_ID, {
        ...valid,
        token_endpoint_auth_method: 'client_secret_basic',
      })
    ).toThrow(/public clients/);
    expect(() =>
      parseClientMetadataDocument(CLIENT_ID, { ...valid, client_secret: 'x' })
    ).toThrow();
  });

  test('falls back to the hostname when there is no client_name', () => {
    const { client_name, ...rest } = valid;
    expect(parseClientMetadataDocument(CLIENT_ID, rest).client_name).toBe('client.example');
  });
});

describe('fetching client metadata', () => {
  test('uses the fetched document and caches it', async () => {
    let calls = 0;
    setClientMetadataFetcher(async () => {
      calls++;
      return {
        client_id: CLIENT_ID,
        client_name: 'Cached',
        redirect_uris: ['https://c.example/cb'],
      };
    });
    expect((await fetchClientMetadata(CLIENT_ID)).client_name).toBe('Cached');
    expect((await fetchClientMetadata(CLIENT_ID)).client_name).toBe('Cached');
    expect(calls).toBe(1);
  });

  test('refuses loopback and private hosts before connecting', async () => {
    await expect(fetchClientMetadata('https://127.0.0.1/metadata.json')).rejects.toThrow(
      /non-public/
    );
    await expect(fetchClientMetadata('https://[::1]/metadata.json')).rejects.toThrow(/non-public/);
    await expect(fetchClientMetadata('https://localhost/metadata.json')).rejects.toThrow(
      /non-public/
    );
  });
});

describe('fetch deadline and response handling', () => {
  type Handler = (req: IncomingMessage, res: ServerResponse) => void;
  const servers: Server[] = [];
  const sockets = new Set<Socket>();

  const serve = async (handler: Handler) => {
    const server = createServer(handler);
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/metadata.json`;
  };

  const fetchJson = createJsonFetcher({
    request: http.request,
    deadlineMs: 300,
    publicOnly: false,
  });

  /** Waits until the server has seen every client connection close. */
  const connectionsClosed = async () => {
    for (let i = 0; i < 50 && sockets.size > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return sockets.size === 0;
  };

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  test('reads a normal document', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await expect(fetchJson(url)).resolves.toEqual({ ok: true });
  });

  test('a body that keeps dripping is cut off at the total deadline', async () => {
    let timer: NodeJS.Timeout | undefined;
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"a":"');
      // One byte every 50ms never trips an inactivity timeout, and would take 10s in all
      let left = 200;
      timer = setInterval(() => {
        if (left-- <= 0) {
          clearInterval(timer);
          res.end('"}');
        } else {
          res.write('x');
        }
      }, 50);
    });
    const started = Date.now();
    await expect(fetchJson(url)).rejects.toThrow('timed out');
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await connectionsClosed()).toBe(true);
    clearInterval(timer);
  });

  test('a server that never answers is cut off at the deadline', async () => {
    const url = await serve(() => undefined);
    await expect(fetchJson(url)).rejects.toThrow('timed out');
    expect(await connectionsClosed()).toBe(true);
  });

  test('a non-200 response is closed without reading its body', async () => {
    let written = 0;
    const url = await serve((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      const timer = setInterval(() => {
        written += 1024;
        if (!res.write(Buffer.alloc(1024))) clearInterval(timer);
      }, 5);
      res.on('close', () => clearInterval(timer));
    });
    await expect(fetchJson(url)).rejects.toThrow('returned 404');
    expect(await connectionsClosed()).toBe(true);
    expect(written).toBeLessThan(64 * 1024);
  });

  test('the size limit applies without a content-length header', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(`{"a":"${'x'.repeat(CIMD_MAX_BYTES)}`);
      res.end('"}');
    });
    await expect(fetchJson(url)).rejects.toThrow('too large');
    expect(await connectionsClosed()).toBe(true);
  });
});
