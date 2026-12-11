import type { Express } from 'express';
import Logger from '../utils/Logger.js';
import { getMcpConfig } from './config.js';
import { createOAuthRouter } from './oauth/router.js';
import { createMcpRoute } from './server.js';

/**
 * Mounts the MCP server (/mcp), its OAuth endpoints (/oauth/*) and discovery documents
 * (/.well-known/*). Nothing is mounted when MCP_ENABLED=false, or when MCP_PUBLIC_URL or
 * MYFIN_WEB_URL is unset (with a warning). Throws at startup only when a URL is set but invalid.
 */
export const registerMcp = (app: Express) => {
  const config = getMcpConfig();
  if (config.missing.length > 0) {
    Logger.addLog(
      `WARNING: MCP server disabled because ${config.missing.join(' and ')} ${
        config.missing.length > 1 ? 'are' : 'is'
      } not set. Set ${config.missing.length > 1 ? 'them' : 'it'} to enable MCP, or set MCP_ENABLED=false to silence this warning.`,
      true
    );
    return;
  }
  if (!config.enabled) {
    Logger.addLog('MCP server disabled (MCP_ENABLED=false)');
    return;
  }
  app.use(createOAuthRouter());
  app.all('/mcp', ...createMcpRoute());
  Logger.addLog(`MCP server enabled at ${config.resource}`);
};
