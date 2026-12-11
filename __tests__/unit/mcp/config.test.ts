import { afterEach, describe, expect, test } from 'vitest';
import { loadMcpConfig } from '../../../src/mcp/config.js';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('MCP config', () => {
  test('stays off and names the missing URLs when they are unset', () => {
    Reflect.deleteProperty(process.env, 'MCP_ENABLED');
    Reflect.deleteProperty(process.env, 'MCP_PUBLIC_URL');
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    expect(loadMcpConfig()).toMatchObject({
      enabled: false,
      missing: ['MCP_PUBLIC_URL', 'MYFIN_WEB_URL'],
    });
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(loadMcpConfig()).toMatchObject({ enabled: false, missing: ['MCP_PUBLIC_URL'] });
    process.env.MCP_PUBLIC_URL = 'https://api.example/';
    process.env.MYFIN_WEB_URL = '  ';
    expect(loadMcpConfig()).toMatchObject({ enabled: false, missing: ['MYFIN_WEB_URL'] });
  });

  test('still fails on an invalid URL even when the other one is missing', () => {
    Reflect.deleteProperty(process.env, 'MCP_ENABLED');
    process.env.MCP_PUBLIC_URL = 'not a url';
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    expect(() => loadMcpConfig()).toThrow(/MCP_PUBLIC_URL must be an absolute URL/);
  });

  test('builds the resource from MCP_PUBLIC_URL', () => {
    process.env.MCP_PUBLIC_URL = 'https://api.example/myfin/';
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(loadMcpConfig()).toEqual({
      enabled: true,
      missing: [],
      publicUrl: 'https://api.example/myfin',
      webUrl: 'https://web.example',
      resource: 'https://api.example/myfin/mcp',
      allowedOrigins: ['https://web.example', 'https://api.example'],
    });
  });

  test('MCP_ALLOWED_ORIGINS adds browser origins and rejects invalid ones', () => {
    process.env.MCP_PUBLIC_URL = 'https://api.example';
    process.env.MYFIN_WEB_URL = 'https://web.example/app/';
    process.env.MCP_ALLOWED_ORIGINS = ' http://localhost:6274 , https://inspector.example/,,';
    expect(loadMcpConfig().allowedOrigins).toEqual([
      'https://web.example',
      'https://api.example',
      'http://localhost:6274',
      'https://inspector.example',
    ]);
    process.env.MCP_ALLOWED_ORIGINS = 'inspector.example';
    expect(() => loadMcpConfig()).toThrow(/MCP_ALLOWED_ORIGINS must be an absolute URL/);
  });

  test('rejects invalid URLs', () => {
    process.env.MCP_PUBLIC_URL = 'api.example';
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(() => loadMcpConfig()).toThrow(/absolute URL/);
    process.env.MCP_PUBLIC_URL = 'ftp://api.example';
    expect(() => loadMcpConfig()).toThrow(/http or https/);
  });

  test('MCP_ENABLED=false needs no other settings', () => {
    process.env.MCP_ENABLED = 'false';
    Reflect.deleteProperty(process.env, 'MCP_PUBLIC_URL');
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    expect(loadMcpConfig()).toMatchObject({ enabled: false, missing: [] });
  });
});

describe('effective access mode of a token', () => {
  test('is the grant mode narrowed by the token scope', async () => {
    const { effectiveAccessMode } = await import('../../../src/services/mcpAuthService.js');
    expect(effectiveAccessMode('full', null)).toBe('full');
    expect(effectiveAccessMode('full', 'read write')).toBe('full');
    expect(effectiveAccessMode('full', 'read')).toBe('read_only');
    expect(effectiveAccessMode('read_only', null)).toBe('read_only');
    expect(effectiveAccessMode('read_only', 'read write')).toBe('read_only');
  });
});

describe('scope hierarchy', () => {
  test('write includes read, and the result is always read or read write', async () => {
    const { parseScope } = await import('../../../src/services/mcpAuthService.js');
    expect(parseScope(undefined)).toEqual(['read']);
    expect(parseScope('read')).toEqual(['read']);
    expect(parseScope('write')).toEqual(['read', 'write']);
    expect(parseScope('write read write')).toEqual(['read', 'write']);
    expect(() => parseScope('read admin')).toThrow('Supported scopes');
  });
});
