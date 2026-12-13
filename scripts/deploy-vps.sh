#!/bin/bash
# Deploy the relay to your configured userspace VPS.
# Requires an SSH alias or user@host, plus flock and the weft-cloud service on the VPS.
#   usage: WEFT_VPS=dex@host scripts/deploy-vps.sh
set -euo pipefail
: "${WEFT_VPS:?set WEFT_VPS=user@host}"
cd "$(dirname "$0")/.."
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
' <<'REMOTE'
#!/bin/bash
set -euo pipefail
cd "$HOME/weft"
exec 9>.relay-deploy.lock
flock -n 9 || { echo 'Another relay deployment holds the host lock.' >&2; exit 1; }
health() {
    local status
    status=$(curl --fail --silent --noproxy '*' --max-time 3 http://127.0.0.1:8080/api/health) || return 1
    "$HOME/.bun/bin/bun" --no-env-file -e '
        const response = JSON.parse(process.argv.at(-1));
        if (response.daemon !== "weft-cloud" || response.encryptedOnly !== true ||
            !["password", "clerk"].includes(response.authMode)) process.exit(1);
    ' "$status"
}
health || { echo 'Expected a healthy encrypted relay. Migrate older libraries before switching source.' >&2; exit 1; }
rsync "$@"
# Keep post-transfer output off rsync's protocol stream.
{
    cd src
    "$HOME/.bun/bin/bun" install --frozen-lockfile --filter @weft/cloud
    bash scripts/setup-pdf-parser.sh
    export XDG_RUNTIME_DIR="/run/user/$(id -u)"
    systemctl --user restart weft-cloud
    sleep 2
    health
} >&2
REMOTE
)
[[ "$stage" =~ ^\.manual-deploy\.[a-zA-Z0-9]{8}$ ]]
cleanup() {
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
    . "$WEFT_VPS:~/weft/src/"
echo "Deployed relay to $WEFT_VPS. Use your configured relay domain."
