#!/bin/bash
# Both receivers run this on the host before replacing the relay source.
set -euo pipefail
umask 077
base="$HOME/weft"
live="$base/src"
bun="$HOME/.bun/bin/bun"
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ -x "$bun" && -d "$live" && -r "$base/env" ]] ||
    fail "Expected Bun, existing Weft source, and the private runtime env."
# Serialize inspection, publication, and rollback with the manual deployment.
exec 9>"$base/.relay-deploy.lock"
flock -n 9 || fail "Another relay deployment holds the host lock."
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
service=(systemctl --user)
health() {
    local response
    "${service[@]}" is-active --quiet weft-cloud || return 1
    response=$(curl --silent --show-error --fail --noproxy '*' --max-time 2 \
        http://127.0.0.1:8080/api/health) || return 1
    "$bun" --no-env-file -e '
        const status = JSON.parse(process.argv.at(-1));
        if (status.daemon !== "weft-cloud" || status.encryptedOnly !== true || status.protocol !== 3 ||
            !["password", "clerk"].includes(status.authMode)) process.exit(1);
    ' "$response"
}
health || fail "Expected an encrypted PostgreSQL relay on protocol 3. Complete docs/relay-recovery.md before switching source."

# Read active process settings without sourcing the deployment environment
# or exposing database credentials in the process command line or logs.
pid=$("${service[@]}" show --property=MainPID --value weft-cloud)
[[ "$pid" =~ ^[1-9][0-9]*$ ]] || fail "No active Weft relay PID."
db=
storage=
static=
data=()
got_env=0
while IFS= read -r -d '' entry; do
    got_env=1
    case "$entry" in
        WEFT_DATABASE_URL=*) db=${entry#WEFT_DATABASE_URL=} ;;
        WEFT_PG_STORAGE_PATH=*) storage=${entry#WEFT_PG_STORAGE_PATH=} ;;
        CLOUD_DB=?*|WEFT_PREVIOUS_SQLITE_PATH=?*|WEFT_SYNC_WINDOW_RESTORE=?*|WEFT_SYNC_WINDOW_REFRESH=?*|WEFT_LIBRARY_UPGRADE_DIR=?*)
            fail "Remove retired relay storage settings and verify the PostgreSQL deployment." ;;
        WEFT_BACKUP_DIR=*|WEFT_BACKUP_KEY_FILE=*|WEFT_BACKUP_SCRATCH=*|WEFT_DELETION_LEDGER_PATH=*|WEFT_PENDING_TRANSFER_DIR=*|WEFT_PG_DATA=*|PGDATA=*) data+=("$entry") ;;
        CLOUD_STATIC_DIR=*) static=${entry#CLOUD_STATIC_DIR=} ;;
    esac
done < <(cat "/proc/$pid/environ")
(( got_env )) || fail "Cannot read the active Weft relay environment."
args=()
while IFS= read -r -d '' entry; do args+=("$entry"); done < <(cat "/proc/$pid/cmdline")
(( ${#args[@]} > 0 )) || fail "Cannot read the active Weft relay command."
# Data selection must be explicit in the environment, never a CLI fallback.
static_arg=0
for ((i=0; i<${#args[@]}; i++)); do
    if [[ "${args[i]}" == --db || "${args[i]}" == --db=* ]]; then
        fail "Remove the retired --db argument and verify the PostgreSQL deployment."
    fi
    if [[ "${args[i]}" == --static-dir ]] && (( ! static_arg )); then
        static=${args[i+1]}
        static_arg=1
    fi
done
check_data_path() {
    [[ "$1" == /* ]] || fail "Use an absolute $2 outside the relay source tree."
    local path source resolved lexical
    source=$(realpath -e -- "$live")
    resolved=$(realpath -m -- "$1")
    lexical=$(realpath -m -s -- "$1")
    for path in "$resolved" "$lexical"; do
        case "$path" in
            "$source"|"$source"/*|"$live"|"$live"/*)
                fail "Move $2 outside the relay source tree before deployment."
                ;;
        esac
    done
}
socket=$(WEFT_PRECHECK_DB="$db" "$bun" --no-env-file -e '
    try {
        const url = new URL(process.env.WEFT_PRECHECK_DB);
        if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || url.pathname.length < 2) process.exit(1);
        const socket = url.searchParams.get("host");
        if (socket) process.stdout.write(socket);
    } catch { process.exit(1); }
') || fail "Expected an explicit PostgreSQL WEFT_DATABASE_URL on the running relay."
unset db
if [[ -n "$socket" ]]; then check_data_path "$socket" "the PostgreSQL socket"; fi
check_data_path "$storage" WEFT_PG_STORAGE_PATH
[[ -d "$storage" ]] || fail "WEFT_PG_STORAGE_PATH must be a local mount on the PostgreSQL volume."
# Bun can load source-local env files implicitly. Do not silently drop them
# during a source switch; the systemd runtime environment is outside source.
for cwd in "$live" "$live/apps/cloud"; do
    for env_file in .env .env.local .env.development .env.production .env.test; do
        [[ ! -f "$cwd/$env_file" ]] || fail "Move source-local runtime settings to ~/weft/env first."
    done
done
for entry in "${data[@]}"; do
    if [[ -n "${entry#*=}" ]]; then check_data_path "${entry#*=}" "${entry%%=*}"; fi
done
if [[ -n "$static" ]]; then check_data_path "$static" CLOUD_STATIC_DIR; fi
