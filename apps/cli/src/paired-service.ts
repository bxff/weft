// A generator makes the mask and service ordering visible in the same reload,
// including when /etc has been recreated and /home has not been mounted yet.
export const pairedDirectory = '/home/root/weft/paired'

export function pairedGenerator(storeTimeout: number, deployment?: string): string {
    const mask = `#!/bin/sh
# weft-sync-mode=${deployment ? 'paired' : 'weft-only'}
set -eu
early=$2
ln -s /dev/null "$early/rm-sync.service"
`
    if (!deployment) return mask

    return mask + `mkdir -p "$early/multi-user.target.wants" "$early/xochitl.service.d"
cat > "$early/weft.service" <<'WEFT_UNIT'
[Unit]
Description=Weft paired tablet sync
BindsTo=xochitl.service
After=xochitl.service dbus.service home.mount
PartOf=xochitl.service
RequiresMountsFor=${deployment}

[Service]
Type=notify
NotifyAccess=main
ExecStart=${deployment}/rmsyncd --paired-profile ${deployment}/profile.json
Restart=always
RestartPreventExitStatus=78
RestartSec=3
TimeoutStartSec=90
TimeoutStopSec=25
KillMode=mixed

[Install]
WantedBy=multi-user.target
WEFT_UNIT
cat > "$early/xochitl.service.d/weft.conf" <<'WEFT_EDITOR'
[Unit]
Wants=weft.service

[Service]
Environment=XOCHITL_STORE_TIMEOUT=${storeTimeout}
WEFT_EDITOR
ln -s ../weft.service "$early/multi-user.target.wants/weft.service"
`
}
