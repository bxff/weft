#!/usr/bin/env bash
# Run from the repository root after building apps/web with the public auth/relay settings empty.
set -euo pipefail

project="weft-selfhost-smoke-$$"
scratch=$(mktemp -d "$PWD/.weft-selfhost-smoke.XXXXXX")
override="$scratch/compose.yml"
cat > "$override" <<'COMPOSE'
services:
  cloud:
    extra_hosts:
      weft.page: "127.0.0.1"
      api.weft.page: "127.0.0.1"
COMPOSE
compose=(docker compose -p "$project" -f docker-compose.yml -f docker-compose.selfhost.yml -f "$override")
cleanup() {
    local status=$?
    if (( status != 0 )); then
        "${compose[@]}" logs --tail 60 postgres backup >&2 || true
        if [[ -n "${id:-}" ]]; then docker logs "$id" >&2 || true; fi
    fi
    "${compose[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
    rm -f "$override"
    rmdir "$scratch"
}
trap cleanup EXIT

export CLERK_SECRET_KEY=
export WEFT_PASSWORD=ci-only-shared-password
# A previous checkout may still name the release override during activation.
"${compose[@]}" -f docker-compose.release.yml config --quiet
"${compose[@]}" build cloud postgres backup check-storage
"${compose[@]}" up -d --wait postgres backup
"${compose[@]}" run --rm --no-deps check-storage
id=$("${compose[@]}" run -d --no-deps --publish 127.0.0.1::8080 cloud)
address=$(docker port "$id" 8080/tcp)
curl --retry 20 --retry-delay 1 --retry-all-errors --fail --silent --show-error "http://$address/api/health" >/dev/null
node scripts/selfhost-smoke.mjs "http://$address"
# The independent verifier boots the actual archived bytes on a private socket.
for attempt in {1..60}; do
    if "${compose[@]}" logs --no-log-prefix backup | grep -q '"verified":true'; then exit 0; fi
    sleep 2
done
echo "A verified PostgreSQL seed was not published" >&2
exit 1
