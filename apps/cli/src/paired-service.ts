import { pairedFirmwareGuard, pairedFirmwareUnits } from './paired-firmware'

export const pairedDirectory = '/home/root/weft/paired'

// Identify one installed deployment from the live service. Older deployments
// can still exist beside it. Nothing read here is returned to the installer.
export function activePairing(generator: string, config: string): string {
    return `generator=${generator}
config=${config}
unit=/run/systemd/generator.early/weft.service
safe_file() {
    [ -f "$1" ] && [ -s "$1" ] && [ "$(readlink -f "$1")" = "$1" ] &&
        [ "$(stat -c '%u:%h' "$1")" = 0:1 ] &&
        mode=$(stat -c %a "$1") && [ "$((0$mode & 022))" -eq 0 ]
}
paired_process() {
    pid=$(systemctl show --property=MainPID --value weft.service) || return 1
    case "$pid" in ''|0|*[!0-9]*) return 1 ;; esac
    [ "$(readlink "/proc/$pid/exe")" = "$daemon" ] &&
        printf '%s\\0' "$daemon" --paired-profile "$pair" --cloud-config "$config" |
            cmp -s - "/proc/$pid/cmdline"
}
paired_files() {
    safe_file "$generator" && [ -x "$generator" ] && safe_file "$unit" &&
        safe_file "$daemon" && [ -x "$daemon" ] && safe_file "$pair" && safe_file "$config" &&
        [ "$(systemctl show -p FragmentPath --value weft.service)" = "$unit" ] &&
        overrides=$(systemctl show -p DropInPaths --value weft.service) && [ -z "$overrides" ] &&
        [ "$(grep '^# weft-sync-mode=' "$generator")" = '# weft-sync-mode=paired' ] &&
        [ "$(grep '^# weft-paired-version=' "$generator")" = '# weft-paired-version=2' ] &&
        [ "$(grep -F -- '--paired-profile' "$generator")" = "$start" ] &&
        [ "$(grep -E '^[[:space:]]*ExecStart[[:space:]]*=' "$unit")" = "$start" ]
}
systemctl is-active --quiet xochitl.service
systemctl is-active --quiet weft.service
stock_excluded
for directory in /home /home/root "\${config%/*}" ${pairedDirectory}; do private_dir "$directory"; done
safe_file "$unit"
deployment=$(awk '$1 ~ /^ExecStart=/ && $2 == "--paired-profile" && NF == 5 { print $3 }' "$unit")
deployment=\${deployment%/profile.json}
id=\${deployment##*/}
case "$id" in ''|*[!0-9a-f-]*) exit 1 ;; esac
printf '%s\\n' "$id" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
test "$deployment" = "${pairedDirectory}/$id"
private_dir "$deployment"
daemon=$deployment/rmsyncd
pair=$deployment/profile.json
start="ExecStart=$daemon --paired-profile $pair --cloud-config $config"
paired_files
paired_process`
}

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
