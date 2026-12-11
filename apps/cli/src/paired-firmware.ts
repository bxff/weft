// The vendor selects the new slot during a graceful reboot. The generator and
// its guard live on the root filesystem so they also work after /home unmounts.
export function pairedFirmwareGuard(generator: string, activationLock: string): string {
    return `
generator=${generator}
ready=/run/weft-next-slot
status_file=/sys/devices/platform/lpgpr/swu_status
refuse() { echo "weft-ota: $*" >&2; exit 1; }

slots() {
    active=$(/usr/sbin/rootdev --active) && inactive=$(/usr/sbin/rootdev --inactive) &&
        next=$(/usr/sbin/rootdev --next-boot) || refuse 'could not identify the firmware slots'
    case "$active:$inactive" in
        /dev/mmcblk0p2:/dev/mmcblk0p3|/dev/mmcblk0p3:/dev/mmcblk0p2) ;;
        *) refuse 'unexpected firmware devices' ;;
    esac
    [ "$next" = "$active" ] || [ "$next" = "$inactive" ] || refuse 'unexpected next boot device'
}

device_id() {
    [ -b "$1" ] && [ ! -L "$1" ] || return 1
    number=$(stat -c '%t:%T' "$1") || return 1
    printf '%d:%d\\n' "0x\${number%:*}" "0x\${number#*:}"
}

check_unmounted() {
    awk -v device="$1" '$3 == device { mounted = 1 } END { exit mounted }' /proc/self/mountinfo
}

read_status() {
    status=$(cat "$status_file") || refuse 'could not read the update status'
    case "$status" in ''|*[!0-9]*) refuse 'invalid update status' ;; esac
}

proof() {
    sum=$(sha256sum "$generator") || return 1
    old_device=$(device_id "$active") && new_device=$(device_id "$inactive") || return 1
    printf '%s %s %s\\n' "$old_device" "$new_device" "\${sum%% *}"
}

target_generator() {
    for name in usr usr/local usr/local/lib usr/local/lib/systemd usr/local/lib/systemd/system-generators; do
        [ -d "$work/$name" ] && [ ! -L "$work/$name" ] || return 1
    done
    target="$work$generator"
    [ -f "$target" ] && [ ! -L "$target" ] &&
        [ "$(stat -c '%u:%a' "$target")" = 0:755 ] || return 1
    for name in etc etc/systemd etc/systemd/system-generators; do
        [ ! -L "$work/$name" ] || return 1
    done
    [ ! -e "$work/etc/systemd/system-generators/weft-paired" ] &&
        [ ! -L "$work/etc/systemd/system-generators/weft-paired" ] || return 1
    cmp -s "$generator" "$target"
}

verify_prepared_slot() (
    proof | cmp -s "$ready" - || refuse 'there is no sync mask proof for the alternate slot'
    first_next=$next
    targetid=$(device_id "$inactive") || refuse 'the inactive slot is not a block device'
    check_unmounted "$targetid" || refuse 'the inactive slot is mounted'
    work=$(mktemp -d /run/weft-ota-verify.XXXXXX) || refuse 'could not open a verification directory'
    mounted=0
    trap '
        result=$?
        if [ "$mounted" = 1 ]; then umount "$work" || result=1; fi
        rmdir "$work" || result=1
        exit "$result"
    ' 0
    trap 'exit 1' HUP INT TERM
    mount -t ext4 -o ro,noload,nodev,nosuid,noexec "$inactive" "$work" ||
        refuse 'could not open the alternate slot read-only'
    mounted=1
    [ "$(awk -v root="$work" '$5 == root { print $3 }' /proc/self/mountinfo)" = "$targetid" ] &&
        target_generator || refuse 'the alternate slot does not contain the verified sync mask'
    umount "$work" || refuse 'could not unmount the verified alternate slot'
    mounted=0
    slots
    [ "$next" = "$first_next" ] && proof | cmp -s "$ready" - ||
        refuse 'the selected firmware slot changed'
)

prepare_slot() {
    rm -f "$ready"
    slots
    read_status
    if [ "$status" != 1 ]; then
        [ "$next" = "$active" ] || refuse 'the alternate slot is selected without a staged update'
        return
    fi
    ${activationLock}
    umask 077
    rootid=$(awk '$5 == "/" { print $3 }' /proc/self/mountinfo)
    [ "$(device_id "$active")" = "$rootid" ] || refuse 'root device does not match the active slot'
    targetid=$(device_id "$inactive") || refuse 'the inactive slot is not a block device'
    [ "$targetid" != "$rootid" ] && check_unmounted "$targetid" || refuse 'the inactive slot is mounted'
    first_active=$active
    first_inactive=$inactive
    first_next=$next
    expected=$(proof) || refuse 'could not verify the active Weft generator'
    work=$(mktemp -d /run/weft-ota.XXXXXX)
    mounted=0
    cleanup() {
        result=$?
        trap - 0
        if [ "$mounted" = 1 ]; then umount "$work" || result=1; fi
        rmdir "$work" || result=1
        unlock_setup
        exit "$result"
    }
    trap cleanup 0
    trap 'exit 1' HUP INT TERM
    same_update() {
        slots
        read_status
        [ "$status" = 1 ] && [ "$active" = "$first_active" ] &&
            [ "$inactive" = "$first_inactive" ] && [ "$next" = "$first_next" ] &&
            [ "$(device_id "$active")" = "$rootid" ] && [ "$(device_id "$inactive")" = "$targetid" ] &&
            [ "$(proof)" = "$expected" ] || refuse 'the pending firmware update changed'
    }
    same_update
    mount -t ext4 -o nodev,nosuid,noexec "$inactive" "$work"
    mounted=1
    [ "$(awk -v root="$work" '$5 == root { print $3 }' /proc/self/mountinfo)" = "$targetid" ] ||
        refuse 'the mounted filesystem is not the inactive slot'
    for name in usr usr/lib usr/lib/systemd usr/lib/systemd/system; do
        [ -d "$work/$name" ] && [ ! -L "$work/$name" ] || refuse 'the inactive root is incomplete'
    done
    [ -f "$work/usr/lib/systemd/system/rm-sync.service" ] || refuse 'the inactive root has no stock unit'
    for name in usr/local usr/local/lib usr/local/lib/systemd usr/local/lib/systemd/system-generators; do
        path="$work/$name"
        [ ! -L "$path" ] || refuse 'the inactive generator path contains a symlink'
        if [ ! -e "$path" ]; then mkdir -m 755 "$path"; fi
        [ -d "$path" ] || refuse 'the inactive generator directory is invalid'
    done
    target="$work$generator"
    [ ! -L "$target" ] || refuse 'the inactive generator is a symlink'
    if [ -e "$target" ]; then
        [ -f "$target" ] && grep -qxE '# weft-sync-mode=(paired|weft-only)' "$target" ||
            refuse 'an unrelated generator occupies the inactive Weft path'
    fi
    same_update
    temporary=$(mktemp "$work/usr/local/lib/systemd/.weft-generator.XXXXXX")
    cp "$generator" "$temporary"
    chmod 755 "$temporary"
    mv -f "$temporary" "$target"
    target_generator || refuse 'the inactive generator did not match'
    sync
    umount "$work"
    mounted=0
    check_unmounted "$targetid" || refuse 'the inactive slot is still mounted'
    /usr/sbin/e2fsck -fn "$inactive" || refuse 'the inactive filesystem check failed'
    same_update
    staged=$(mktemp "$ready.XXXXXX")
    printf '%s\\n' "$expected" > "$staged"
    mv -f "$staged" "$ready"
    echo "weft-ota: prepared the stock mask on $inactive"
}

case "\${1:-}" in
    --prepare-next-slot) prepare_slot; exit ;;
    --permit-ota-switch)
        slots
        read_status
        [ "$status" = 1 ] || exit 1
        verify_prepared_slot
        read_status
        [ "$status" = 1 ]
        exit ;;
    --verify-next-boot)
        slots
        [ "$next" = "$active" ] || verify_prepared_slot
        exit ;;
esac
`
}

export function pairedFirmwareUnits(generator: string): string {
    return `mkdir -p "$early/rm-apply-ota.service.d" "$early/systemd-reboot.service.d"
cat > "$early/weft-ota-prepare.service" <<'WEFT_OTA'
[Unit]
Description=Prepare paired sync for the next firmware slot
DefaultDependencies=no
Conflicts=swupdate.socket swupdate.service update-engine.service
After=swupdate.socket swupdate.service update-engine.service
Before=rm-apply-ota.service umount.target

[Service]
Type=oneshot
PrivateMounts=yes
ExecStart=${generator} --prepare-next-slot
TimeoutStartSec=180
WEFT_OTA
cat > "$early/rm-apply-ota.service.d/weft.conf" <<'WEFT_OTA_APPLY'
[Unit]
Wants=weft-ota-prepare.service
After=weft-ota-prepare.service

[Service]
PrivateMounts=yes
ExecCondition=${generator} --permit-ota-switch
WEFT_OTA_APPLY
cat > "$early/weft-ota-reboot.service" <<'WEFT_OTA_REBOOT'
[Unit]
Description=Check the selected firmware slot can keep stock sync isolated
DefaultDependencies=no
Wants=weft-ota-prepare.service
After=weft-ota-prepare.service rm-apply-ota.service
Before=umount.target

[Service]
Type=oneshot
PrivateMounts=yes
ExecStart=${generator} --verify-next-boot
WEFT_OTA_REBOOT
cat > "$early/systemd-reboot.service.d/weft.conf" <<'WEFT_REBOOT'
[Unit]
Requires=weft-ota-reboot.service
After=weft-ota-reboot.service
WEFT_REBOOT
`
}
