#!/bin/sh
# Run on the tablet with an existing host-key pin and dedicated VPS key.
set -eu

target=${1:-}
case "$target" in
    *@*) ;;
    *) echo 'Usage: provision-paper-pro.sh USER@VPS_HOST' >&2; exit 1 ;;
esac
case "$target" in
    -*|@*|*@|*@*@*|*[!a-zA-Z0-9@._-]*) echo 'Expected an SSH user and DNS hostname' >&2; exit 1 ;;
esac
# A former command included a zero to leave automatic wake disabled.
if [ "$#" -gt 2 ] || [ "${2-0}" != 0 ]; then
    echo 'Periodic wake has been removed. Use weft-tablet keep-awake DURATION for a test.' >&2
    exit 1
fi
case "$(cat /sys/devices/soc0/machine)" in
    *Ferrari*) ;;
    *) echo 'This provisioner targets the reMarkable Paper Pro' >&2; exit 1 ;;
esac
[ "$(id -u)" = 0 ]
state=/home/root/.config/weft-tablet
[ -r "$state/vps_relay_ed25519" ]
[ -r /etc/dropbear/dropbear_ed25519_host_key ]
[ -s /home/root/.ssh/authorized_keys ]
[ -s /home/root/.ssh/known_hosts ]
[ -x /usr/bin/systemd-inhibit ]
helper=/home/root/.local/bin/weft-tablet
[ -x "$helper" ]
units=/usr/lib/systemd/system
wants="$units/multi-user.target.wants"
sleep_wants="$units/sleep.target.wants"
[ -w "$units" ] && [ -w "$wants" ] || {
    echo 'The vendor filesystem is read-only. Use temporary units without remounting it.' >&2
    exit 1
}
for dir in "$units" "$wants" "$sleep_wants"; do
    if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
        echo "Unexpected unit directory $dir" >&2
        exit 1
    fi
done
timer=weft-tablet-private-wake.timer
legacy="$timer weft-tablet-private-wake.service weft-tablet-private-recovery.service"
for unit in weft-tablet-private-ssh.service weft-tablet-private-tunnel.service weft-tablet-private-resume.service $legacy; do
    loaded=$(systemctl show -p FragmentPath --value "$unit")
    if [ -n "$loaded" ] && [ "$loaded" != "$units/$unit" ]; then
        echo "Another unit overrides $unit" >&2
        exit 1
    fi
    if [ -L "$units/$unit" ]; then
        echo "Unexpected link at $unit" >&2
        exit 1
    fi
    if [ -e "$units/$unit" ]; then
        [ -f "$units/$unit" ] && grep -Fqx '# Managed by the private weft-tablet tool' "$units/$unit" || {
            echo "Existing unit $unit is not managed by this tool" >&2
            exit 1
        }
    fi
done
check_link() {
    if [ -e "$1/$2" ] || [ -L "$1/$2" ]; then
        [ "$(readlink "$1/$2")" = "../$2" ] || {
            echo "Unexpected startup link for $2" >&2
            exit 1
        }
    fi
}
check_link "$wants" weft-tablet-private-tunnel.service
check_link "$sleep_wants" weft-tablet-private-resume.service
check_link "$wants" "$timer"

# The private tunnel used to install an RTC alarm and hold a kernel
# wake lock on every resume. Retire only our units, including on reruns.
for unit in $legacy; do
    [ -f "$units/$unit" ] || continue
    systemctl stop "$unit"
    rm "$units/$unit"
done
if [ -L "$wants/$timer" ]; then rm "$wants/$timer"; fi

save() {
    location=$1
    temp=$(mktemp "${location}.XXXXXX")
    if cat >"$temp" && chmod 644 "$temp" && mv -f "$temp" "$location"; then
        return
    fi
    rm -f "$temp"
    return 1
}
save "$units/weft-tablet-private-ssh.service" <<'UNIT'
# Managed by the private weft-tablet tool
[Unit]
Description=Private Weft tablet SSH on loopback
RequiresMountsFor=/home/root
After=etc-dropbear.mount dropbearkey.service
Wants=dropbearkey.service

[Service]
ExecStart=/usr/sbin/dropbear -F -E -W 524288 -p 127.0.0.1:22022 -P /run/weft-tablet-private-dropbear.pid -r /etc/dropbear/dropbear_ed25519_host_key -s -j -k
Restart=always
RestartSec=3
UNIT
save "$units/weft-tablet-private-tunnel.service" <<UNIT
# Managed by the private weft-tablet tool
[Unit]
Description=Private Weft tablet reverse SSH tunnel
RequiresMountsFor=/home/root
Wants=weft-tablet-private-ssh.service
After=network.target weft-tablet-private-ssh.service

[Service]
ExecStart=$helper reverse-client $target
Restart=always
RestartSec=5
UNIT
ln -sfn ../weft-tablet-private-tunnel.service "$wants/weft-tablet-private-tunnel.service"

save "$units/weft-tablet-private-resume.service" <<'UNIT'
# Managed by the private weft-tablet tool
[Unit]
Description=Refresh the private Weft tablet SSH connection after suspend
Before=sleep.target
StopWhenUnneeded=yes

[Service]
Type=oneshot
RemainAfterExit=yes
RuntimeDirectory=weft-tablet-private-resume
# Keep the live connection if the system attempted to suspend but stayed awake.
ExecStart=/bin/sh -ec 'cat /sys/power/suspend_stats/success > /run/weft-tablet-private-resume/before'
ExecStop=/bin/sh -ec 'if [ -s /run/weft-tablet-private-resume/before ] && [ "$$(cat /sys/power/suspend_stats/success)" -gt "$$(cat /run/weft-tablet-private-resume/before)" ]; then /usr/bin/systemctl --no-block restart weft-tablet-private-tunnel.service; fi'
UNIT
mkdir -p "$sleep_wants"
ln -sfn ../weft-tablet-private-resume.service "$sleep_wants/weft-tablet-private-resume.service"

systemctl daemon-reload
systemctl restart weft-tablet-private-ssh.service
systemctl restart weft-tablet-private-tunnel.service
