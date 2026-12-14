#!/usr/bin/env bash
# Exercise the documented operator command against a pinned pre-upgrade
# Weft checkout. All notebooks, credentials and Compose resources are disposable.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
previous=${WEFT_UPGRADE_FROM:-78434b79568ec0dc96c5d9823e5dfd5e5524e785}
[[ "$previous" =~ ^[0-9a-f]{40}$ ]] || { echo "WEFT_UPGRADE_FROM must be a full commit SHA." >&2; exit 1; }
export WEFT_UPGRADE_COMMIT="$(git -C "$root" rev-parse HEAD)"
export WEFT_UPGRADE_TAG=selfhost-v0.0.1000000
if [[ "$WEFT_UPGRADE_COMMIT" = "$previous" ]]; then
    echo "Commit the candidate before running the self-host upgrade smoke." >&2
    exit 1
fi
git -C "$root" cat-file -e "$previous^{commit}" ||
    { echo "Fetch git history (the self-host upgrade smoke needs $previous)." >&2; exit 1; }

scratch=$(mktemp -d "$root/.weft-selfhost-upgrade.XXXXXX")
export WEFT_UPGRADE_CHECKOUT="$scratch/deployment"
export COMPOSE_PROJECT_NAME="weft-selfhost-upgrade-$$"
export WEFT_COMPOSE_OVERRIDES="$scratch/compose.yml"
export CLERK_SECRET_KEY= WEFT_PASSWORD=ci-only-shared-password
export PUBLIC_CLOUD_URL= PUBLIC_CLERK_PUBLISHABLE_KEY= PUBLIC_DOCS_URL= PUBLIC_TLDRAW_LICENSE_KEY=

compose=(docker compose -f docker-compose.yml -f docker-compose.selfhost.yml -f "$WEFT_COMPOSE_OVERRIDES")
cleanup() {
    local status=$?
    if [[ -f "$WEFT_UPGRADE_CHECKOUT/docker-compose.yml" && -f "$WEFT_COMPOSE_OVERRIDES" ]]; then
        if (( status != 0 )); then
            (cd "$WEFT_UPGRADE_CHECKOUT"; "${compose[@]}" logs cloud) >&2 || true
        fi
        # Only the unique test project and its own ephemeral volume.
        (cd "$WEFT_UPGRADE_CHECKOUT"; "${compose[@]}" down -v --remove-orphans --rmi local) >/dev/null 2>&1 || true
    fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT

port=$(node -e 'require("node:net").createServer().listen(0, "127.0.0.1", function() { console.log(this.address().port); this.close() })')
origin="http://127.0.0.1:$port"
export WEFT_HEALTH_URL="$origin/api/health"

cat > "$WEFT_COMPOSE_OVERRIDES" <<'COMPOSE'
services:
  cloud:
    environment:
      WEFT_ENCRYPTED_SYNC: only
    ports: !override ["127.0.0.1:${WEFT_CI_UPGRADE_PORT:?}:8080"]
    extra_hosts:
      weft.page: "127.0.0.1"
      api.weft.page: "127.0.0.1"
COMPOSE
export WEFT_CI_UPGRADE_PORT="$port"

git clone --shared --no-checkout "$root" "$WEFT_UPGRADE_CHECKOUT"
cd "$WEFT_UPGRADE_CHECKOUT"
git switch --detach "$previous"
git tag "$WEFT_UPGRADE_TAG" "$WEFT_UPGRADE_COMMIT"
bun install --frozen-lockfile
bun run --cwd apps/web build
"${compose[@]}" up --build --no-deps -d cloud
curl --retry 20 --retry-delay 1 --retry-all-errors --fail --silent --show-error "$WEFT_HEALTH_URL" >/dev/null
# An immutable pin mismatch must stop before the old instance is touched.
if bash "$root/scripts/selfhost-upgrade.sh" "$WEFT_UPGRADE_TAG" "$previous"; then
    echo "The upgrade accepted a tag with a mismatched commit pin." >&2
    exit 1
fi
test "$(git rev-parse HEAD)" = "$previous"
curl --fail --silent --show-error "$WEFT_HEALTH_URL" >/dev/null
node "$root/scripts/selfhost-smoke.mjs" "$origin"

test "$(git rev-parse HEAD)" = "$WEFT_UPGRADE_COMMIT"
updated=$("${compose[@]}" ps -q cloud)
test "$(docker inspect --format '{{index .Config.Labels "page.weft.selfhost.revision"}}' "$updated")" = "$WEFT_UPGRADE_COMMIT"
docker exec "$updated" cat /web/index.html | cmp - apps/web/build/index.html
started=$(docker inspect --format '{{.State.StartedAt}}' "$updated")
# A scheduler that made its decision before this upgrade must not restart it.
if WEFT_UPGRADE_EXPECT_FROM="$previous" bash "$root/scripts/selfhost-upgrade.sh" "$WEFT_UPGRADE_TAG" "$WEFT_UPGRADE_COMMIT"; then
    echo "The upgrade accepted a stale automatic-update decision." >&2
    exit 1
fi
test "$("${compose[@]}" ps -q cloud)" = "$updated"
test "$(docker inspect --format '{{.State.StartedAt}}' "$updated")" = "$started"
curl --fail --silent --show-error "$WEFT_HEALTH_URL" >/dev/null
shopt -s nullglob
backups=(.weft-upgrade/backups/*)
test "${#backups[@]}" = 1
captures=("${backups[0]}"/20*/)
test "${#captures[@]}" = 1
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --no-ledger \
    --archive "${captures[0]}" --destination "$scratch/restored"
bun -e '
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv.at(-1), { readonly: true });
    if (!db.query("SELECT 1 FROM encrypted_revisions LIMIT 1").get()) process.exit(1);
    for (const table of ["device_tokens","api_keys","library_access"])
        if (db.query("SELECT 1 FROM " + table + " LIMIT 1").get()) process.exit(1);
' "$scratch/restored/weft.db"
test -s "${backups[0]}/web-build/index.html"
