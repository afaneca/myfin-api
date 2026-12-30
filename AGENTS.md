# MyFin API

Guidance for anyone working on this repository, including AI coding agents. MyFin API is the backend of MyFin, a personal finance app: a Node.js 22 Express server in TypeScript with Prisma 7 on MySQL/MariaDB. The web app ([afaneca/myfin](https://github.com/afaneca/myfin)) and the Android app ([afaneca/myfin-android](https://github.com/afaneca/myfin-android)) are its clients, and it also runs an MCP server for AI assistants.

## Docs: read the one that fits the task

- [`docs/architecture.md`](docs/architecture.md): before changing code you haven't worked on yet. It maps the folders and has the app-wide rules (raw SQL numbers, dates, sessions, OpenAPI, locales).
- [`docs/features/account-balances.md`](docs/features/account-balances.md): before touching transactions, accounts, imports or anything that changes a balance.
- [`docs/features/account-asset-value.md`](docs/features/account-asset-value.md): before touching investment accounts that follow their assets' value, the Market changes category, or any query that sums income or expenses.
- [`docs/features/investments.md`](docs/features/investments.md): before touching investment assets, their transactions, values, market prices, returns or reports.
- [`docs/features/year-allocation.md`](docs/features/year-allocation.md): before touching the year-by-year allocation (where the year's income went: spending, savings, investments, remaining cash) or its comparison and transaction lists.
- [`docs/features/year-planner.md`](docs/features/year-planner.md): before touching the Year planner (margins, surplus routes, moves) or the monthly budget figures it reads.
- [`docs/features/mcp.md`](docs/features/mcp.md): before touching the MCP server, its tools or its OAuth flow, or a REST route that MCP tools call.
- [`docs/development.md`](docs/development.md): to set up, run the server or the sandbox, or for branch, pull request and release details.

## Rules that always apply

- Amounts are integer cents in `BigInt` columns. Convert only at the edges with `src/utils/convertUtils.ts`, because floats lose cents.
- Every query that reads or changes user data filters by the session's user, and every id in a request is checked against that user. A missing check shows one user's data to another.
- The schema changes only through a new migration in `prisma/migrations`, created with `npm run db:create-migration -- <name>`, never `npm run db:migrate`.
- Keep responses working for older web and Android versions, because they update on their own schedule.
- Do only what the task needs. Mention useful extra changes instead of making them, and don't bump dependencies or reformat unrelated files.
- Leave uncommitted changes you didn't make alone.

## Databases

The database in `.env` may hold someone's real finances. Don't run migrations, resets, seeds or test data against it, and don't create users through an API that uses it. Use one of these instead:

- `npm run test:integration` starts its own database in Docker and removes it afterwards.
- `npm run dev:sandbox` starts the API on port 3011 with a throwaway database and a demo account (`demo` / `demo1234`), removed when you stop it.

## Check your work

Run what fits the change, from cheapest to most thorough:

1. `npm run test:unit:run` for logic changes. Add or update a test next to the code you changed (`__tests__/unit`, `__tests__/integration`).
2. `npm run build` for type errors, and `npm run check` for lint and formatting.
3. `npm run test:integration [pattern]` when routes, Prisma queries or SQL change. It needs Docker.
4. `npm run dev:sandbox` to try a flow end to end, also with the web or Android app.

## Keeping the docs current

- Before changing an area, read the doc listed above for it.
- In the same commit, update the doc or this file when your change makes it wrong (a command, path, workflow or rule) or adds a rule or decision that can't be seen in the code. Why: contributors and agents follow these files, so a stale line causes the next mistake.
- Skip doc updates for routine changes that follow existing patterns, such as a bug fix, a new field or a copy tweak, so the docs stay short.

## Commits

- Branch from `origin/main` without tracking it: `git switch --no-track -c <issue id>-slug origin/main`.
- Commit messages: `[#123] <type>: what changed`, with an optional issue prefix and the type `feature`, `fix`, `chore` or `doc`. For example `[#312] fix: keep FIFO lots in purchase order`. Describe the change only, with no tool signatures or trailers.
- Don't bump the version in a feature branch.
