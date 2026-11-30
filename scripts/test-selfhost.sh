#!/usr/bin/env bash
# Run from the repository root after building apps/web with the public auth/relay settings empty.
set -euo pipefail

project="weft-selfhost-smoke-$$"
scratch=$(mktemp -d "$PWD/.weft-selfhost-smoke.XXXXXX")
override="$scratch/compose.yml"
export WEFT_AARCH64_RELEASE="$scratch/tablet-release"
printf '%s\n' 'disposable Weft tablet release fixture' > "$WEFT_AARCH64_RELEASE"
cat > "$override" <<'COMPOSE'
services:
  cloud:
    extra_hosts:
      weft.page: "127.0.0.1"
      api.weft.page: "127.0.0.1"
COMPOSE
compose=(docker compose -p "$project" -f docker-compose.yml -f docker-compose.selfhost.yml -f docker-compose.release.yml -f "$override")
cleanup() {
    local status=$?
    if (( status != 0 )) && [[ -n "${id:-}" ]]; then
        docker logs "$id" >&2 || true
    fi
    "${compose[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
    rm -f "$override" "$WEFT_AARCH64_RELEASE"
    rmdir "$scratch"
}
trap cleanup EXIT

export CLERK_SECRET_KEY= CLOUD_SENTRY_DSN=
export WEFT_PASSWORD=ci-only-shared-password
"${compose[@]}" build cloud
id=$("${compose[@]}" run -d --no-deps --publish 127.0.0.1::8080 cloud)
address=$(docker port "$id" 8080/tcp)
curl --retry 20 --retry-delay 1 --retry-all-errors --fail --silent --show-error "http://$address/api/health" >/dev/null
node scripts/selfhost-smoke.mjs "http://$address"
