import type { Express } from 'express';
import Logger from '../utils/Logger.js';
import { getMcpConfig } from './config.js';
import { createOAuthRouter } from './oauth/router.js';
import { createMcpRoute } from './server.js';

/**
 * Mounts the MCP server (/mcp), its OAuth endpoints (/oauth/*) and discovery documents
 * (/.well-known/*). Nothing is mounted when MCP_ENABLED=false. Throws at startup when MCP is
 * enabled but MCP_PUBLIC_URL or MYFIN_WEB_URL is missing.
 */
export const registerMcp = (app: Express) => {
  const config = getMcpConfig();
  if (!config.enabled) {
    Logger.addLog('MCP server disabled (MCP_ENABLED=false)');
    return;
  }
  app.use(createOAuthRouter());
  app.all('/mcp', ...createMcpRoute());
  Logger.addLog(`MCP server enabled at ${config.resource}`);
};
