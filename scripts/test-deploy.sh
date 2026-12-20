#!/bin/bash
# Execute the remote script against a scratch host, never a real SSH server.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export WEFT_TEST_LOG="$scratch/commands" WEFT_TEST_HOME="$scratch/remote"
export HOME="$scratch/local" PATH="$scratch/bin:$PATH" TMPDIR="$scratch/tmp"
mkdir -p "$scratch"/{bin,local,tmp,repo/scripts,repo/apps/cloud/src,repo/device}
cp scripts/deploy-preflight.sh scripts/deploy-vps-receive.sh scripts/deploy-vps-ci.sh scripts/deploy-vps.sh "$scratch/repo/scripts/"
cd "$scratch/repo"
git init -q
printf 'tested relay source\n' > apps/cloud/src/server.ts
printf 'lockfile\n' > bun.lock
git add .
git -c user.name=CI -c user.email=ci@example.invalid commit -qm fixture
export GITHUB_SHA=$(git rev-parse HEAD) GITHUB_REPOSITORY=owner/test
export GITHUB_REF=refs/heads/main VPS_HOST=vps.example.invalid VPS_USER=deploy
export VPS_SSH_KEY=fake VPS_KNOWN_HOSTS=fake GH_TOKEN=fake
export WEFT_TEST_HEAD=$GITHUB_SHA
# A dirty tracked file must not replace the tested version; private files and
# local stale release binaries must not be included.
printf 'untested modification\n' > apps/cloud/src/server.ts
printf 'untracked secret\n' > .env
mkdir -p .weft-upgrade/backups/test/data
touch .env.local example.weft-key .weft-upgrade/backups/test/data/weft.db
mkdir -p device/target/test
printf 'local binary\n' > device/target/test/rmsyncd

cat > "$scratch/bin/gh" <<'MOCK'
#!/bin/bash
set -eu
[[ "$*" == 'api repos/owner/test/git/ref/heads/main --jq .object.sha' ]]
echo 'freshness check' >> "$WEFT_TEST_LOG"
printf '%s\n' "$WEFT_TEST_HEAD"
MOCK
cat > "$scratch/bin/ssh" <<'MOCK'
#!/bin/bash
set -eu
if [[ "$1" == weft-mock-manual ]]; then
    shift
    cd "$WEFT_TEST_HOME"
    HOME="$WEFT_TEST_HOME" exec bash -c "$*"
fi
[[ -z "${GH_TOKEN:-}${VPS_SSH_KEY:-}${VPS_KNOWN_HOSTS:-}" ]]
[[ "$1" == -T && "$2" == -F && "$4" == weft-ci-vps ]]
grep -Fq 'StrictHostKeyChecking yes' "$3"
grep -Fq 'IdentitiesOnly yes' "$3"
grep -Fq 'IdentityAgent none' "$3"
grep -Fq 'GlobalKnownHostsFile /dev/null' "$3"
grep -Fq 'UserKnownHostsFile' "$3"
echo ssh >> "$WEFT_TEST_LOG"
HOME="$WEFT_TEST_HOME" exec bash -c "$5"
MOCK
cat > "$scratch/bin/cat" <<'MOCK'
#!/bin/bash
case "${1:-}" in
    /proc/999/environ)
        printf 'WEFT_DATABASE_URL=%s\0WEFT_PG_STORAGE_PATH=%s\0WEFT_BACKUP_DIR=%s\0%s\0' \
            "${WEFT_TEST_URL:-postgres://weft@localhost/relay?host=/run/postgresql}" "$WEFT_TEST_DB" "$HOME/weft/backups" "${WEFT_TEST_EXTRA:-}" ;;
    /proc/999/cmdline)
        printf '%s\0' bun src/server.ts ;;
    *) exec /bin/cat "$@" ;;
esac
MOCK
cat > "$scratch/bin/systemctl" <<'MOCK'
#!/bin/bash
case "$*" in
    '--user is-active --quiet weft-cloud') exit 0 ;;
    '--user show --property=MainPID --value weft-cloud') echo 999 ;;
    '--user restart weft-cloud')
        if [[ "${WEFT_TEST_EXPECT_LOCK:-}" == 1 ]] && (
            exec 9>"$HOME/weft/.relay-deploy.lock"
            flock -n 9
        ); then
            echo 'Relay deployment lock was not held during restart' >&2
            exit 1
        fi
        echo "restart: $(/bin/cat "$HOME/weft/src/apps/cloud/src/server.ts")" >> "$WEFT_TEST_LOG" ;;
    *) exit 1 ;;
esac
MOCK
cat > "$scratch/bin/curl" <<'MOCK'
#!/bin/bash
test "${*: -1}" = http://127.0.0.1:8080/api/health || exit 1
if [[ "${WEFT_TEST_FAIL_MANUAL_HEALTH:-}" == 1 ]] &&
        grep -Fqx 'restart: untested modification' "$WEFT_TEST_LOG"; then exit 1; fi
if [[ "${WEFT_TEST_FAIL_HEALTH:-}" == 1 ]] &&
        grep -Fq 'tested relay' "$HOME/weft/src/apps/cloud/src/server.ts"; then
    exit 1
fi
printf '{"daemon":"weft-cloud","authMode":"clerk","encryptedOnly":%s,"protocol":%s}\n' "${WEFT_TEST_ENCRYPTED:-true}" "${WEFT_TEST_PROTOCOL:-3}"
MOCK
cat > "$scratch/bin/timeout" <<'MOCK'
#!/bin/bash
shift
exec "$@"
MOCK
cat > "$scratch/bin/mv" <<'MOCK'
#!/bin/bash
# BSD mv on developer machines doesn't have GNU Linux's -T.
if [[ "$1" == -f ]]; then exec /bin/mv "$@"; fi
[[ "$1" == -T && "$2" == -- ]] || exit 1
if [[ "${WEFT_TEST_FAIL_MOVE:-}" == 1 && "$3" == */stage ]]; then exit 1; fi
test ! -e "$4" || exit 1
exec /bin/mv "$3" "$4"
MOCK
cat > "$scratch/bin/realpath" <<'MOCK'
#!/bin/bash
# Scratch paths contain no symlinks or relative segments.
printf '%s\n' "${*: -1}"
MOCK
# Use a real OS advisory lock on the inherited FD on both Linux and macOS.
cat > "$scratch/bin/flock" <<'MOCK'
#!/usr/bin/env python3
import fcntl
import sys

assert len(sys.argv) == 3 and sys.argv[1] == "-n"
try:
    fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
MOCK
printf '#!/bin/bash\nexit 0\n' > "$scratch/bin/sleep"
chmod +x "$scratch/bin/"*

prepare() {
    rm -rf -- "$WEFT_TEST_HOME"
    mkdir -p "$WEFT_TEST_HOME"/{.bun/bin,weft/src/apps/cloud/src,weft/releases,weft/backups}
    printf 'old relay source\n' > "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
    printf 'owner runtime secrets\n' > "$WEFT_TEST_HOME/weft/env"
    printf 'existing database\n' > "$WEFT_TEST_HOME/weft/production.db"
    printf 'existing tablet binary\n' > "$WEFT_TEST_HOME/weft/releases/rmsyncd"
    printf 'existing tablet binary armv7\n' > "$WEFT_TEST_HOME/weft/releases/rmsyncd-armv7"
    export WEFT_TEST_DB="$WEFT_TEST_HOME/weft/cluster"
    mkdir -p "$WEFT_TEST_DB"
    : > "$WEFT_TEST_LOG"
    /bin/cat > "$WEFT_TEST_HOME/.bun/bin/bun" <<'MOCK'
#!/bin/bash
set -eu
if [[ "$1" == --no-env-file ]]; then shift; exec node "$@"; fi
[[ "$*" == 'install --frozen-lockfile --filter @weft/cloud' ]]
if [[ "$PWD" == */weft/src ]]; then
    grep -Fqx 'untested modification' apps/cloud/src/server.ts
    test ! -e .env
    test ! -e .env.local && test ! -e example.weft-key && test ! -e .weft-upgrade || exit 1
    echo 'installed from working tree' >> "$WEFT_TEST_LOG"
    exit 0
fi
[[ "$PWD" == */weft/.relay-*/stage ]]
grep -Fqx 'tested relay source' apps/cloud/src/server.ts
test ! -e .env
test ! -e device/target/test/rmsyncd
echo 'installed from tracked commit' >> "$WEFT_TEST_LOG"
test "${WEFT_TEST_FAIL_INSTALL:-}" != 1
MOCK
    chmod +x "$WEFT_TEST_HOME/.bun/bin/bun"
}

prepare
WEFT_TEST_HEAD=0000000000000000000000000000000000000000     bash scripts/deploy-vps-ci.sh && exit 1
if grep -qx ssh "$WEFT_TEST_LOG"; then exit 1; fi
[[ -z "$(find "$TMPDIR" -mindepth 1 -maxdepth 1 -print)" ]]

prepare
export WEFT_TEST_DB="$WEFT_TEST_HOME/weft/src/local.db"
touch "$WEFT_TEST_DB"
bash scripts/deploy-vps-ci.sh && exit 1
if grep -E -q '^installed|^restart:' "$WEFT_TEST_LOG"; then exit 1; fi

prepare
WEFT_TEST_ENCRYPTED=false bash scripts/deploy-vps-ci.sh && exit 1
grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
if grep -E -q '^installed|^restart:' "$WEFT_TEST_LOG"; then exit 1; fi

prepare
WEFT_TEST_FAIL_INSTALL=1 bash scripts/deploy-vps-ci.sh && exit 1
grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
if grep -q '^restart:' "$WEFT_TEST_LOG"; then exit 1; fi

prepare
WEFT_TEST_FAIL_MOVE=1 bash scripts/deploy-vps-ci.sh && exit 1
grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
grep -Fqx 'restart: old relay source' "$WEFT_TEST_LOG"

prepare
WEFT_TEST_FAIL_HEALTH=1 bash scripts/deploy-vps-ci.sh && exit 1
grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
grep -Fqx 'restart: tested relay source' "$WEFT_TEST_LOG"
grep -Fqx 'restart: old relay source' "$WEFT_TEST_LOG"

prepare
bash scripts/deploy-vps-ci.sh
grep -Fqx 'tested relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
grep -Fqx 'owner runtime secrets' "$WEFT_TEST_HOME/weft/env"
grep -Fqx 'existing database' "$WEFT_TEST_HOME/weft/production.db"
grep -Fqx 'existing tablet binary' "$WEFT_TEST_HOME/weft/releases/rmsyncd"
grep -Fqx 'existing tablet binary armv7' "$WEFT_TEST_HOME/weft/releases/rmsyncd-armv7"
grep -Fqx 'old relay source' "$WEFT_TEST_HOME"/weft/.relay-*/prior/apps/cloud/src/server.ts
test "$(sed -n '1p' "$WEFT_TEST_LOG")" = "freshness check"
test "$(sed -n '2p' "$WEFT_TEST_LOG")" = "ssh"
[[ -z "$(find "$TMPDIR" -mindepth 1 -maxdepth 1 -print)" ]]
export WEFT_VPS=weft-mock-manual
# Keep actual rsync's transfer protocol, but execute the receiving command
# locally through the test's SSH shim.
export RSYNC_RSH=ssh

for script in scripts/deploy-vps-ci.sh scripts/deploy-vps.sh; do
    for key in CLOUD_DB WEFT_PREVIOUS_SQLITE_PATH WEFT_LIBRARY_UPGRADE_DIR WEFT_SYNC_WINDOW_RESTORE WEFT_SYNC_WINDOW_REFRESH; do
        prepare
        WEFT_TEST_EXTRA="$key=obsolete" bash "$script" > "$scratch/unsafe" 2>&1 && exit 1
        grep -Fq 'retired relay storage settings' "$scratch/unsafe"
        if grep -E -q '^installed|^restart:' "$WEFT_TEST_LOG"; then exit 1; fi
    done
    prepare
    WEFT_TEST_PROTOCOL=2 bash "$script" > "$scratch/unsafe" 2>&1 && exit 1
    grep -Fq 'protocol 3' "$scratch/unsafe"
    WEFT_TEST_URL="postgres://weft:never-print-this@localhost/relay?host=$WEFT_TEST_HOME/weft/src/socket" \
        bash "$script" > "$scratch/unsafe" 2>&1 && exit 1
    grep -Fq 'Move the PostgreSQL socket outside' "$scratch/unsafe"
    if grep -Fq 'never-print-this' "$scratch/unsafe" || grep -E -q '^installed|^restart:' "$WEFT_TEST_LOG"; then exit 1; fi
    for key in WEFT_BACKUP_DIR WEFT_BACKUP_KEY_FILE WEFT_BACKUP_SCRATCH WEFT_DELETION_LEDGER_PATH WEFT_PENDING_TRANSFER_DIR WEFT_PG_DATA WEFT_PG_STORAGE_PATH; do
        prepare
        WEFT_TEST_EXTRA="$key=$WEFT_TEST_HOME/weft/src/data" bash "$script" > "$scratch/unsafe" 2>&1 && exit 1
        grep -Fq "Move $key outside" "$scratch/unsafe"
        grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
        if grep -E -q '^installed|^restart:' "$WEFT_TEST_LOG"; then exit 1; fi
    done
done

prepare
WEFT_TEST_ENCRYPTED=false bash scripts/deploy-vps.sh && exit 1
grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
if grep -E -q '^installed|^restart:' "$WEFT_TEST_LOG"; then exit 1; fi

prepare
(
    exec 9>"$WEFT_TEST_HOME/weft/.relay-deploy.lock"
    flock -n 9
    # Reopen FD 9 in each deployment so they contend with this holder.
    if bash scripts/deploy-vps-ci.sh > "$scratch/ci-locked" 2>&1; then exit 1; fi
    if bash scripts/deploy-vps.sh > "$scratch/manual-locked" 2>&1; then exit 1; fi
    grep -Fqx "Another relay deployment holds the host lock." "$scratch/ci-locked"
    grep -Fqx "Another relay deployment holds the host lock." "$scratch/manual-locked"
)
grep -Fqx 'old relay source' "$WEFT_TEST_HOME/weft/src/apps/cloud/src/server.ts"
grep -Fqx 'existing tablet binary' "$WEFT_TEST_HOME/weft/releases/rmsyncd"
grep -Fqx 'existing tablet binary armv7' "$WEFT_TEST_HOME/weft/releases/rmsyncd-armv7"
if grep -q '^restart:' "$WEFT_TEST_LOG"; then exit 1; fi
[[ -z "$(find "$WEFT_TEST_HOME/weft" -name '.manual-deploy.*' -print)" ]]

prepare
WEFT_TEST_EXPECT_LOCK=1 bash scripts/deploy-vps.sh
grep -Fqx 'restart: untested modification' "$WEFT_TEST_LOG"
grep -Fqx 'installed from working tree' "$WEFT_TEST_LOG"
grep -Fqx 'existing tablet binary' "$WEFT_TEST_HOME/weft/releases/rmsyncd"
grep -Fqx 'existing tablet binary armv7' "$WEFT_TEST_HOME/weft/releases/rmsyncd-armv7"
[[ -z "$(find "$WEFT_TEST_HOME/weft" -name '.manual-deploy.*' -print)" ]]

prepare
mv -T -- "$WEFT_TEST_HOME/weft/releases" "$WEFT_TEST_HOME/old-releases"
bash scripts/deploy-vps-ci.sh
if WEFT_TEST_FAIL_MANUAL_HEALTH=1 bash scripts/deploy-vps.sh; then exit 1; fi
grep -Fqx 'restart: untested modification' "$WEFT_TEST_LOG"
[[ -z "$(find "$WEFT_TEST_HOME/weft" -name '.manual-deploy.*' -print)" ]]
echo 'Relay deployment script checks passed.'
