import type { Express } from 'express';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getMcpServerStatus, isMcpEnabled, resetMcpConfigCache } from '../../../src/mcp/config.js';
import { registerMcp } from '../../../src/mcp/index.js';

const saved = { ...process.env };

const fakeApp = () => {
  const app = { use: vi.fn(), all: vi.fn() };
  return { app, express: app as unknown as Express };
};

describe('registerMcp', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMcpConfigCache();
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...saved };
    resetMcpConfigCache();
    log.mockRestore();
  });

  test('mounts nothing and warns when the URLs are missing', () => {
    Reflect.deleteProperty(process.env, 'MCP_ENABLED');
    Reflect.deleteProperty(process.env, 'MCP_PUBLIC_URL');
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    const { app, express } = fakeApp();

    expect(() => registerMcp(express)).not.toThrow();

    expect(app.use).not.toHaveBeenCalled();
    expect(app.all).not.toHaveBeenCalled();
    expect(isMcpEnabled()).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(
      /^WARNING: MCP server disabled because MCP_PUBLIC_URL and MYFIN_WEB_URL are not set/
    );
  });

  test('names only the missing URL', () => {
    process.env.MCP_ENABLED = 'true';
    process.env.MCP_PUBLIC_URL = 'https://api.example';
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    const { app, express } = fakeApp();

    registerMcp(express);

    expect(app.all).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toMatch(/because MYFIN_WEB_URL is not set/);
  });

  test('fails at startup when a URL is set but invalid', () => {
    process.env.MCP_PUBLIC_URL = 'ftp://api.example';
    process.env.MYFIN_WEB_URL = 'https://web.example';
    const { app, express } = fakeApp();

    expect(() => registerMcp(express)).toThrow(/MCP_PUBLIC_URL must use http or https/);
    expect(app.all).not.toHaveBeenCalled();
  });

  test('mounts the MCP and OAuth routes when configured', () => {
    process.env.MCP_PUBLIC_URL = 'https://api.example';
    process.env.MYFIN_WEB_URL = 'https://web.example';
    const { app, express } = fakeApp();

    registerMcp(express);

    expect(isMcpEnabled()).toBe(true);
    expect(app.use).toHaveBeenCalledTimes(1);
    expect(app.all).toHaveBeenCalledWith(
      '/mcp',
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      expect.any(Function)
    );
  });

  test('reports the server status the web app shows', () => {
    process.env.MCP_ENABLED = 'false';
    process.env.MCP_PUBLIC_URL = 'https://api.example';
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(getMcpServerStatus()).toBe('disabled');

    resetMcpConfigCache();
    Reflect.deleteProperty(process.env, 'MCP_ENABLED');
    Reflect.deleteProperty(process.env, 'MYFIN_WEB_URL');
    expect(getMcpServerStatus()).toBe('not_configured');

    resetMcpConfigCache();
    process.env.MYFIN_WEB_URL = 'https://web.example';
    expect(getMcpServerStatus()).toBe('enabled');
  });
});
