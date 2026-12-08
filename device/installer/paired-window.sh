#!/bin/sh
# On-demand supervisor for a stock tablet. Install beside the reviewed Weft
# CLI and one-shot rmsyncd in /home/root/weft/paired. Never run regular setup
# to install this helper, since setup hands editor ownership to Weft.
set -eu
umask 077

base=/home/root/weft/paired
journal=/home/root/weft/closed-page-exchange
state=/run/weft-paired-window
runtime_units=/run/systemd/system
window=weft-paired-window.service
exchange=weft-closed-page-exchange.service
recovery=weft-paired-recovery.service
stock='xochitl.service rm-sync.service'
writers="$stock weft.service"

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

ctl() {
    timeout 6 systemctl "$@"
}

property() {
    ctl show --property="$2" --value "$1"
}

owns_stock_sync() {
    pid=$(property rm-sync.service MainPID) || return 1
    case "$pid" in ''|0|*[!0-9]*) return 1 ;; esac
    reply=$(dbus-send --system --print-reply --reply-timeout=1000 \
        --dest=org.freedesktop.DBus /org/freedesktop/DBus \
        org.freedesktop.DBus.GetConnectionUnixProcessID string:no.remarkable.sync) || return 1
    owner=$(printf '%s\n' "$reply" | sed -n 's/^[[:space:]]*uint32[[:space:]][[:space:]]*\([0-9][0-9]*\)[[:space:]]*$/\1/p')
    [ "$owner" = "$pid" ]
}

quiet_unit() {
    # Query together so we don't mistake fields from separate transitions for
    # a single quiet state. An absent unit reports inactive and may omit PIDs.
    details=$(ctl show --property=ActiveState,MainPID,ControlPID,LoadState "$1") || return 1
    active=$(printf '%s\n' "$details" | sed -n 's/^ActiveState=//p')
    load=$(printf '%s\n' "$details" | sed -n 's/^LoadState=//p')
    main=$(printf '%s\n' "$details" | sed -n 's/^MainPID=//p')
    control=$(printf '%s\n' "$details" | sed -n 's/^ControlPID=//p')
    case "$active" in inactive|failed) ;; *) return 1 ;; esac
    [ "$main:$control" = '0:0' ] || { [ "$load" = not-found ] && [ -z "$main$control" ]; }
}

stock_ready() {
    [ "$(property xochitl.service ActiveState)" = active ] &&
        [ "$(property rm-sync.service ActiveState)" = active ] &&
        owns_stock_sync
}

wait_for() {
    attempts=0
    until "$@"; do
        attempts=$((attempts + 1))
        [ "$attempts" -lt 20 ] || return 1
        sleep 1
    done
}

prepare_journal() {
    if [ ! -e "$journal" ] && [ ! -L "$journal" ]; then
        mkdir -m 700 "$journal"
    fi
    [ -d "$journal" ] && [ ! -L "$journal" ] &&
        [ "$(readlink -f "$journal")" = "$journal" ] &&
        [ "$(stat -c '%a:%u' "$journal")" = "700:$(id -u)" ] ||
        fail 'Expected a private, canonical closed-page journal owned by the system service.'
}

preflight() {
    quiet_unit "$recovery" || fail 'A previous paired window is being recovered.'
    quiet_unit "$exchange" || fail 'A previous closed-page exchange is still running.'
    quiet_unit weft.service &&
        [ "$(property weft.service ActiveState)" = inactive ] ||
        fail 'The legacy Weft service is not inactive. This window cannot migrate service ownership.'

    case "$(property weft.service UnitFileState)" in
        ''|disabled|masked|masked-runtime|static) ;;
        *) fail 'The legacy Weft service is configured to start. This window cannot migrate service ownership.' ;;
    esac
    for directory in /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
        [ ! -e "$directory/xochitl.service.d/weft.conf" ] &&
            [ ! -L "$directory/xochitl.service.d/weft.conf" ] ||
            fail 'The stock editor has a legacy Weft override. This window cannot migrate service ownership.'
    done
    for writer in $stock; do
        dependencies=$(ctl show --property=Wants,Requires,Requisite,BindsTo "$writer") ||
            fail "Could not verify dependencies of $writer."
        if printf '%s\n' "$dependencies" | grep -Eq '(^|[=[:space:]])weft[.]service([[:space:]]|$)'; then
            fail "$writer depends on legacy Weft. This window cannot migrate service ownership."
        fi
        case "$(property "$writer" KillMode)" in
            control-group|mixed) ;;
            *) fail "Cannot prove $writer will stop as a complete service." ;;
        esac
        case "$(property "$writer" UnitFileState)" in
            enabled|enabled-runtime|static|indirect|disabled|linked|linked-runtime|generated) ;;
            *) fail "Cannot prove that $writer is a regular, unmasked stock service." ;;
        esac
    done
    stock_ready || fail 'The stock editor and stock reMarkable sync must already be running with stock sync owning its D-Bus name.'
}

own_mask() {
    writer=$1
    target="$runtime_units/$writer"
    [ ! -e "$target" ] && [ ! -L "$target" ] || fail "A pre-existing runtime override prevents fencing $writer."

    # Record the inode before publishing the link so ExecStopPost can remove
    # our link even if this process dies immediately after the atomic move.
    ln -s /dev/null "$state/$writer.link"
    stat -c '%d:%i' "$state/$writer.link" > "$state/$writer.id"
    mv -n "$state/$writer.link" "$target"
    [ "$(stat -c '%d:%i' "$target")" = "$(cat "$state/$writer.id")" ] ||
        fail "Could not acquire the runtime mask for $writer."
}

wait_for_writers() {
    attempts=0
    until quiet_unit xochitl.service && quiet_unit rm-sync.service && quiet_unit weft.service; do
        attempts=$((attempts + 1))
        [ "$attempts" -lt 15 ] || fail 'The editor and sync writers did not stop in time.'
        sleep 1
    done
}

fence() {
    [ -n "${INVOCATION_ID:-}" ] && [ "$(property "$window" InvocationID)" = "$INVOCATION_ID" ] ||
        fail 'The writer fence requires its supervised systemd unit.'
    preflight
    prepare_journal
    [ "$(stat -c '%d' "$runtime_units")" = "$(stat -c '%d' "$(dirname "$state")")" ] ||
        fail 'The systemd runtime directory is on a different filesystem.'
    mkdir "$state" || fail 'An interrupted paired window needs recovery before a new exchange.'
    printf '%s\n' "$INVOCATION_ID" > "$state/invocation"

    for writer in $writers; do
        case "$(property "$writer" UnitFileState)" in
            masked|masked-runtime)
                [ "$writer" = weft.service ] || fail "Stock ownership changed for $writer."
                ;;
            *) own_mask "$writer" ;;
        esac
    done
    ctl daemon-reload
    for writer in $writers; do
        case "$(property "$writer" UnitFileState)" in
            masked|masked-runtime) ;;
            *) fail "The runtime fence has no effect on $writer." ;;
        esac
    done
    # My Files must already be visible. Ask systemd for the normal editor
    # shutdown after confirming the writer masks, then wait for every writer.
    printf '%s\n' 'yes' > "$state/stop-requested"
    ctl stop --no-block $stock
    wait_for_writers
}

drop_mask() {
    receipt="$state/$1.id"
    target="$runtime_units/$1"
    [ -f "$receipt" ] || return 0
    [ -e "$target" ] || [ -L "$target" ] || return 0
    if [ -L "$target" ] && [ "$(readlink "$target")" = /dev/null ] &&
        [ "$(stat -c '%d:%i' "$target")" = "$(cat "$receipt")" ]; then
        rm "$target"
    else
        printf '%s\n' "Recovery left a different runtime override in place for $1." >&2
        return 1
    fi
}

restore() {
    [ -d "$state" ] || return 0
    if [ "${1:-}" != recovery ]; then
        [ -f "$state/invocation" ] || return 0
        [ "$(cat "$state/invocation")" = "${INVOCATION_ID:-}" ] || return 0
        [ "$(property "$window" InvocationID)" = "$INVOCATION_ID" ] ||
            fail 'The writer restore requires its supervised systemd unit.'
    fi

    if ! quiet_unit "$exchange"; then
        ctl stop --no-block "$exchange" || fail 'Could not stop the native exchange. Writer masks are still in place.'
        attempts=0
        until quiet_unit "$exchange"; do
            attempts=$((attempts + 1))
            [ "$attempts" -lt 15 ] || fail 'The native exchange is still running. Writer masks are still in place.'
            sleep 1
        done
    fi

    conflict=0
    for writer in $stock; do
        drop_mask "$writer" || conflict=1
    done
    ctl daemon-reload

    restored=1
    if [ "$conflict" -eq 0 ] && [ -f "$state/stop-requested" ]; then
        # Stock rm-sync on Paper Pro binds to Xochitl and starts After it.
        # Queue them together so systemd can honor the vendor dependency.
        if ! ctl start --no-block $stock || ! wait_for stock_ready; then
            restored=0
        fi
    fi

    # Keep our Weft mask during the stock start job. The normal Weft daemon
    # must never be started, even as a dependency of an unusual unit layout.
    drop_mask weft.service || conflict=1
    ctl daemon-reload
    [ "$conflict" -eq 0 ] || fail 'Resolve the changed runtime override, then run recovery again.'
    [ "$restored" -eq 1 ] || fail 'The masks were removed but stock sync and editor recovery could not be confirmed. Run supervised recovery.'
    for writer in $writers; do
        rm -f "$state/$writer.link" "$state/$writer.id"
    done
    rm -f "$state/invocation" "$state/stop-requested"
    rmdir "$state"
}

uuid() {
    printf '%s\n' "$1" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' &&
        [ "${#1}" -eq 36 ]
}

case "${1:-}" in
    --editor-closed)
        shift
        [ "$#" -eq 2 ] || { [ "$#" -eq 3 ] && [ "$3" = --enroll ]; } ||
            fail 'Usage: paired-window.sh --editor-closed DOCUMENT PAGE [--enroll]'
        uuid "$1" && uuid "$2" || fail 'Expected existing notebook and page IDs as lowercase UUIDs.'
        [ -x "$base/weft" ] && [ -x "$base/rmsyncd" ] ||
            fail 'The paired CLI and closed-page daemon must be installed side by side.'
        document=$1
        page=$2
        shift 2
        exec systemd-run --unit="$window" --service-type=exec --wait --pipe --collect \
            --property=TimeoutStartSec=45s --property=RuntimeMaxSec=120s \
            --property=TimeoutStopSec=60s --property=KillMode=control-group \
            --property="ExecStartPre=$base/paired-window.sh fence" \
            --property="ExecStopPost=$base/paired-window.sh restore" \
            "$base/weft" sync-closed-page --document "$document" --page "$page" "$@"
        ;;
    fence)
        [ "$#" -eq 1 ] || fail 'Unexpected writer-fence arguments.'
        fence
        ;;
    restore)
        [ "$#" -eq 1 ] || fail 'Unexpected writer-restore arguments.'
        restore
        ;;
    recover)
        [ "$#" -eq 1 ] || fail 'Unexpected recovery arguments.'
        quiet_unit "$window" || fail 'The supervised window is still running. Wait for it to finish before recovery.'
        exec systemd-run --unit="$recovery" --service-type=exec --wait --pipe --collect \
            --property=RuntimeMaxSec=60s --property=KillMode=control-group "$base/paired-window.sh" recover-state
        ;;
    recover-state)
        [ "$#" -eq 1 ] && [ -n "${INVOCATION_ID:-}" ] &&
            [ "$(property "$recovery" InvocationID)" = "$INVOCATION_ID" ] && quiet_unit "$window" ||
            fail 'Recovery requires an inactive paired window and its supervised recovery unit.'
        restore recovery
        ;;
    *)
        fail 'Save and close the notebook to My Files, and keep it closed. Then run paired-window.sh --editor-closed DOCUMENT PAGE [--enroll].'
        ;;
esac
