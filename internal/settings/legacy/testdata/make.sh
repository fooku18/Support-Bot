#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1
here=$(pwd -W 2>/dev/null || pwd)
image=${1:-support-agent/admin:go-baseline}
name=lumi-old-store-$$
trap 'docker rm -f "$name" >/dev/null 2>&1; docker network rm "$name" >/dev/null 2>&1' EXIT

docker run --rm -v "$here/make.mjs:/make.mjs:ro" --entrypoint sh "$image" -c \
  'node /make.mjs /tmp/admin.sqlite >&2 && gzip -9c /tmp/admin.sqlite' >store.sqlite.gz

docker network create "$name" >/dev/null
docker run -d --name "$name" --network "$name" --network-alias db -e POSTGRES_PASSWORD=synthetic postgres:17-bookworm >/dev/null
until docker exec "$name" psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null 2>&1; do sleep 0.3; done
docker run --rm --network "$name" -v "$here/make.mjs:/make.mjs:ro" --entrypoint sh \
  -e ADMIN_DATABASE_URL=postgres://postgres:synthetic@db/postgres "$image" -c \
  'node /app/apps/admin/dist/cli.js provision-postgres && node /make.mjs "$ADMIN_DATABASE_URL"' >&2
docker exec "$name" pg_dump -U postgres --no-owner --no-privileges --inserts postgres |
  grep -vE '^(--.*|\\(un)?restrict .*)?$' >store.sql
ls -l store.sqlite.gz store.sql
