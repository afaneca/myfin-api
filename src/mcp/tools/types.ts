import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { InternalApiCaller } from '../internalApi.js';

export type ToolAccess = 'read' | 'write';

export type ToolContext = {
  api: InternalApiCaller;
  /** ISO 4217 code of the user's currency, e.g. EUR. */
  currency: string;
};

export type McpToolDefinition<Schema extends z.ZodObject = z.ZodObject> = {
  name: string;
  /** Read tools are listed to every grant; write tools only to grants with full access. */
  access: ToolAccess;
  title: string;
  description: string;
  inputSchema: Schema;
  annotations?: ToolAnnotations;
  run: (args: z.infer<Schema>, ctx: ToolContext) => Promise<Record<string, unknown>>;
};

/** Keeps the schema's inferred argument type when building the tool list. */
export const defineTool = <Schema extends z.ZodObject>(tool: McpToolDefinition<Schema>) =>
  tool as unknown as McpToolDefinition;
