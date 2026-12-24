#!/usr/bin/env sh
# Creates a migration from the changes in prisma/schema.prisma, using a throwaway database, so
# the database in .env is never touched. Usage: npm run db:create-migration -- <name>
set -eu

if [ $# -ne 1 ]; then
  echo "Usage: npm run db:create-migration -- <name>   (for example add_goal_notes)" >&2
  exit 1
fi
NAME="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_\n' '_')"

COMPOSE_PROJECT_NAME="${MIGRATION_COMPOSE_PROJECT:-myfin-api-migration}"
DB_PORT="$(
  node -e "const net=require('node:net');const server=net.createServer();server.listen(0,'127.0.0.1',()=>{console.log(server.address().port);server.close();});"
)"
# Set the database variables explicitly; dotenv never overrides variables that are already set.
DB_USER=prisma
DB_PW=prisma
DB_TABLE=myfin_tests
DB_NAME=myfin_tests
DB_HOST=localhost
DATABASE_URL="mysql://${DB_USER}:${DB_PW}@localhost:${DB_PORT}/${DB_TABLE}"
export DB_PORT DB_USER DB_PW DB_TABLE DB_NAME DB_HOST DATABASE_URL COMPOSE_PROJECT_NAME

compose() {
  docker compose -p "$COMPOSE_PROJECT_NAME" -f docker-compose.tests.yml "$@"
}
cleanup() {
  compose down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "Starting a throwaway database on port $DB_PORT..."
compose up -d db >/dev/null 2>&1
until compose exec -T db mysqladmin ping -h 127.0.0.1 -u "$DB_USER" -p"$DB_PW" --silent >/dev/null 2>&1; do
  sleep 1
done

echo "Applying the existing migrations..."
npx prisma migrate deploy >/dev/null

SQL="$(npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script 2>/dev/null)"
if ! printf '%s' "$SQL" | grep -qvE '^\s*(--.*)?$'; then
  echo "prisma/schema.prisma already matches the migrations. Nothing to create."
  exit 0
fi

DIR="prisma/migrations/$(date -u +%Y%m%d%H%M%S)_${NAME}"
mkdir -p "$DIR"
printf '%s\n' "$SQL" > "$DIR/migration.sql"

echo "Checking that the new migration applies..."
npx prisma migrate deploy >/dev/null
LEFT="$(npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script 2>/dev/null)"
if printf '%s' "$LEFT" | grep -qvE '^\s*(--.*)?$'; then
  echo "The migration applied, but the database still differs from the schema:" >&2
  printf '%s\n' "$LEFT" >&2
  exit 1
fi

npx prisma generate >/dev/null
echo "Created $DIR/migration.sql. Review the SQL before committing it."
