import { afterEach, describe, expect, test } from 'vitest';
import {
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
