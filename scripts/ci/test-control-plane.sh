#!/usr/bin/env bash
# Run the server and shared-client suites with a fresh, isolated PostgreSQL 17.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
if [[ -n ${LUMEN_AUDIT_TEST_DATABASE_URL:-} ]]; then
  exec pnpm test
fi
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(node -p "require('node:crypto').randomBytes(32).toString('hex')")
container=$(docker run --rm -d --env POSTGRES_DB=benchmark_only --env POSTGRES_PASSWORD \
  --publish 127.0.0.1::5432 postgres:17)
trap 'docker stop --time 5 "$container" >/dev/null' EXIT
for ((attempt=1; attempt<=60; ++attempt)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres -d benchmark_only; then
    port=$(docker port "$container" 5432/tcp)
    [[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Unexpected test database address.' >&2; exit 1; }
    export LUMEN_AUDIT_TEST_DATABASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@${port}/benchmark_only"
    pnpm test
    exit
  fi
  sleep 1
done
echo 'Test database failed to become ready.' >&2
exit 1
