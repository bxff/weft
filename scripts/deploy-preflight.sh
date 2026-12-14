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
        if (status.daemon !== "weft-cloud" || status.encryptedOnly !== true ||
            !["password", "clerk"].includes(status.authMode)) process.exit(1);
    ' "$response"
}
health || fail "Expected a healthy encrypted relay. Migrate older libraries before switching source."

# Determine the data path from the active process, not by sourcing the
# private env file or printing its contents. A relative DB outside source
# is also refused: its meaning must not change after restart.
pid=$("${service[@]}" show --property=MainPID --value weft-cloud)
[[ "$pid" =~ ^[1-9][0-9]*$ ]] || fail "No active Weft relay PID."
db=
static=
data=()
got_env=0
while IFS= read -r -d '' entry; do
    got_env=1
    case "$entry" in
        CLOUD_DB=*) db=${entry#CLOUD_DB=} ;;
        WEFT_BACKUP_DIR=*|WEFT_SYNC_WINDOW_RESTORE=*|WEFT_DELETION_LEDGER_PATH=*|WEFT_LIBRARY_UPGRADE_DIR=*) data+=("$entry") ;;
        CLOUD_STATIC_DIR=*) static=${entry#CLOUD_STATIC_DIR=} ;;
    esac
done < <(cat "/proc/$pid/environ")
(( got_env )) || fail "Cannot read the active Weft relay environment."
args=()
while IFS= read -r -d '' entry; do args+=("$entry"); done < <(cat "/proc/$pid/cmdline")
(( ${#args[@]} > 0 )) || fail "Cannot read the active Weft relay command."
# Match the server's first --db / --static-dir argument (when present).
db_arg=0
static_arg=0
for ((i=0; i+1<${#args[@]}; i++)); do
    if [[ "${args[i]}" == --db ]] && (( ! db_arg )); then
        db=${args[i+1]}
        db_arg=1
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
check_data_path "$db" CLOUD_DB
[[ -f "$db" ]] || fail "The active relay database is not present at its configured path."
# Bun can load source-local env files implicitly. Do not silently drop them
# during a source switch; the systemd runtime environment is outside source.
for cwd in "$live" "$live/apps/cloud"; do
    for env_file in .env .env.local .env.development .env.production .env.test; do
        [[ ! -f "$cwd/$env_file" ]] || fail "Move source-local runtime settings to ~/weft/env first."
    done
done
check_data_path "$db-files" "the relay blob directory"
check_data_path "$db-wal" "the SQLite WAL"
check_data_path "$db-shm" "the SQLite shared-memory file"
for entry in "${data[@]}"; do
    if [[ -n "${entry#*=}" ]]; then check_data_path "${entry#*=}" "${entry%%=*}"; fi
done
if [[ -n "$static" ]]; then check_data_path "$static" CLOUD_STATIC_DIR; fi
