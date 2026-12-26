# Architecture

How the API is put together, and the rules and decisions that apply everywhere. Rules for one feature live in [`docs/features/`](features/).

## Main parts

- **Routes**: `src/routes/routeDefinitions.ts` lists every route with its controller and handler. `src/routes/router.ts` registers them on Express.
- **Controllers** (`src/controllers`): validate the request with joi, check the session and call a service. They hold no business logic.
- **Services** (`src/services`): all domain logic and database access. Most work runs inside `performDatabaseRequest` (`src/config/prisma.ts`), which opens a Prisma transaction or joins the one passed in as `dbClient`. Pass `dbClient` down so one request stays in one transaction.
- **Database**: MySQL or MariaDB through Prisma 7 and `@prisma/adapter-mariadb`. The schema is `prisma/schema.prisma`; every change is a migration in `prisma/migrations`. Some queries use raw SQL (`$queryRaw`).
- **OpenAPI**: `src/docs/openApi.ts` builds the document at runtime from the route list and each controller's joi schemas, and serves it at `/docs.json`. Hand-written descriptions sit in the same file. After a route change, check `/docs.json` and add a description when the generated one isn't enough, because the Android app checks its API code against this document.
- **MCP server** (`src/mcp`): exposes MyFin to AI assistants, with its own OAuth flow (`src/mcp/oauth`). Tools mostly run the REST controllers in-process, see [`features/mcp.md`](features/mcp.md).
- **Localization**: `src/locales/<locale>.json`, picked per request from the client's language by `src/middlewares/i18n.ts`. Every file in the folder gets the same keys.
- **Tests**: `__tests__/unit` (Vitest, no database) and `__tests__/integration` (Vitest against a MySQL container started by `npm run test:integration`).

## App-wide rules

- **Money is integer cents.** Amounts are stored in `BigInt` columns as cents, and converted to and from currency units only at the edges with `src/utils/convertUtils.ts`. Investment units are `Decimal(16, 6)`.
- **Every query is scoped to the session's user.** Services take `userId` from the session and filter by it, and check that every id in the request (account, category, entity, asset) belongs to that user. A foreign id is rejected as not authorized.
- **Dates are Unix timestamps in seconds**, and the server runs in UTC (`process.env.TZ` is set in `src/server.ts`). So the month and year of a timestamp, used for every monthly figure, are taken in UTC.
- **Raw SQL numbers need converting.** `$queryRaw` can return `BigInt` or `number` for the same expression depending on the database (MySQL 8.0, 8.4 or MariaDB), so convert with `Number()` before comparing. `BigInt` values are made JSON-safe by a patch in `src/config/prisma.ts`.
- **Sessions**: web and mobile clients get separate session keys (`sessionkey` and `sessionkey_mobile`), sent with `authusername` in request headers. Each key has its own expiry (`trustlimit`), extended on use. Changing or resetting the password signs out both. MCP requests act through an internal session for the authorized user.
- **Demo accounts** (`users.is_demo`) are filled by `src/utils/demoDataManager.ts` and reset every night by `src/utils/demoAccountScheduler.ts`. They can't change their password.

## Decisions

- Month balances are rebuilt when data changes, not by a scheduled job, so the API needs no job runner. See [account balances](features/account-balances.md).
- One API serves the web app, the Android app and the MCP server. Apps update on their own schedule, so a response change must keep older app versions working, and the API is released before the apps that need it.
- The OpenAPI document is generated from the code rather than written by hand, so it can't drift from the routes.
