# MyFin API

Guidance for anyone working on this repository, including AI coding agents. Setup, branching and releases are in [`docs/development.md`](docs/development.md).

More docs:

- [`docs/architecture.md`](docs/architecture.md): main parts, app-wide rules and decisions.
- [`docs/features/account-balances.md`](docs/features/account-balances.md): how account balances and their monthly history stay right.
- [`docs/features/investments.md`](docs/features/investments.md): assets, valuations, snapshots and returns.

## Project

MyFin API is the backend of MyFin, a personal finance app. It is a Node.js 22 Express server in TypeScript, using Prisma 7 with MySQL/MariaDB, Vitest for tests and Biome for linting and formatting. The web app ([afaneca/myfin](https://github.com/afaneca/myfin)) and the Android app ([afaneca/myfin-android](https://github.com/afaneca/myfin-android)) are its clients, so an API change can break them.

## Map

- `src/routes/routeDefinitions.ts`: every route, its controller and handler.
- `src/controllers`: validate HTTP input with joi and call services. No business logic here.
- `src/services`: domain logic and database access through Prisma.
- `src/mcp`: the MCP server that exposes MyFin to AI assistants.
- `src/docs/openApi.ts`: builds the OpenAPI document (`/docs.json`) from the routes and the controllers' joi schemas. Check it after a route change and add a description there when the generated one isn't enough, because the Android app checks its code against it.
- `src/locales`: user-facing strings. Every file in the folder gets the same keys.
- `prisma/schema.prisma` and `prisma/migrations`: the schema. Change it only through a new migration.
- `__tests__/unit` and `__tests__/integration`: tests.

## Rules

- Amounts are stored as integer cents in `BigInt` columns. Convert only at the edges with `src/utils/convertUtils.ts`, because floats lose cents.
- Every query that reads or changes user data filters by the session's user. A missing filter shows one user's data to another.
- Raw SQL can return `BigInt` or `number` for the same column depending on the database (MySQL 8.0, 8.4 or MariaDB). Convert with `Number()` where the query returns, before comparing.
- Keep changes to what the task needs. Mention useful extra changes instead of making them, and don't bump dependencies or reformat unrelated files.
- Treat uncommitted changes you didn't make as someone else's work and leave them alone.

## Databases

The database in `.env` may hold someone's real finances. Don't run migrations, resets, seeds or test data against it, and don't create users through an API that uses it. Use one of these instead:

- `npm run test:integration` starts its own database in Docker and removes it afterwards.
- `npm run dev:sandbox` starts the API on port 3011 with a throwaway database and a demo account (user `demo`, password `demo1234`). The database is removed when you stop it.

## Check your work

Run what fits the change, from cheapest to most thorough:

1. `npm run test:unit:run` for logic changes. Add or update a test next to the code you changed.
2. `npm run build` for type errors, and `npm run check` for lint and formatting.
3. `npm run test:integration [pattern]` when routes, Prisma queries or SQL change. It needs Docker. CI runs the unit and integration tests on every pull request.
4. `npm run dev:sandbox` to try a flow end to end, also with the web or Android app.

## Keeping the docs current

- Before changing an area, read this file and the doc for that area in `docs/`.
- In the same commit, update the doc or this file when your change makes it wrong (a command, path, workflow or rule) or adds a rule or decision that can't be seen in the code. Why: contributors and agents follow these files, so a stale line causes the next mistake.
- Skip doc updates for routine changes that follow existing patterns, such as a bug fix, a new field or a copy tweak, so the docs stay short.

## Commits and pull requests

- Branch from `origin/main` without tracking it: `git fetch && git switch --no-track -c <issue id>-short-slug origin/main`, or `fix/…`, `feature/…`, `chore/…` without an issue.
- Commit messages: `[#123] <type>: what changed`, where the issue prefix is optional and the type is `feature`, `fix`, `chore` or `doc`. For example `[#312] fix: keep FIFO lots in purchase order`.
- Commit messages describe the change only, with no tool signatures or trailers.
- Don't bump the version in a feature branch. Releases have their own pull request, see `docs/development.md`.
