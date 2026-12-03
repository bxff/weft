#!/bin/bash
# Deploy the relay and tablet binaries to your configured userspace VPS.
# Requires an SSH alias or user@host, plus flock and the weft-cloud service on the VPS.
#   usage: WEFT_VPS=dex@host scripts/deploy-vps.sh
set -euo pipefail
: "${WEFT_VPS:?set WEFT_VPS=user@host}"
cd "$(dirname "$0")/.."
(cd device && cargo zigbuild --release --target aarch64-unknown-linux-musl)
(cd device && cargo zigbuild --release --target armv7-unknown-linux-musleabihf)

# Stage the receiver and binaries on the release filesystem. A single command
# path works with both Openrsync on macOS and GNU rsync.
stage=$(ssh "$WEFT_VPS" '
    set -eu
    umask 077
    cd "$HOME/weft/releases"
    stage=$(mktemp -d .manual-deploy.XXXXXXXX)
    if ! cat > "$stage/receive" || ! chmod 700 "$stage/receive"; then
        rm -rf -- "$stage"
        exit 1
    fi
    printf "%s\n" "$stage"
' <<'REMOTE'
#!/bin/bash
set -euo pipefail
stage=$(cd -- "$(dirname -- "$0")" && pwd)
cd "$HOME/weft"
exec 9>.relay-deploy.lock
flock -n 9 || { echo 'Another relay deployment holds the host lock.' >&2; exit 1; }
[[ -s "$stage/rmsyncd" && -s "$stage/rmsyncd-armv7" ]]
rsync "$@"
# Keep post-transfer output off rsync's protocol stream.
{
    mv -f -- "$stage/rmsyncd" releases/rmsyncd
    mv -f -- "$stage/rmsyncd-armv7" releases/rmsyncd-armv7
    cd src
    "$HOME/.bun/bin/bun" install --frozen-lockfile --filter @weft/cloud
    bash scripts/setup-pdf-parser.sh
    export XDG_RUNTIME_DIR="/run/user/$(id -u)"
    systemctl --user restart weft-cloud
    sleep 2
    curl -sf http://127.0.0.1:8080/api/health >/dev/null
} >&2
REMOTE
)
[[ "$stage" =~ ^\.manual-deploy\.[a-zA-Z0-9]{8}$ ]]
cleanup() {
    if ! ssh "$WEFT_VPS" "rm -rf -- \"\$HOME/weft/releases/$stage\""; then
        printf 'Could not remove staged binaries from ~/weft/releases/%s.\n' "$stage" >&2
    fi
}
trap cleanup EXIT
scp -q device/target/aarch64-unknown-linux-musl/release/rmsyncd "$WEFT_VPS:weft/releases/$stage/rmsyncd"
scp -q device/target/armv7-unknown-linux-musleabihf/release/rmsyncd "$WEFT_VPS:weft/releases/$stage/rmsyncd-armv7"

rsync -az --delete --rsync-path="weft/releases/$stage/receive" \
    --exclude .git --exclude apps/cloud/.pdf-venv --exclude node_modules --exclude 'device/target' --exclude target \
    --exclude '*.private.*' --exclude 'docs/render-overlays.private' \
    --exclude crosshatch.db --exclude '.env' \
    --exclude test-results --exclude 'apps/web/build' --exclude '.svelte-kit' \
    . "$WEFT_VPS:~/weft/src/"
echo "Deployed relay to $WEFT_VPS. Use your configured relay domain."
