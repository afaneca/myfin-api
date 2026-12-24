# Development guide

## Setup

The API is developed on Linux or WSL with Node.js 22 (nvm works) and Docker.

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in.
3. `npm run start:dev` starts a MySQL container from `docker-compose.yml`, applies migrations and runs the API with reload on port 3001 (or `PORT`).

On Windows, run the commands inside WSL. PowerShell usually doesn't have this project's Node tools.

## Commands

| Command | What it does |
| --- | --- |
| `npm run start:dev` | Development server with the database from `.env` |
| `npm run dev:sandbox` | API on port 3011 with a throwaway database and a demo account |
| `npm run build` | Prisma client and TypeScript build |
| `npm run check` / `npm run check:fix` | Biome lint and format check / fix |
| `npm run test:unit:run` | Unit tests |
| `npm run test:integration [pattern]` | Integration tests against a database in Docker |
| `npm run db:create-migration -- <name>` | Create a migration from `prisma/schema.prisma` on a throwaway database |
| `npm run db:migrate` | Create and apply a migration on the database in `.env` |
| `npm run db:deploy` | Apply pending migrations to the database in `.env` |

`db:migrate`, `db:deploy`, `db:reset` and `db:seed` change the database in `.env`. Run them only on a database you can lose.

### Creating a migration

Change `prisma/schema.prisma`, then run `npm run db:create-migration -- <name>` (for example `add_goal_notes`). It needs Docker. It starts a throwaway database, applies the existing migrations, writes the SQL for your schema change to `prisma/migrations/<timestamp>_<name>/migration.sql`, checks that it applies and leaves nothing out, regenerates the Prisma client and removes the database. Review the SQL before committing it. Your own database gets the migration later, with `npm run db:deploy` or the next `npm run start:dev`.

### Sandbox

`npm run dev:sandbox` needs Docker. It starts a MySQL container on a free port, applies the migrations, starts the API on port 3011 and creates the user `demo` (password `demo1234`) filled with demo data. It ignores the database and mail settings in `.env`. Stop it with Ctrl+C, which also deletes the database.

- Web: `npm run dev:sandbox` in myfin-web serves the app on port 5180, pointed at the sandbox.
- Android emulator: use `http://10.0.2.2:3011` as the server address.
- Another port: `SANDBOX_PORT=3012 npm run dev:sandbox`.

## Branches and pull requests

The repository uses GitHub flow. `main` is the only long-lived branch, and every merge to it deploys to the production server.

- Branch from `origin/main` without upstream tracking: `git fetch && git switch --no-track -c 123-short-slug origin/main`. Name branches `<issue id>-slug` when there is an issue, otherwise `fix/…`, `feature/…` or `chore/…`.
- Commit messages: `[#123] <type>: what changed`, with an optional issue prefix and the type `feature`, `fix`, `chore` or `doc`.
- Open pull requests against `main`. Unit and integration tests must pass before merging.

## Releases

1. In a dedicated pull request, bump the version with `npm version X.Y.Z --no-git-tag-version` and update `ARG VERSION` in the `Dockerfile`. Don't bump the version in feature pull requests.
2. Merge it, then publish the Release Drafter draft. Publishing creates the `X.Y.Z` tag, which builds the Docker images.
