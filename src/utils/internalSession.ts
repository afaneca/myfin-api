import type { Request } from 'express';

/**
 * In-process calls to the REST controllers (used by the MCP server) carry the already
 * authenticated user on the request object under this symbol. A symbol key can't be set from an
 * HTTP request, so a normal request can never claim an internal session.
 */
const INTERNAL_SESSION = Symbol('myfin.internalSession');

export type InternalSession = {
  userId: bigint;
  username: string;
};

export const attachInternalSession = <T extends object>(req: T, session: InternalSession): T => {
  Object.defineProperty(req, INTERNAL_SESSION, { value: session, enumerable: false });
  return req;
};

export const getInternalSession = (req: Request | object): InternalSession | undefined =>
  (req as Record<symbol, InternalSession | undefined>)[INTERNAL_SESSION];
