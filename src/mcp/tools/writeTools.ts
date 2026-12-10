import type { McpToolDefinition } from './types.js';

/**
 * Tools that change data. They are only listed to grants with full access, may only call routes in
 * MCP_WRITE_ROUTES, and a call from a read-only grant is answered with 403 insufficient_scope.
 * Annotate each with readOnlyHint: false and destructiveHint as appropriate.
 */
export const writeTools: McpToolDefinition[] = [];
