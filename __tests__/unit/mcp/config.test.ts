import { afterEach, describe, expect, test } from 'vitest';
import { loadMcpConfig } from '../../../src/mcp/config.js';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('MCP config', () => {
  test('is enabled by default and requires both URLs', () => {
    Reflect.deleteProperty(process.env, 'MCP_ENABLED');
    Reflect.deleteProperty(process.env, 'MCP_PUBLIC_URL');
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(() => loadMcpConfig()).toThrow(/MCP_PUBLIC_URL is required/);
    process.env.MCP_PUBLIC_URL = 'https://api.example/';
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    expect(() => loadMcpConfig()).toThrow(/MYFIN_WEB_URL is required/);
  });

  test('builds the resource from MCP_PUBLIC_URL', () => {
    process.env.MCP_PUBLIC_URL = 'https://api.example/myfin/';
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(loadMcpConfig()).toEqual({
      enabled: true,
      publicUrl: 'https://api.example/myfin',
      webUrl: 'https://web.example',
      resource: 'https://api.example/myfin/mcp',
    });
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
    expect(loadMcpConfig().enabled).toBe(false);
  });
});
