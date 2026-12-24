#!/usr/bin/env sh
# Starts the API against a throwaway database filled with demo data, so you can try
# changes end to end without touching the database in .env. Stop it with Ctrl+C;
# the database is removed when the script exits.
set -eu

SANDBOX_PORT="${SANDBOX_PORT:-3011}"
COMPOSE_PROJECT_NAME="${SANDBOX_COMPOSE_PROJECT:-myfin-api-sandbox}"
SANDBOX_USER="${SANDBOX_USER:-demo}"
SANDBOX_PASSWORD="${SANDBOX_PASSWORD:-demo1234}"

DB_PORT="$(
  node -e "const net=require('node:net');const server=net.createServer();server.listen(0,'127.0.0.1',()=>{console.log(server.address().port);server.close();});"
)"

# Set every value the API reads from .env, so nothing falls back to the real database
# or to real mail settings (dotenv never overrides variables that are already set).
DB_USER=prisma
DB_PW=prisma
DB_TABLE=myfin_tests
DB_NAME=myfin_tests
DB_HOST=localhost
DATABASE_URL="mysql://${DB_USER}:${DB_PW}@localhost:${DB_PORT}/${DB_TABLE}"
PORT="$SANDBOX_PORT"
ENABLE_USER_SIGNUP=true
BYPASS_SESSION_CHECK=false
MCP_ENABLED=false
SMTP_HOST=
SMTP_USER=
SMTP_PASSWORD=
export DB_PORT DB_USER DB_PW DB_TABLE DB_NAME DB_HOST DATABASE_URL PORT ENABLE_USER_SIGNUP \
  BYPASS_SESSION_CHECK MCP_ENABLED SMTP_HOST SMTP_USER SMTP_PASSWORD COMPOSE_PROJECT_NAME

compose() {
  docker compose -p "$COMPOSE_PROJECT_NAME" -f docker-compose.tests.yml "$@"
}

API_PID=""
cleanup() {
  if [ -n "$API_PID" ]; then
    kill "$API_PID" 2>/dev/null || true
    wait "$API_PID" 2>/dev/null || true
  fi
  compose down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

if ! node -e "const s=require('node:net').createServer();s.once('error',()=>process.exit(1));s.listen($SANDBOX_PORT,()=>s.close())"; then
  echo "Port $SANDBOX_PORT is already in use. Set SANDBOX_PORT to a free port." >&2
  exit 1
fi

echo "Starting a throwaway database on port $DB_PORT..."
compose up -d db >/dev/null 2>&1
until compose exec -T db mysqladmin ping -h 127.0.0.1 -u "$DB_USER" -p"$DB_PW" --silent >/dev/null 2>&1; do
  sleep 1
done

npx prisma generate >/dev/null 2>&1
npx prisma migrate deploy >/dev/null 2>&1

echo "Starting the API on port $SANDBOX_PORT..."
# One node process with tsx as a loader, so stopping API_PID stops the whole API.
node --import tsx src/server.ts &
API_PID=$!

API_URL="http://localhost:$SANDBOX_PORT"
until curl -s -o /dev/null --max-time 2 "$API_URL/"; do
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "The API stopped before it was ready." >&2
    exit 1
  fi
  sleep 1
done

curl -sf -X POST "$API_URL/users/" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$SANDBOX_USER\",\"password\":\"$SANDBOX_PASSWORD\",\"email\":\"demo@example.com\"}" >/dev/null
SESSION="$(curl -sf -X POST "$API_URL/auth/" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$SANDBOX_USER\",\"password\":\"$SANDBOX_PASSWORD\"}")"
SESSION_KEY="$(printf '%s' "$SESSION" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).sessionkey))")"
curl -sf -X POST "$API_URL/users/demo/" -H "authusername: $SANDBOX_USER" -H "sessionkey: $SESSION_KEY" >/dev/null

cat <<EOF

Sandbox ready: $API_URL
Log in as "$SANDBOX_USER" with password "$SANDBOX_PASSWORD" (the account is filled with demo data).
Web: run "npm run dev:sandbox" in myfin-web. Android emulator: use http://10.0.2.2:$SANDBOX_PORT as the server address.
Press Ctrl+C to stop. The database is deleted when you stop.

EOF

wait "$API_PID"
