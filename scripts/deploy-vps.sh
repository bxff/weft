#!/bin/bash
# Deploy the relay to your configured userspace VPS.
# Requires an SSH alias or user@host, plus flock and the weft-cloud service on the VPS.
#   usage: WEFT_VPS=dex@host scripts/deploy-vps.sh
set -euo pipefail
: "${WEFT_VPS:?set WEFT_VPS=user@host}"
cd "$(dirname "$0")/.."
# Keep local edits to tracked files. Never stage untracked profiles,
# databases or upgrade snapshots in the deployment.
source_dir=$(mktemp -d)
trap 'rm -rf -- "$source_dir"' EXIT
git ls-files -z | COPYFILE_DISABLE=1 tar -cf - --no-recursion --null -T - | tar -xf - -C "$source_dir"
receiver=$(cat scripts/deploy-preflight.sh - <<'REMOTE'
rsync "$@"
# Keep post-transfer output off rsync's protocol stream.
{
    cd "$live"
    "$HOME/.bun/bin/bun" install --frozen-lockfile --filter @weft/cloud
    "${service[@]}" restart weft-cloud
    sleep 2
    health
} >&2
REMOTE
)
stage=$(ssh "$WEFT_VPS" '
    set -eu
    umask 077
    cd "$HOME/weft"
    stage=$(mktemp -d .manual-deploy.XXXXXXXX)
    if ! cat > "$stage/receive" || ! chmod 700 "$stage/receive"; then
        rm -rf -- "$stage"
        exit 1
    fi
    printf "%s\n" "$stage"
' <<<"$receiver")
[[ "$stage" =~ ^\.manual-deploy\.[a-zA-Z0-9]{8}$ ]]
cleanup() {
    rm -rf -- "$source_dir"
    if ! ssh "$WEFT_VPS" "rm -rf -- \"\$HOME/weft/$stage\""; then
        printf 'Could not remove the staged receiver from ~/weft/%s.\n' "$stage" >&2
    fi
}
trap cleanup EXIT

rsync -az --delete --rsync-path="weft/$stage/receive" \
    --exclude .git --exclude apps/cloud/.pdf-venv --exclude node_modules --exclude 'device/target' --exclude target \
    --exclude '*.private.*' --exclude 'docs/render-overlays.private' \
    --exclude crosshatch.db --exclude '.env' \
    --exclude test-results --exclude 'apps/web/build' --exclude '.svelte-kit' \
    "$source_dir/" "$WEFT_VPS:~/weft/src/"
echo "Deployed relay to $WEFT_VPS. Use your configured relay domain."
