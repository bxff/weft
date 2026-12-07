#!/bin/sh
# Run on the tablet with an existing host-key pin and dedicated VPS key.
set -eu

target=${1:-}
case "$target" in
    *@*) ;;
    *) echo 'Usage: provision-paper-pro.sh USER@VPS_HOST [WAKE_INTERVAL_SECONDS]' >&2; exit 1 ;;
esac
case "$target" in
    -*|*[!a-zA-Z0-9@._-]*) echo 'Expected an SSH user and DNS hostname' >&2; exit 1 ;;
esac
interval=${2:-0}
case "$interval" in
    0|120|300|600|900|1800|3600) ;;
    *) echo 'Wake interval must be 0, 120, 300, 600, 900, 1800 or 3600 seconds' >&2; exit 1 ;;
esac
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
for unit in weft-tablet-private-ssh.service weft-tablet-private-tunnel.service weft-tablet-private-wake.service weft-tablet-private-wake.timer weft-tablet-private-resume.service weft-tablet-private-recovery.service; do
    if [ -e "$units/$unit" ]; then
        grep -Fqx '# Managed by the private weft-tablet tool' "$units/$unit" || {
            echo "Existing unit $unit is not managed by this tool" >&2
            exit 1
        }
    fi
done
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
# A timer tick or a failed suspend must not take a new lock while sleep is starting.
ExecStart=/bin/sh -ec 'cat /sys/power/suspend_stats/success > /run/weft-tablet-private-resume/before'
ExecStop=/bin/sh -ec 'if [ -s /run/weft-tablet-private-resume/before ] && [ "$$(cat /sys/power/suspend_stats/success)" -gt "$$(cat /run/weft-tablet-private-resume/before)" ]; then /usr/bin/systemctl --no-block start weft-tablet-private-recovery.service; fi'
UNIT
mkdir -p "$sleep_wants"
ln -sfn ../weft-tablet-private-resume.service "$sleep_wants/weft-tablet-private-resume.service"

save "$units/weft-tablet-private-recovery.service" <<'UNIT'
# Managed by the private weft-tablet tool
[Unit]
Description=Private Weft tablet network recovery window
After=systemd-logind.service
RequiresMountsFor=/home/root

[Service]
# Reuse one kernel wake source across reconnects.
ExecStartPre=-/bin/sh -c 'echo weft-tablet-recovery 35000000000 > /sys/power/wake_lock'
ExecStart=/usr/bin/systemd-inhibit --what=sleep --mode=block --who=weft-tablet --why="Reconnecting the private VPS tunnel" /bin/sleep 35
ExecStartPost=/usr/bin/systemctl --no-block restart weft-tablet-private-tunnel.service
UNIT
if [ "$interval" -ne 0 ]; then
    save "$units/weft-tablet-private-wake.service" <<'UNIT'
# Managed by the private weft-tablet tool
[Unit]
Description=Private Weft tablet RTC wake

[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl --no-block start weft-tablet-private-tunnel.service
UNIT
    save "$units/weft-tablet-private-wake.timer" <<UNIT
# Managed by the private weft-tablet tool
[Unit]
Description=Periodically wake the tablet so the private SSH tunnel can reconnect

[Timer]
OnActiveSec=${interval}s
OnUnitActiveSec=${interval}s
AccuracySec=1s
WakeSystem=yes
UNIT
    ln -sfn ../weft-tablet-private-wake.timer "$wants/weft-tablet-private-wake.timer"
else
    if [ "$(readlink "$wants/weft-tablet-private-wake.timer" || true)" = ../weft-tablet-private-wake.timer ]; then
        rm "$wants/weft-tablet-private-wake.timer"
    fi
    systemctl stop weft-tablet-private-wake.timer 2>/dev/null || true
fi
systemctl daemon-reload
systemctl restart weft-tablet-private-ssh.service
systemctl restart weft-tablet-private-tunnel.service
if [ "$interval" -ne 0 ]; then
    systemctl restart weft-tablet-private-wake.timer
fi
