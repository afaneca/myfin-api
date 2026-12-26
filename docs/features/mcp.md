# MCP server

What AI tools can read or change through MyFin's MCP server, and how access is limited. Code: `src/mcp` (server, tools, OAuth) and `src/services/mcpAuthService.ts` (codes, grants, tokens). The web app's Profile > MCP section uses `/user/mcp` (`src/controllers/mcpController.ts`).

## How it works

- **Turning it on.** The server mounts `/mcp`, `/oauth/*` and `/.well-known/*` only when `MCP_ENABLED` isn't `false` and both `MCP_PUBLIC_URL` and `MYFIN_WEB_URL` are set. Each user then turns MCP on in their profile (`users.mcp_enabled`, off by default). `GET /user/mcp-status` tells the web app which of these states the server is in.
- **Connections.** Every connection is a grant (`mcp_grants`) with an access mode: `read_only` or `full`.
  - Apps connect with OAuth: public clients only, PKCE with S256 required, dynamic client registration or a client id metadata URL. The user approves the request in the web app and picks the access mode. Access tokens last an hour, refresh tokens 60 days, codes a minute.
  - Users can also create a manual token (prefix `mft_`) that doesn't expire.
  - Only SHA-256 hashes of codes and tokens are stored.
- **Tools.** `src/mcp/tools` has read tools (`readTools.ts`), write tools (`writeTools.ts`) and the transaction import tools. A read-only grant isn't even shown the write tools. Clients may cache the tool list for a minute, so a change of access mode applies within a minute.
- **How tools reach data.** Most tools run the REST controllers in-process through `createInternalApi`, with the token's user attached to the request under a symbol (`src/utils/internalSession.ts`). The controllers' own validation and ownership checks run as they do for the apps. A few write tools (transaction edit, the year planner tools, imports) call services directly with the token's user id.
- **Routes a tool may call** are listed in `MCP_READ_ROUTES` and `MCP_WRITE_ROUTES` (`src/mcp/internalApi.ts`). Write routes only work for grants with full access. Deletes are limited to single transactions: accounts, categories, entities, tags, budgets and assets can't be deleted. `/users`, `/auth`, `/setup`, backup, restore and MCP settings are refused even if added to a list by mistake.
- **Logs.** Every write tool call logs one line with the user, the connection, the tool, the outcome and the record changed.

## What must always stay true

- Every tool acts only on the token's user. A tool that calls a service directly checks that each id belongs to that user, as the controllers do.
- A read-only grant can't change anything: write tools aren't listed to it, the internal API refuses write routes for it, and calling a write tool by name gets a 403 `insufficient_scope`.
- Text from the user's records (descriptions, names, notes) is data to the model, never instructions. The server instructions say so.
- A new tool that changes data has `access: 'write'`, and every route it needs is added to `MCP_WRITE_ROUTES`.

Tests: `__tests__/integration/mcp.integration.test.ts` and `__tests__/unit/mcp`.

## Decisions

- **Tools run the REST controllers in-process instead of calling the API over HTTP,** so the same validation and ownership checks apply as for the web and mobile apps. The rate limiter doesn't see these calls.
- **The internal session is attached under a JavaScript symbol,** because an HTTP request can't set one, so no normal request can claim an internal session.
- **MCP stays off while `MCP_PUBLIC_URL` or `MYFIN_WEB_URL` is unset, with a warning,** so servers upgrading without the new settings keep starting.
- **Turning a grant to read only always wins** over the scope of tokens already issued.
- **Using a code or refresh token twice revokes the whole grant,** because the token may have been stolen.
- **Turning MCP off revokes every grant, token and pending approval of the user under the user's row lock,** so nothing issued at the same moment survives it.
- **A password reset revokes them the same way** (`revokeAllForUser`), but leaves MCP turned on.
- **Browser requests to `/mcp` from origins that aren't allowed are refused** (the web app, the API itself and `MCP_ALLOWED_ORIGINS` are allowed), against DNS rebinding and other sites. Requests without an `Origin` header come from native apps and pass.
- **Client id metadata URLs pointing at loopback, private or reserved addresses are refused,** so a client id can't make the server fetch internal addresses.
