import { pairedFirmwareGuard, pairedFirmwareUnits } from './paired-firmware'

export const pairedDirectory = '/home/root/weft/paired'

// PID 1 loads the stock mask, service ordering, and firmware guard together.
export function pairedGenerator(
    generator: string,
    activationLock: string,
    storeTimeout: number,
    paired?: { deployment: string; config: string },
): string {
    const ordering = paired
        ? `BindsTo=xochitl.service
After=xochitl.service dbus.service home.mount
PartOf=xochitl.service`
        : `Before=xochitl.service
After=dbus.service home.mount`
    const service = paired
        ? `Type=simple
ExecStart=${paired.deployment}/rmsyncd --paired-profile ${paired.deployment}/profile.json --cloud-config ${paired.config}
TimeoutStopSec=25
KillMode=mixed`
        : `Type=simple
ExecStart=/home/root/weft/rmsyncd --cloud-config /home/root/weft/cloud.json`

    return `#!/bin/sh
# weft-sync-mode=${paired ? 'paired\n# weft-paired-version=2' : 'weft-only'}
set -eu
${pairedFirmwareGuard(generator, activationLock)}
early=$2
ln -s /dev/null "$early/rm-sync.service"
${pairedFirmwareUnits(generator)}${paired ? '' :
`# A normal install can supply the exclusive unit if it leaves firmware to this guard.
normal=/usr/lib/systemd/system/weft.service
if [ -s "$normal" ] && [ -s /usr/lib/systemd/system/xochitl.service.d/weft.conf ] &&
    ! grep -qE -- '--ota-survival|--repair' "$normal"; then
    exit 0
fi
`}mkdir -p "$early/multi-user.target.wants" "$early/xochitl.service.d"
cat > "$early/weft.service" <<'WEFT_UNIT'
[Unit]
Description=${paired ? 'Weft paired tablet sync' : 'Weft tablet daemon'}
${ordering}
RequiresMountsFor=${paired?.deployment ?? '/home/root/weft'}

[Service]
${service}
# Yield to the editor when CPU or storage is busy.
CPUWeight=25
IOWeight=25
Restart=always
RestartPreventExitStatus=78
RestartSec=3

[Install]
WantedBy=multi-user.target
WEFT_UNIT
cat > "$early/xochitl.service.d/weft.conf" <<'WEFT_EDITOR'
[Unit]
Wants=weft.service${paired ? '' : '\nAfter=weft.service'}

[Service]
Environment=XOCHITL_STORE_TIMEOUT=${storeTimeout}
WEFT_EDITOR
ln -s ../weft.service "$early/multi-user.target.wants/weft.service"
`
}
