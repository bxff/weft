printf 'Model: '; (cat /sys/devices/soc0/machine || tr -d '\000' </sys/firmware/devicetree/base/model) 2>/dev/null; echo
printf 'Architecture: '; uname -m
grep -E '^(IMG_VERSION|VERSION_ID)=' /etc/os-release
printf '\nWireless interfaces:\n'
for interface in /sys/class/net/*; do
    [ -d "$interface/wireless" ] || [ -e "$interface/phy80211" ] || continue
    printf '%s ' "${interface##*/}"; cat "$interface/address"
done
if command -v iw >/dev/null; then
    iw list | grep -A 16 -i 'WoWLAN support' || true
    for phy in /sys/class/ieee80211/*; do
        [ -d "$phy" ] && iw phy "${phy##*/}" wowlan show
    done
else
    echo 'iw unavailable. WoWLAN support is unknown.'
fi
printf '\nPower settings and wake sources:\n'
grep -iE '^(AutosleepDelay|IdleSuspendDelay|IdleToSuspendDelay|SuspendPowerOffDelay|LightSleepDelay|PowerOffDelay)=' /home/root/.config/remarkable/xochitl.conf 2>/dev/null || true
for setting in /sys/power/state /sys/power/mem_sleep /sys/class/rtc/rtc*/device/power/wakeup; do
    if [ -r "$setting" ]; then printf '%s: ' "$setting"; cat "$setting"; fi
done
printf '\nInput devices:\n'
grep -E '^(N: Name|H: Handlers)' /proc/bus/input/devices
printf '\nScreen and input helper: '
if [ -x /home/root/.local/bin/weft-tablet ]; then /home/root/.local/bin/weft-tablet version; else echo missing; fi
