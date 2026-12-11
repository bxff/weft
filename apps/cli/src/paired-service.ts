import { pairedFirmwareGuard, pairedFirmwareUnits } from './paired-firmware'

export const pairedDirectory = '/home/root/weft/paired'

// PID 1 loads the stock mask, service ordering, and firmware guard together.
export function pairedGenerator(generator: string, activationLock: string, storeTimeout: number, deployment?: string): string {
    const ordering = deployment
        ? `BindsTo=xochitl.service
After=xochitl.service dbus.service home.mount
PartOf=xochitl.service`
        : `Before=xochitl.service
After=dbus.service home.mount`
    const service = deployment
        ? `Type=notify
NotifyAccess=main
ExecStart=${deployment}/rmsyncd --paired-profile ${deployment}/profile.json
# The editor save observer pins one descriptor per watched notebook.
LimitNOFILE=32768:524288
TimeoutStartSec=90
TimeoutStopSec=25
KillMode=mixed`
        : `Type=simple
ExecStart=/home/root/weft/rmsyncd --cloud-config /home/root/weft/cloud.json`

    return `#!/bin/sh
# weft-sync-mode=${deployment ? 'paired' : 'weft-only'}
set -eu
${pairedFirmwareGuard(generator, activationLock)}
early=$2
ln -s /dev/null "$early/rm-sync.service"
${pairedFirmwareUnits(generator)}${deployment ? '' :
`# A normal install can supply the exclusive unit if it leaves firmware to this guard.
normal=/usr/lib/systemd/system/weft.service
if [ -s "$normal" ] && [ -s /usr/lib/systemd/system/xochitl.service.d/weft.conf ] &&
    ! grep -qE -- '--ota-survival|--repair' "$normal"; then
    exit 0
fi
`}mkdir -p "$early/multi-user.target.wants" "$early/xochitl.service.d"
cat > "$early/weft.service" <<'WEFT_UNIT'
[Unit]
Description=${deployment ? 'Weft paired tablet sync' : 'Weft tablet daemon'}
${ordering}
RequiresMountsFor=${deployment ?? '/home/root/weft'}

[Service]
${service}
Restart=always
RestartPreventExitStatus=78
RestartSec=3

[Install]
WantedBy=multi-user.target
WEFT_UNIT
cat > "$early/xochitl.service.d/weft.conf" <<'WEFT_EDITOR'
[Unit]
Wants=weft.service${deployment ? '' : '\nAfter=weft.service'}

[Service]
Environment=XOCHITL_STORE_TIMEOUT=${storeTimeout}
WEFT_EDITOR
ln -s ../weft.service "$early/multi-user.target.wants/weft.service"
`
}
