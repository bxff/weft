#!/usr/bin/env bun
/**
 * weft — installer & doctor for the reMarkable tablet daemon.
 *
 *   weft backup --output NEW_FOLDER | --dry-run
 *   weft restore --input BACKUP_FOLDER [--dry-run | --yes] [--to-root]
 *   weft verify-native-capture /absolute/path/to/capture-UUID [--expect-manifest-sha256 SHA256]
 *   weft setup     --host root@10.11.99.1 [--profile tablet.json] [--password X] [--dry-run]
 *   weft doctor    --host root@10.11.99.1 [--password X]
 *   weft uninstall --host root@10.11.99.1 [--password X]
 *   weft restore-notebook --cloud URL --notebook UUID --recovery-dir DIR --native-dir DIR
 *   weft restore-duplicate --cloud URL --source UUID --target UUID (--dry-run | --checkpoint SHA256)
 *   weft link      --cloud URL --token chd_... [--host root@10.11.99.1]
 *
 * Everything installs into /home/root/weft (survives firmware updates);
 * a boot guard re-creates the system bits updates wipe, and restores stock
 * sync if the firmware looks incompatible.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const command = process.argv[2]
const captureUsage = 'weft verify-native-capture /absolute/path/to/capture-UUID [--expect-manifest-sha256 SHA256]'
if (command === 'verify-native-capture') {
    try {
        const { values, positionals } = parseArgs({
            args: process.argv.slice(3), allowPositionals: true,
            options: { help: { type: 'boolean', short: 'h' }, 'expect-manifest-sha256': { type: 'string' } },
        })
        if (values.help) {
            console.log(`Usage: ${captureUsage}`)
        } else {
            if (positionals.length !== 1) throw Error(`Usage: ${captureUsage}`)
            const { verifyNativeCapture } = await import('./native-capture')
            console.log(JSON.stringify(verifyNativeCapture(positionals[0]!, values['expect-manifest-sha256'])))
        }
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'Native capture verification failed')
        process.exitCode = 1
    }
    process.exit()
}

// Stock USB backup takes neither a relay nor SSH options.
const backupUsage = 'weft backup --output NEW_FOLDER | --dry-run'
if (command === 'backup') {
    try {
        const { values } = parseArgs({
            args: process.argv.slice(3),
            options: { output: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
        })
        if (values.help) {
            console.log(backupUsage)
            console.log('  --output NEW_FOLDER  Save native .rmdoc archives and a manifest. A terminal asks before writing.')
            console.log('  --dry-run            List documents and reported sizes without saving files. Add --output to see available space.')
            process.exit(0)
        }
        const { backupLibrary } = await import('./backup')
        const result = await backupLibrary({
            output: values.output,
            dryRun: values['dry-run'],
            confirm: process.stdin.isTTY && process.stdout.isTTY
                ? () => confirmUsbAction('Back up before enabling Developer Mode? (Recommended)', true) : undefined,
        })
        if (result === 'incomplete') process.exitCode = 1
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'USB backup failed')
        process.exitCode = 1
    }
    process.exit()
}
const restoreUsage = 'weft restore --input BACKUP_FOLDER [--dry-run | --yes] [--to-root]'
if (command === 'restore') {
    try {
        const { values } = parseArgs({
            args: process.argv.slice(3),
            options: {
                input: { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' },
                'to-root': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
            },
        })
        if (values.help) {
            console.log(restoreUsage)
            console.log('  --dry-run  Verify the entire backup and check tablet destinations without importing.')
            console.log('  --yes      Import without a terminal prompt. Keep the tablet awake and close the USB browser tab first.')
            console.log('  --to-root  Import into My files. Otherwise, recreate missing folders on the tablet before running restore.')
            process.exit(0)
        }
        if (!values.input || (values['dry-run'] && values.yes)) throw Error(`Usage: ${restoreUsage}`)
        if (!values['dry-run'] && !values.yes && !(process.stdin.isTTY && process.stdout.isTTY)) {
            throw Error('Use --yes to import outside a terminal, or --dry-run to check the backup and tablet.')
        }
        const { restoreUsbBackup } = await import('./usb-restore')
        await restoreUsbBackup({
            input: values.input,
            toRoot: values['to-root'],
            dryRun: values['dry-run'],
            confirm: values.yes ? async () => true : () => confirmUsbAction('Import into the connected tablet? Close the USB browser tab first.', false),
        })
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'USB restore failed')
        process.exitCode = 1
    }
    process.exit()
}

async function confirmUsbAction(question: string, defaultYes: boolean): Promise<boolean> {
    const { createInterface } = await import('node:readline')
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    prompt.on('SIGINT', () => prompt.close())
    prompt.setPrompt(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)
    try {
        const lines = prompt[Symbol.asyncIterator]()
        while (true) {
            prompt.prompt()
            const { value, done } = await lines.next()
            if (done) return false
            switch (value.trim().toLowerCase()) {
                case '': return defaultYes
                case 'y': case 'yes': return true
                case 'n': case 'no': return false
                default: console.log(`Enter Y or N. Enter alone chooses ${defaultYes ? 'Yes' : 'No'}.`)
            }
        }
    } finally {
        prompt.close()
    }
}

const flags = (() => {
    try {
        return parseArgs({
            args: process.argv.slice(3),
            options: {
                host: { type: 'string' },
                password: { type: 'string' },
                cloud: { type: 'string' },
                token: { type: 'string' },
                profile: { type: 'string' },
                'from-v1': { type: 'string' },
                release: { type: 'string' },
                notebook: { type: 'string' },
                source: { type: 'string' },
                target: { type: 'string' },
                checkpoint: { type: 'string' },
                'recovery-dir': { type: 'string' },
                'native-dir': { type: 'string' },
                'store-timeout': { type: 'string' },
                'dry-run': { type: 'boolean' },
                'include-newer-native': { type: 'boolean' },
                'two-way': { type: 'boolean' },
                'no-auto-reinstall': { type: 'boolean' },
                'experimental-rm2': { type: 'boolean' },
                'paired-profile': { type: 'string' },
                'weft-only': { type: 'boolean' },
            },
        }).values
    } catch {
        console.error('Invalid installer options. For a value beginning with a dash, use --option=value.')
        process.exit(1)
    }
})()

const HOST = flags.host ?? 'root@10.11.99.1'
const PASSWORD = flags.password ?? process.env.RM_SSH_PASS
const DRY = flags['dry-run']

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const DAEMON_BIN = join(REPO_ROOT, 'device/target/aarch64-unknown-linux-musl/release/rmsyncd')

function daemonBinary(arch: 'aarch64' | 'armv7'): string {
    const target = arch === 'armv7' ? 'armv7-unknown-linux-musleabihf' : 'aarch64-unknown-linux-musl'
    const local = join(REPO_ROOT, `device/target/${target}/release/rmsyncd`)
    if (DRY || existsSync(local)) return local
    throw Error('Use --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall or build the tablet companion from source.')
}

function tabletProfile(path: string): string {
    try {
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.size > 1 << 20) throw Error()
        const data = readFileSync(path, 'utf8')
        const value = JSON.parse(data)
        const record = (item: unknown) => !!item && typeof item === 'object' && !Array.isArray(item)
        const library = record(value.directory) && value.encrypted === undefined
        const books = value.directory === undefined && Array.isArray(value.encrypted) &&
            value.encrypted.length && value.encrypted.every(record)
        if (!(library || books) || typeof value.sync.token !== 'string' || !/^che_[0-9a-f]{64}$/.test(value.sync.token)) throw Error()
        return data
    } catch {
        throw Error('Use the tablet profile from Add tablet. Keep your recovery key separate.')
    }
}

const INSTALL_DIR = '/home/root/weft'
const PAIRED_GENERATOR = '/usr/local/lib/systemd/system-generators/weft-paired'
const histories = `${INSTALL_DIR}/history-${'?'.repeat(32)} ${INSTALL_DIR}/history-${'?'.repeat(32)}-${'?'.repeat(32)}`
const encryptedState = `encrypted=0
for journal in ${histories}; do
    if [ -e "$journal" ] || [ -L "$journal" ]; then encrypted=1; fi
done
if [ -f ${INSTALL_DIR}/cloud.json ]; then
    # Old profiles have literal fields. Treat escaped JSON keys as private too.
    if grep -qE '"(directory|encrypted)"|\\\\u' ${INSTALL_DIR}/cloud.json; then encrypted=1; else [ "$?" = 1 ] || exit 1; fi
fi`
const requireLegacy = `${encryptedState}
if [ "$encrypted" = 1 ]; then
    echo 'This installation uses encrypted notebooks. Keep the encrypted profile and history together.' >&2
    exit 1
fi`
const requireWeftOnly = `if grep -qxF '# weft-sync-mode=paired' ${PAIRED_GENERATOR} 2>/dev/null; then
    echo 'Use weft setup --weft-only before changing the Weft-only installation.' >&2
    exit 1
fi`

// SSH connection multiplexing: one password prompt per run, every ssh/scp
// reuses the master. Must open with -fNM (an auto-master would inherit the
// command's stdout pipe and hang the capture).
const CONTROL_PATH = `/tmp/weft-ssh-${process.pid}.sock`
const REUSE = ['-o', `ControlPath=${CONTROL_PATH}`, '-o', 'ControlMaster=no']
let muxOpen = false

/** Open the shared master once. Idempotent. */
function openMux(): void {
    if (DRY || muxOpen) return
    // With a password, sshpass answers every connection — no master needed.
    if (PASSWORD) return
    const base = [
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ConnectTimeout=10',
        '-o', `ControlPath=${CONTROL_PATH}`,
        '-o', 'ControlPersist=120',
    ]
    const r = spawnSync('ssh', ['-fNM', ...base, HOST], { stdio: 'inherit', timeout: 60_000 })
    // On failure each ssh/scp falls back to its own connection (may prompt).
    muxOpen = r.status === 0
}

/** Close the shared master (best-effort). */
function closeMux(): void {
    if (DRY || !muxOpen) return
    spawnSync('ssh', ['-O', 'exit', '-o', `ControlPath=${CONTROL_PATH}`, HOST], {
        timeout: 10_000,
        stdio: 'ignore',
    })
    muxOpen = false
}

// Tear the master down on every exit path (normal, step() failure, signal).
process.on('exit', closeMux)

function sshBase(): string[] {
    const base = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', ...REUSE]
    return PASSWORD ? ['sshpass', '-p', PASSWORD, 'ssh', ...base, HOST] : ['ssh', ...base, HOST]
}

function run(argv: string[], input?: string, timeout = 120_000): { ok: boolean; out: string } {
    if (DRY) {
        const displayed = argv[0] === 'sshpass'
            ? ['sshpass', '-p', '[redacted]', ...argv.slice(3)]
            : argv
        console.log(`  [dry-run] ${displayed.join(' ')}`)
        return { ok: true, out: '' }
    }
    const [cmd, ...rest] = argv
    const r = spawnSync(cmd!, rest, { encoding: 'utf-8', input, timeout })
    // A successful probe can still have SSH warnings on stderr.
    const out = r.stdout ?? ''
    return { ok: r.status === 0, out: r.status === 0 ? out : out + (r.stderr ?? '') }
}

function ssh(remote: string): { ok: boolean; out: string } {
    openMux()
    return run([...sshBase(), remote])
}

function scp(local: string, remote: string, recursive = false): { ok: boolean; out: string } {
    openMux()
    const base = ['-o', 'StrictHostKeyChecking=accept-new', ...REUSE]
    const argv = PASSWORD
        ? ['sshpass', '-p', PASSWORD, 'scp', ...base, ...(recursive ? ['-r'] : []), local, `${HOST}:${remote}`]
        : ['scp', ...base, ...(recursive ? ['-r'] : []), local, `${HOST}:${remote}`]
    return run(argv)
}

function step(label: string, result: { ok: boolean; out: string }): void {
    console.log(`${result.ok ? '✓' : '✗'} ${label}`)
    if (!result.ok) {
        console.error(result.out.trim())
        process.exit(1)
    }
}

// ----- flags -----
// --store-timeout <ms>: xochitl's stroke flush timer (lower = faster sync).
// --no-auto-reinstall: skip the boot-guard self-heal after firmware updates.
const STORE_TIMEOUT = (() => {
    const n = Number(flags['store-timeout'] ?? 500)
    return Number.isFinite(n) && n >= 500 ? Math.round(n) : 500
})()
const AUTO_REINSTALL = !flags['no-auto-reinstall']
// --cloud + --token: connect the tablet to a weft account in the same pass.
const CLOUD = flags.cloud?.replace(/\/+$/, '')
const TOKEN = flags.token
const migration = flags['from-v1']

// An older daemon ignores the check flag and would start its normal service.
// Match an emitted receipt. The compiler can inline a flag comparison
// without keeping the flag itself as a string in the executable.
const supports = (binary: string, text: string) =>
    `LC_ALL=C tr '\\000' '\\n' < ${binary} | LC_ALL=C grep -qF -- '${text}'`

const firmwarePreflight = (binary: string): string => `check_sync_profile() {
    if ! ${supports(binary, 'weft-dbus-profile=')}; then
        echo 'FIRMWARE MISMATCH: this Weft daemon lacks the D-Bus profile check' >&2
        return 1
    fi
    profile=$(${binary} --check-dbus-profile) || return 1
    case "$profile" in
        weft-dbus-profile=current|weft-dbus-profile=legacy) ;;
        *) echo 'FIRMWARE MISMATCH: no supported D-Bus profile reported' >&2; return 1 ;;
    esac
}`

/** Validate compatibility at every boot. With auto-reinstall, also restore
 *  Weft's service configuration after a firmware update. */
const bootGuard = (storeTimeout: number): string => `#!/bin/sh
set -e
log() { echo "weft-guard: $1"; }
${firmwarePreflight(`${INSTALL_DIR}/rmsyncd`)}

if [ "${'$'}{1:-}" != --repair ]; then
  if ! result=$(check_sync_profile 2>&1); then
    log "$result"
    ${encryptedState}
    if [ "$encrypted" = 1 ]; then
        log "encrypted sync paused"
        printf '%s\\n' "$result" > ${INSTALL_DIR}/firmware-mismatch
        exit 1
    fi
    log "refusing to take over sync; restoring stock"
    systemctl unmask rm-sync.service || true
    systemctl unmask --runtime rm-sync.service || true
    systemctl start --no-block rm-sync.service || true
    printf '%s\\n' "$result" > ${INSTALL_DIR}/firmware-mismatch
    exit 1
  fi
  rm -f ${INSTALL_DIR}/firmware-mismatch
  exit 0
fi

mount -o remount,rw / 2>/dev/null || true

# Preserve the original rm-sync once as a backup.
if [ ! -f /usr/bin/rm-sync.original ] && [ -f /usr/bin/rm-sync ]; then
  cp /usr/bin/rm-sync /usr/bin/rm-sync.original
  log "preserved rm-sync.original"
fi

# store-timeout drop-in lives in /usr/lib (persistent), not /etc (tmpfs)
mkdir -p /usr/lib/systemd/system/xochitl.service.d
cat > /usr/lib/systemd/system/xochitl.service.d/weft.conf <<EOF
[Service]
Environment=XOCHITL_STORE_TIMEOUT=${storeTimeout}
[Unit]
After=weft.service
Wants=weft.service
EOF
# stale /etc copies would shadow the /usr/lib units — clear them
rm -f /etc/systemd/system/xochitl.service.d/weft.conf \
      /etc/systemd/system/weft.service \
      /etc/systemd/system/multi-user.target.wants/weft.service 2>/dev/null || true
rm -f /home/root/weft/install-service.sh 2>/dev/null || true

# Keep stock sync out of the way without escalating an existing runtime mask.
case "$(systemctl is-enabled rm-sync 2>/dev/null)" in
  masked|masked-runtime) ;;
  *) systemctl mask rm-sync 2>/dev/null || true ;;
esac
systemctl stop rm-sync 2>/dev/null || true
if [ "$(systemctl is-active rm-sync.service 2>/dev/null)" = failed ]; then
  systemctl reset-failed rm-sync.service
fi

systemctl daemon-reload
log "ok"
`

const unit = (autoReinstall: boolean): string => `[Unit]
Description=Weft tablet daemon
# must claim the sync bus name before xochitl starts
Before=xochitl.service
After=dbus.service home.mount

[Service]
Type=simple
ExecCondition=${INSTALL_DIR}/boot-guard.sh
${autoReinstall ? `ExecStartPre=${INSTALL_DIR}/boot-guard.sh --repair\n` : ''}ExecStart=${INSTALL_DIR}/rmsyncd --cloud-config ${INSTALL_DIR}/cloud.json${autoReinstall ? ' --ota-survival' : ''}
Restart=always
RestartPreventExitStatus=78
RestartSec=3

[Install]
WantedBy=multi-user.target
`

// Setup and link change the same config and restart the same service.
const lock = '/run/weft-setup-activation'
const setupActivationLock = `boot_lock=''
if command -v flock >/dev/null 2>&1; then
    # Keep the inode stable. The kernel releases the lock when the last holder exits.
    exec 9>>${lock}.lock
    flock -n 9 || { echo 'Could not lock setup activation; another setup may be in progress.' >&2; exit 1; }
else
    # On firmware without flock, a reboot clears the directory after a hard interruption.
    mkdir ${lock}.busy || { echo 'Could not lock setup activation. Wait for the other setup, or restart the tablet if setup was interrupted.' >&2; exit 1; }
    boot_lock=${lock}.busy
fi
unlock_setup() {
    if [ -n "$boot_lock" ]; then rmdir "$boot_lock" || :; fi
}
trap unlock_setup 0`

/** Activate either setup mode in one remote operation; a failure restores the old install. */
function activateSetup(
    config: string | undefined, autoReinstall: boolean, stageDir: string,
    release?: { tag: string; commit: string; sha256: string },
): void {
    const receipt = `${INSTALL_DIR}/verified-release`
    const incoming = `${stageDir}/cloud.json.new`
    const installed = `${INSTALL_DIR}/cloud.json`
    const binary = `${stageDir}/rmsyncd.new`
    const digest = config && createHash('sha256').update(config).digest('hex')
    const activate = `set -e
${setupActivationLock}
${requireWeftOnly}
${config && !flags.profile ? requireLegacy : encryptedState}
${autoReinstall ? `if [ -e ${PAIRED_GENERATOR} ]; then
    echo 'Run setup with --no-auto-reinstall. The tablet already has a firmware guard.' >&2
    exit 1
fi` : ''}
${release ? `printf '%s  %s\n' '${release.sha256}' '${stageDir}/rmsyncd.new' | sha256sum -c - >/dev/null
if [ -e ${receipt} ] || [ -L ${receipt} ]; then
    if ! awk -v incoming='${release.tag}' -v commit='${release.commit}' -v digest='${release.sha256}' '
        NR == 1 && NF == 3 && $1 ~ /^tablet-v[0-9]+[.][0-9]+[.][0-9]+$/ &&
            $2 ~ /^[0-9a-f]+$/ && length($2) == 40 && $3 ~ /^[0-9a-f]+$/ && length($3) == 64 {
            split(substr($1, 9), old, ".")
            split(substr(incoming, 9), next_version, ".")
            valid = 1
            for (i = 1; i <= 3; i++) {
                if (length(old[i]) > 9 || old[i] ~ /^0[0-9]/) valid = 0
                if (!cmp && (old[i]+0) != (next_version[i]+0))
                    cmp = (old[i]+0) > (next_version[i]+0) ? 1 : -1
            }
            permitted = cmp < 0 || (cmp == 0 && ("sha:" $2) == ("sha:" commit) && ("sha:" $3) == ("sha:" digest))
        }
        END { exit !(NR == 1 && valid && permitted) }
    ' ${receipt}; then
        echo 'Verified release is older, replaced, or the installed release receipt is invalid.' >&2
        exit 1
    fi
fi` : ''}
chmod +x ${stageDir}/rmsyncd.new
${firmwarePreflight(`${stageDir}/rmsyncd.new`)}
check_sync_profile
${digest ? `printf '%s  %s\\n' '${digest}' '${incoming}' | sha256sum -c - >/dev/null` : ''}
if [ "$encrypted" = 1 ] || [ "${flags.profile ? 1 : 0}" = 1 ]; then
    if ! ${supports(binary, 'weft-encrypted-profile=v1')}; then
        echo 'This build cannot install an encrypted tablet profile.' >&2
        exit 1
    fi
    set -- ${flags.profile ? incoming : installed}
    if [ -e ${installed} ] || [ -L ${installed} ]; then
        set -- "$@" --cloud-config ${installed}
    elif [ "$encrypted" = 1 ] || [ -e ${INSTALL_DIR}/cloud-state.json ] || [ -L ${INSTALL_DIR}/cloud-state.json ]; then
        echo 'Restore the original profile for this tablet history.' >&2
        exit 1
    fi
${migration ? `    test "$encrypted" = 0
    set -- "$@" --from-v1 ${migration} --xochitl-dir /home/root/.local/share/remarkable/xochitl
` : ''}    result=$(${binary} --check-encrypted-profile "$@")
    test "$result" = weft-encrypted-profile=v1
fi
stock_mask=$(systemctl is-enabled rm-sync.service 2>/dev/null) || :
stock_active=$(systemctl is-active rm-sync.service 2>/dev/null) || :
weft_active=$(systemctl is-active weft.service 2>/dev/null) || :
xochitl_active=$(systemctl is-active xochitl.service 2>/dev/null) || :
case "$xochitl_active" in
    active|inactive|failed) ;;
    *) echo 'Could not determine a stable xochitl state.' >&2; exit 1 ;;
esac
case "$stock_mask" in
    enabled|enabled-runtime|linked|linked-runtime|alias|static|indirect|disabled|generated|transient|masked|masked-runtime) ;;
    *) echo 'Could not determine stock sync unit state.' >&2; exit 1 ;;
esac
case "$stock_active:$weft_active" in
    active:inactive|active:failed|inactive:active|inactive:inactive|inactive:failed|failed:active|failed:inactive|failed:failed) ;;
    *) echo 'Could not determine a stable service state.' >&2; exit 1 ;;
esac
case "$stock_active:$stock_mask" in
    active:masked|active:masked-runtime) echo 'Stock sync is active but masked.' >&2; exit 1 ;;
esac

mount -o remount,rw / 2>/dev/null || true
backup=$(mktemp -d "${INSTALL_DIR}/setup-rollback.XXXXXX")
paths="${INSTALL_DIR}/rmsyncd${release ? `
${receipt}` : ''}
${INSTALL_DIR}/boot-guard.sh
${INSTALL_DIR}/firmware-mismatch${autoReinstall ? `
${INSTALL_DIR}/install-service.sh
/usr/bin/rm-sync.original` : ''}${config ? `
${INSTALL_DIR}/cloud.json` : ''}
/usr/lib/systemd/system/weft.service
/usr/lib/systemd/system/multi-user.target.wants/weft.service
/usr/lib/systemd/system/xochitl.service.d/weft.conf
/etc/systemd/system/weft.service
/etc/systemd/system/multi-user.target.wants/weft.service
/etc/systemd/system/xochitl.service.d/weft.conf"
mask_attempted=0
stock_stop_attempted=0
weft_attempted=0
xochitl_attempted=0
files_changed=0
rollback() {
    result=$?
    trap - 0
    trap '' HUP INT TERM
    if [ "$result" -eq 0 ]; then
        rm -rf "$backup"
        unlock_setup
        return
    fi
    set +e
    failed=0
    if [ "$weft_attempted" -eq 1 ]; then systemctl stop weft.service || failed=1; fi
${flags.profile ? `    # A first launch opens empty journals while setup still holds the lock.
    # Never remove an existing history, a symlink or a file.
    if [ "$encrypted:$weft_attempted:$failed" = 0:1:0 ]; then
        for journal in ${histories}; do
            if [ -d "$journal" ] && [ ! -L "$journal" ]; then
                rmdir "$journal/directory" 2>/dev/null || :
                rmdir "$journal" || failed=1
            fi
        done
    fi
` : ''}    if [ "$files_changed" -eq 1 ]; then
        index=0
        for file in $paths; do
            index=$((index + 1))
            rm -f "$file" || failed=1
            if [ -e "$backup/$index" ] || [ -L "$backup/$index" ]; then
                cp -a "$backup/$index" "$file" || failed=1
            fi
        done
        systemctl daemon-reload || failed=1
    fi
    if [ "$mask_attempted" -eq 1 ]; then systemctl unmask rm-sync.service || failed=1; fi
    if [ "$stock_stop_attempted" -eq 1 ]; then systemctl start rm-sync.service || failed=1; fi
    if [ "$weft_active" = active ] && [ "$weft_attempted" -eq 1 ]; then
        systemctl start weft.service || failed=1
    fi
    if [ "$xochitl_attempted" -eq 1 ]; then
        if [ "$xochitl_active" = active ]; then systemctl start xochitl.service || failed=1
        else systemctl stop xochitl.service || failed=1
        fi
    fi
    if [ "$failed" -eq 0 ]; then
        rm -rf "$backup"
    else
        echo "Setup rollback was incomplete. Backups remain at $backup" >&2
    fi
    unlock_setup
    exit "$result"
}
trap rollback 0
trap 'exit 1' HUP INT TERM

index=0
for file in $paths; do
    index=$((index + 1))
    if [ -e "$file" ] || [ -L "$file" ]; then cp -a "$file" "$backup/$index"; fi
done
case "$stock_mask" in
    masked|masked-runtime) ;;
    *) mask_attempted=1; systemctl mask rm-sync.service ;;
esac
if [ "$stock_active" = active ]; then
    stock_stop_attempted=1
fi
if [ "$stock_active" != inactive ]; then
    systemctl stop rm-sync.service
fi
if [ "$stock_active" = failed ]; then
    systemctl reset-failed rm-sync.service
fi

${migration ? `weft_attempted=1
systemctl stop weft.service
` : ''}files_changed=1
rm -f ${INSTALL_DIR}/rmsyncd
mv ${stageDir}/rmsyncd.new ${INSTALL_DIR}/rmsyncd
chmod +x ${INSTALL_DIR}/rmsyncd
rm -f ${INSTALL_DIR}/boot-guard.sh
mv ${stageDir}/boot-guard.sh.new ${INSTALL_DIR}/boot-guard.sh
chmod +x ${INSTALL_DIR}/boot-guard.sh
${config ? `rm -f ${INSTALL_DIR}/cloud.json
mv ${stageDir}/cloud.json.new ${INSTALL_DIR}/cloud.json
` : ''}mkdir -p /usr/lib/systemd/system/multi-user.target.wants /usr/lib/systemd/system/xochitl.service.d
rm -f /usr/lib/systemd/system/weft.service /usr/lib/systemd/system/xochitl.service.d/weft.conf
cat > /usr/lib/systemd/system/weft.service <<'WEFT_UNIT'
${unit(autoReinstall)}WEFT_UNIT
cat > /usr/lib/systemd/system/xochitl.service.d/weft.conf <<'WEFT_DROP_IN'
[Service]
Environment=XOCHITL_STORE_TIMEOUT=${STORE_TIMEOUT}
[Unit]
After=weft.service
Wants=weft.service
WEFT_DROP_IN
ln -sfn ../weft.service /usr/lib/systemd/system/multi-user.target.wants/weft.service
rm -f /etc/systemd/system/weft.service /etc/systemd/system/multi-user.target.wants/weft.service /etc/systemd/system/xochitl.service.d/weft.conf
systemctl daemon-reload
weft_attempted=1
systemctl restart weft.service
sleep 3
systemctl is-active --quiet weft.service
wget -q -O- http://127.0.0.1:9000/api/health
# A loopback health response alone does not identify the editor's sync service.
for attempt in 1 2 3 4 5; do
    if ${ownsSyncName('weft')} 2>/dev/null; then break; fi
    if [ "$attempt" = 5 ]; then
        echo 'Weft did not claim the sync bus name. Check the weft.service journal.' >&2
        exit 1
    fi
    sleep 1
done
xochitl_attempted=1
systemctl restart xochitl
${release ? `printf '%s %s %s\n' '${release.tag}' '${release.commit}' '${release.sha256}' > ${stageDir}/receipt.new
mv ${stageDir}/receipt.new ${receipt}
` : ''}
`
    setupStep('activate setup', run([...sshBase(), 'sh -s'], activate))
}

function setupStep(label: string, result: { ok: boolean; out: string }): void {
    console.log(`${result.ok ? '✓' : '✗'} ${label}`)
    if (!result.ok) throw Error(result.out.trim() || label + ' failed')
}

// ----- commands -----

async function setup(): Promise<void> {
    const profile = flags['paired-profile']
    if (flags.profile !== undefined && (flags.cloud !== undefined || flags.token !== undefined ||
        profile !== undefined || flags['weft-only'])) {
        throw Error('Use --profile on its own to set up an encrypted tablet.')
    }
    if (profile !== undefined || flags['weft-only']) {
        if (flags.cloud !== undefined || flags.token !== undefined || flags['experimental-rm2']
            || (flags['weft-only'] && (profile !== undefined || flags.release !== undefined))
            || (!flags['weft-only'] && !profile)) {
            throw Error('Use setup --paired-profile PROFILE or setup --weft-only.')
        }
        if (flags['weft-only']) await switchPairedService()
        else await setupPaired(profile!)
        checkHistory()
        return
    }
    if (flags.release !== undefined && AUTO_REINSTALL) {
        throw Error('Verified GitHub releases require --no-auto-reinstall for rollback-safe installation.')
    }
    if ((flags.cloud !== undefined || flags.token !== undefined) && (!CLOUD?.trim() || !TOKEN?.trim())) {
        throw Error('Use --cloud URL and --token TOKEN together, or omit both to keep the existing configuration.')
    }
    const config = flags.profile !== undefined ? tabletProfile(flags.profile)
        : CLOUD && TOKEN ? JSON.stringify({ url: CLOUD, token: TOKEN }) : undefined
    console.log(`Installing weft on ${HOST}${DRY ? ' (dry run)' : ''}\n`)

    // Probe BEFORE fetching a binary or touching the device: the arch decides
    // which build to install, and an unsupported device must be a clean no —
    // the boot guard would otherwise run (it's a shell script) and mask the
    // official sync around a binary that can't even exec.
    const probe = ssh('uname -m')
    step('reachable', probe)
    const arch = probe.out.trim().split('\n')[0] || 'unknown'
    const isArm32 = arch.startsWith('armv7')
    if (!DRY && arch !== 'aarch64' && !isArm32) {
        console.error(
            `\nThis tablet reports "${arch}". weft supports the reMarkable Paper Pro (aarch64)\n` +
                `and, experimentally, reMarkable 1/2 (armv7). Nothing was installed or changed.`,
        )
        process.exit(1)
    }
    if (!DRY && isArm32 && !flags['experimental-rm2']) {
        console.error(
            `\nThis looks like a reMarkable 1 or 2. weft on these devices is EXPERIMENTAL:\n` +
                `it has not been verified on this hardware yet. The safety net: if the\n` +
                `firmware looks incompatible, weft refuses to take over sync and restores\n` +
                `stock behavior. To proceed anyway, re-run with --experimental-rm2.\n` +
                `Nothing was installed or changed.`,
        )
        process.exit(1)
    }
    const targetArch = isArm32 ? 'armv7' : 'aarch64'
    const release = !DRY && flags.release !== undefined
        ? (await import('./tablet-release')).stageTabletDaemon(targetArch, flags.release)
        : undefined
    const daemonBin = release?.path ?? daemonBinary(targetArch)
    if (release) console.log(`  verified GitHub release ${release.tag}`)
    const stageDir = `${INSTALL_DIR}/setup-stage-${crypto.randomUUID()}`
    try {
        setupStep('create private staging dir', ssh(`mkdir -p ${INSTALL_DIR} && mkdir -m 700 ${stageDir}`))
        setupStep('deploy daemon', scp(daemonBin, `${stageDir}/rmsyncd.new`))
        console.log(
            `  config: store-timeout=${STORE_TIMEOUT}ms, auto-reinstall=${AUTO_REINSTALL ? 'on' : 'off'}, ` +
                `cloud=${flags.profile ? 'encrypted' : CLOUD || 'unchanged'}`,
        )
        setupStep('stage boot guard', run(
            [...sshBase(), `umask 077; cat > ${stageDir}/boot-guard.sh.new`], bootGuard(STORE_TIMEOUT),
        ))
        if (config) {
            const staged = run([...sshBase(), `umask 077; cat > ${stageDir}/cloud.json.new`], config)
            setupStep('stage cloud config', { ok: staged.ok, out: 'Could not transfer the tablet configuration.' })
        }
        activateSetup(config, AUTO_REINSTALL, stageDir, release)
    } finally {
        release?.remove()
        const cleanup = ssh(`rm -rf ${stageDir}`)
        if (!cleanup.ok) console.error(`Could not clean up temporary setup files at ${stageDir}.`)
    }
    step('unit parses cleanly', ssh('journalctl -u weft --no-pager | grep -c "Missing" | grep -q "^0$" || systemd-analyze verify /usr/lib/systemd/system/weft.service 2>&1 | head -n 2; echo ok'))
    if (DRY) return
    checkHistory()
    console.log(config ? 'Weft is installed. Open My files to check sync.' : 'Weft is installed. Existing settings were kept.')
}

async function setupPaired(profile: string): Promise<void> {
    const { pairedDirectory } = await import('./paired-service')
    const config = `${INSTALL_DIR}/cloud.json`
    let contents: string
    try {
        const file = lstatSync(profile)
        if (!file.isFile() || file.size > 16384) throw Error()
        contents = readFileSync(profile, 'utf8')
        const binding = JSON.parse(contents)
        if (binding?.version !== 2 || !binding.seed || binding.replica_token !== undefined) throw Error()
    } catch {
        throw Error('Use the paired profile from the encrypted tablet migration.')
    }
    if (!DRY && ssh('uname -m').out.trim() !== 'aarch64') {
        throw Error('Paired sync requires a reachable Paper Pro.')
    }
    if (!DRY && flags.release === undefined && !existsSync(DAEMON_BIN)) {
        throw Error('Build the Paper Pro daemon locally or use --release with a paired tablet release.')
    }
    const release = !DRY && flags.release !== undefined
        ? (await import('./tablet-release')).stageTabletDaemon('aarch64', flags.release)
        : undefined
    const deployment = `${pairedDirectory}/${crypto.randomUUID()}`
    try {
        setupStep('create private paired deployment', ssh(`set -eu
umask 077
private_dir() {
    [ -d "$1" ] && [ "$(readlink -f "$1")" = "$1" ] &&
        [ "$(stat -c %u "$1")" = 0 ] && [ "$((0$(stat -c %a "$1") & 022))" -eq 0 ]
}
for directory in /home /home/root ${INSTALL_DIR}; do private_dir "$directory"; done
if [ ! -e ${pairedDirectory} ] && [ ! -L ${pairedDirectory} ]; then mkdir ${pairedDirectory}; fi
private_dir ${pairedDirectory}
mkdir ${deployment}`))
        setupStep('copy paired daemon', scp(release?.path ?? DAEMON_BIN, `${deployment}/rmsyncd`))
        setupStep('copy paired profile', run(
            [...sshBase(), `umask 077; cat > ${deployment}/profile.json`], contents,
        ))
        const verify = release
            ? `printf '%s  %s\\n' '${release.sha256}' ${deployment}/rmsyncd | sha256sum -c - >/dev/null`
            : ''
        await switchPairedService({ deployment, config }, verify)
    } finally {
        release?.remove()
    }
}

async function switchPairedService(paired?: { deployment: string; config: string }, verify = ''): Promise<void> {
    const { pairedGenerator } = await import('./paired-service')
    const generator = pairedGenerator(PAIRED_GENERATOR, setupActivationLock, STORE_TIMEOUT, paired)
    const activate = `set -eu
${setupActivationLock}
${encryptedState}
generator=${PAIRED_GENERATOR}
if [ -L "$generator" ] || { [ -e "$generator" ] &&
    { [ ! -f "$generator" ] || ! grep -qxE '# weft-sync-mode=(paired|weft-only)' "$generator"; }; }; then
    echo 'An unrelated systemd generator occupies the Weft path.' >&2
    exit 1
fi
${paired ? '' : `if ! grep -qxF '# weft-sync-mode=paired' "$generator"; then
    echo 'Paired sync is not installed.' >&2
    exit 1
fi`}
test -x ${INSTALL_DIR}/rmsyncd
if [ "$encrypted" = 1 ] || [ "${paired ? 1 : 0}" = 1 ] || grep -qxF '# weft-paired-version=2' "$generator" 2>/dev/null; then
    if ! ${supports(INSTALL_DIR + '/rmsyncd', 'weft-paired-profile=v2')} ||
        [ "$(${INSTALL_DIR}/rmsyncd --check-encrypted-profile ${INSTALL_DIR}/cloud.json)" != weft-encrypted-profile=v1 ]; then
        echo 'Update the Weft-only companion and its encrypted profile before switching sync modes.' >&2
        exit 1
    fi
fi
if [ ! -f "$generator" ]; then test -s /usr/lib/systemd/system/weft.service; fi
systemctl is-active --quiet xochitl.service
previous=$(systemctl is-active weft.service 2>/dev/null) || :
case "$previous" in active|inactive|failed) ;; *) exit 1 ;; esac
stock_excluded() {
    case "$(systemctl is-enabled rm-sync.service 2>/dev/null || :)" in masked|masked-runtime) ;; *) return 1 ;; esac
    test "$(systemctl show -p ActiveState -p MainPID -p ControlPID rm-sync.service | sort)" = "$(printf '%s\\n' ActiveState=inactive ControlPID=0 MainPID=0)"
}
stock_excluded || { echo 'The stock system service must be masked and inactive.' >&2; exit 1; }
${paired ? `${verify}
chmod 700 ${paired.deployment}/rmsyncd
seed=--require-paired-seed
if grep -qxF '# weft-sync-mode=paired' "$generator" 2>/dev/null; then
    previous_pairing=$(awk '$1 ~ /^ExecStart=/ && $2 == "--paired-profile" && $4 == "--cloud-config" && NF == 5 { print $3, $5 }' "$generator")
    previous_profile=\${previous_pairing%% *}
    previous_config=\${previous_pairing#* }
    if [ "$previous_config" != '${paired.config}' ] || ! cmp -s "$previous_profile" ${paired.deployment}/profile.json; then
        echo 'Use the original paired profile for this installation.' >&2
        exit 1
    fi
    seed=
fi
if ! ${supports(paired.deployment + '/rmsyncd', 'weft-paired-profile=v2')}; then
    echo 'The paired companion must support encrypted sync.' >&2
    exit 1
fi` : ''}
mount -o remount,rw / 2>/dev/null || :
mkdir -p /usr/local/lib/systemd/system-generators
umask 077
stage=$(mktemp -d /usr/local/lib/systemd/.weft-activation.XXXXXX)
changed=0
published=0
restore() {
    result=$?
    trap - 0
    trap '' HUP INT TERM
    if [ "$result" -ne 0 ] && [ "$changed" -eq 1 ]; then
        if ! (
            systemctl stop weft.service || exit 1
            if [ "$published" -eq 1 ]; then
                if [ -f "$stage/previous" ]; then mv -f "$stage/previous" "$generator" || exit 1
                elif [ -e "$generator" ]; then unlink "$generator" || exit 1
                fi
                sync && systemctl daemon-reload || exit 1
            fi
            if [ "$previous" = active ]; then systemctl start weft.service; fi
        ); then
            echo "Could not restore the previous service. The activation backup is at $stage." >&2
            unlock_setup
            exit "$result"
        fi
    fi
    for file in "$stage/next" "$stage/previous"; do
        if [ -f "$file" ]; then unlink "$file"; fi
    done
    rmdir "$stage"
    unlock_setup
    exit "$result"
}
trap restore 0
trap 'exit 1' HUP INT TERM
if [ -f "$generator" ]; then cp -p "$generator" "$stage/previous"; fi
cat > "$stage/next" <<'WEFT_GENERATOR'
${generator}WEFT_GENERATOR
chmod 755 "$stage/next"
sync
changed=1
systemctl stop weft.service
${paired ? `# Preflight needs the writer lease and the directory journal.
if [ "$(${paired.deployment}/rmsyncd --check-paired-profile ${paired.deployment}/profile.json --cloud-config ${paired.config} $seed)" != weft-paired-profile=v2 ]; then
    echo 'The companion could not verify the paired profile.' >&2
    exit 1
fi` : ''}
published=1
mv -f "$stage/next" "$generator"
sync
systemctl daemon-reload
test "$(systemctl show -p FragmentPath --value rm-sync.service)" = /run/systemd/generator.early/rm-sync.service
stock_excluded
${paired ? 'test "$(systemctl show -p FragmentPath --value weft.service)" = /run/systemd/generator.early/weft.service' : ''}
systemctl start weft.service
for attempt in $(seq 1 20); do
    if systemctl is-active --quiet weft.service &&
       wget -q -T 2 -O /dev/null http://127.0.0.1:9000/api/health &&
       ${ownsSyncName('weft')} 2>/dev/null; then exit 0; fi
    sleep 1
done
echo 'Weft did not become ready. Check the weft.service journal.' >&2
exit 1
`
    openMux()
    setupStep(paired ? 'start paired sync' : 'restore Weft-only sync', run([...sshBase(), 'sh -s'], activate, 300_000))
}

/** A bus name can be owned by either implementation during handover. */
function ownsSyncName(unit: 'weft' | 'rm-sync'): string {
    return `(
        pid=$(systemctl show --property=MainPID --value ${unit}.service) || exit 1
        case "$pid" in ''|0|*[!0-9]*) exit 1 ;; esac
        reply=$(dbus-send --system --print-reply --reply-timeout=1000 --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.GetConnectionUnixProcessID string:no.remarkable.sync) || exit 1
        owner=$(printf '%s\\n' "$reply" | sed -n 's/^[[:space:]]*uint32[[:space:]][[:space:]]*\\([0-9][0-9]*\\)[[:space:]]*$/\\1/p')
        [ "$pid" = "$owner" ]
    )`
}

const health = 'wget -q -T 2 -O- http://127.0.0.1:9000/api/health'

// Activation holds the setup lock until the service is healthy. The
// notebook writers start after that lock is released.
function checkHistory() {
    if (DRY) return
    const result = ssh(health)
    if (result.ok) showHistory(result.out)
}

function showHistory(result: string) {
    let pending: number | null | undefined
    try { pending = JSON.parse(result).historyPending }
    catch { return }
    if (pending === undefined || pending !== null && (!Number.isSafeInteger(pending) || pending < 0)) return
    if (pending === 0) return console.log('Offline history is ready for registered notebooks.')
    console.log(pending === null ? 'Checking the library.' :
        `Offline history is pending for ${pending} ${pending === 1 ? 'notebook' : 'notebooks'}.`)
    console.log('Stay connected and check again with weft doctor.')
}

function doctor(): void {
    console.log(`Doctor for ${HOST}\n`)
    const checks: [string, string][] = [
        ['ssh reachable', 'echo ok'],
        ['daemon running', 'pidof rmsyncd'],
        ['daemon healthy', health],
        ['weft owns sync bus name', ownsSyncName('weft')],
        ['xochitl active', 'systemctl is-active xochitl'],
        ['stock rm-sync masked', 'systemctl is-enabled rm-sync 2>&1 | grep -q masked && echo masked || systemctl is-enabled rm-sync'],
        ['store timeout drop-in', 'systemctl cat xochitl.service | grep -q XOCHITL_STORE_TIMEOUT'],
        // the env must be in the RUNNING xochitl, not just the config
        ['store timeout LIVE in xochitl', 'tr "\\0" "\\n" < /proc/$(pidof xochitl)/environ | grep -q XOCHITL_STORE_TIMEOUT && echo live || (echo "MISSING - restart xochitl"; false)'],
        ['reMarkable sync executable installed', 'test -x /usr/bin/rm-sync'],
        ['no firmware mismatch flag', `[ ! -f ${INSTALL_DIR}/firmware-mismatch ] && echo clean || cat ${INSTALL_DIR}/firmware-mismatch`],
    ]
    let history = '', failures = 0
    for (const [label, remote] of checks) {
        const r = ssh(remote)
        console.log(`${r.ok ? '✓' : '✗'} ${label}${r.ok ? '' : `\n    ${r.out.trim().split('\n')[0] ?? ''}`}`)
        if (!r.ok) failures++
        else if (remote === health) history = r.out
    }
    console.log(failures === 0 ? '\nService checks passed.' : `\n${failures} check(s) failed. Re-run: weft setup`)
    showHistory(history)
    process.exit(failures === 0 ? 0 : 1)
}

function uninstall(): void {
    console.log(`Removing weft from ${HOST}\n`)
    step(
        'restore stock sync',
        ssh(
            [
                'set -e',
                setupActivationLock,
                `if [ -e ${PAIRED_GENERATOR} ] || [ -L ${PAIRED_GENERATOR} ]; then
                    echo 'This installation has a separate stock library. Reconcile both libraries before restoring stock sync.' >&2
                    exit 1
                fi`,
                'systemctl disable weft.service 2>/dev/null || true',
                'systemctl stop weft.service 2>/dev/null || true',
                'mount -o remount,rw / 2>/dev/null || true',
                'rm -f /usr/lib/systemd/system/weft.service /etc/systemd/system/weft.service',
                'rm -f /usr/lib/systemd/system/multi-user.target.wants/weft.service /etc/systemd/system/multi-user.target.wants/weft.service',
                'rm -f /usr/lib/systemd/system/xochitl.service.d/weft.conf /etc/systemd/system/xochitl.service.d/weft.conf',
                'systemctl unmask rm-sync.service',
                'systemctl daemon-reload',
                'systemctl start rm-sync.service',
                `for delay in 1 2 3 4 5; do
                    if ${ownsSyncName('rm-sync')}; then break; fi
                    if [ "$delay" = 5 ]; then echo 'Stock sync did not claim its bus name. Check rm-sync.service, then retry uninstall.' >&2; exit 1; fi
                    sleep 1
                done`,
                'systemctl restart xochitl',
            ].join('; '),
        ),
    )
    console.log(`\nDaemon removed. Files in ${INSTALL_DIR} were kept; delete manually if desired.`)
}

function link(): void {
    if (!CLOUD?.trim() || !TOKEN?.trim()) {
        throw Error('Usage: weft link --cloud https://your-host --token chd_... [--host root@10.11.99.1]')
    }
    const url = URL.canParse(CLOUD) ? new URL(CLOUD) : null
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
        throw Error('Use a Weft relay URL without credentials, a query, or a fragment. Nothing changed.')
    }
    if (/[^!-~]/.test(TOKEN)) throw Error('The device token contains invalid characters. Nothing changed.')
    if (DRY) {
        console.log('Dry run: would update the link and check the tablet service locally. Nothing changed.')
        return
    }

    console.log(`Updating the Weft link on ${HOST}\n`)
    const activate = `set -e
${setupActivationLock}
${requireWeftOnly}
${requireLegacy}
config=${INSTALL_DIR}/cloud.json
if [ ! -d ${INSTALL_DIR} ]; then
    echo 'Weft is not installed. Run weft setup first.' >&2
    exit 1
fi
if [ -L "$config" ] || { [ -e "$config" ] && [ ! -f "$config" ]; }; then
    echo 'The existing Weft link config is not a regular file. Nothing changed.' >&2
    exit 1
fi
previous_service=$(systemctl is-active weft.service 2>/dev/null) || :
case "$previous_service" in
    active|inactive|failed) ;;
    *) echo 'Could not determine the Weft service state. Nothing changed.' >&2; exit 1 ;;
esac

umask 077
stage=''
changed=0
finish_link() {
    result=$?
    trap - 0
    trap '' HUP INT TERM
    set +e
    failed=0
    if [ "$result" -ne 0 ] && [ "$changed" -eq 1 ] && [ ! -f "$stage/new" ]; then
        if [ -f "$stage/previous" ]; then
            mv -f "$stage/previous" "$config" || failed=1
        else
            rm -f "$config" || failed=1
        fi
        if [ "$failed" -eq 0 ]; then
            if [ "$previous_service" = active ]; then
                systemctl restart weft.service || failed=1
                systemctl is-active --quiet weft.service || failed=1
            else
                systemctl stop weft.service || failed=1
            fi
        fi
        if [ "$failed" -eq 0 ]; then
            echo 'Restored the previous Weft configuration.' >&2
        else
            echo "Link rollback was incomplete. Check the tablet; recovery files may remain at $stage." >&2
        fi
    fi
    if [ "$failed" -eq 0 ] && [ -n "$stage" ]; then rm -rf "$stage"; fi
    unlock_setup
    exit "$result"
}
trap finish_link 0
trap 'exit 1' HUP INT TERM

stage=$(mktemp -d ${INSTALL_DIR}/link-stage.XXXXXX)
# Require the terminating newline so an interrupted SSH upload cannot publish a partial file.
IFS= read -r config_data || { echo 'Link config upload was interrupted. Nothing changed.' >&2; exit 1; }
printf '%s\\n' "$config_data" > "$stage/new"
if [ -f "$config" ]; then cp -p "$config" "$stage/previous"; fi
changed=1
mv -f "$stage/new" "$config"
if ! systemctl restart weft.service; then
    echo 'Could not restart the Weft service.' >&2
    exit 1
fi
sleep 3
if ! systemctl is-active --quiet weft.service || ! wget -q -O- http://127.0.0.1:9000/api/health >/dev/null; then
    echo 'The Weft service did not pass its local health check.' >&2
    exit 1
fi
`
    openMux()
    // The script is a quoted shell argument; only the private config is sent on stdin.
    const remote = "/bin/sh -c '" + activate.replaceAll("'", "'\\''") + "'"
    setupStep('update link and verify tablet service', run(
        [...sshBase(), remote],
        JSON.stringify({ url: url.href.replace(/\/+$/, ''), token: TOKEN }) + '\n',
    ))
    console.log('\nLink configuration updated. The Weft service is running on the tablet.')
    console.log('Relay connection and notebook sync were not checked. Open Weft on the web to check your notebooks.')
}

async function restoreNotebook(): Promise<void> {
    if (!flags.notebook || !flags['recovery-dir'] || !flags['native-dir'] || !CLOUD) {
        throw Error('Usage: weft restore-notebook --cloud URL --notebook UUID --recovery-dir DIR --native-dir DIR [--include-newer-native] [--dry-run]')
    }
    const { prepareNotebookRestore, submitNotebookRestore } = await import('./recovery')
    const restore = prepareNotebookRestore({
        notebookId: flags.notebook,
        recoveryDirectory: flags['recovery-dir'],
        nativeDirectory: flags['native-dir'],
        includeNewerNative: flags['include-newer-native'],
    })
    if (DRY) {
        console.log(`Verified ${restore.pages.length} page(s). Nothing uploaded or changed.`)
        return
    }
    const key = process.env.WEFT_RESTORE_API_KEY
    if (!key) throw Error('Set WEFT_RESTORE_API_KEY to the new relay account’s API key')
    await submitNotebookRestore({ cloud: CLOUD, apiKey: key, restore })
    console.log(`Restored ${restore.pages.length} page(s) to the new relay. The tablet is unchanged.`)
}

async function restoreDuplicate(): Promise<void> {
    if (!flags.source || !flags.target || !CLOUD || Boolean(DRY) === Boolean(flags.checkpoint)) {
        throw Error('Usage: weft restore-duplicate --cloud URL --source UUID --target UUID (--dry-run | --checkpoint SHA256)')
    }
    const key = process.env.WEFT_RESTORE_API_KEY
    if (!key) throw Error('Set WEFT_RESTORE_API_KEY to an API key for the relay account with both notebooks')
    const { requestDuplicateRecovery } = await import('./recovery')
    const preview = await requestDuplicateRecovery({
        cloud: CLOUD, apiKey: key, source: flags.source, target: flags.target, checkpoint: flags.checkpoint,
    })
    if (!preview) {
        console.log('The relay confirmed editable overlay recovery for the duplicate.')
        return
    }
    console.log('Confirm you want these current source revisions. Matching tablet bytes do not identify the overlay at the time of duplication.')
    for (const page of preview.pages) {
        console.log(`${page.sourcePage} (${page.sourceRevision}) → ${page.targetPage}`)
    }
    console.log(`Checkpoint ${preview.checkpoint}. To apply, replace --dry-run with --checkpoint followed by this digest.`)
}

if (migration !== undefined && (command !== 'setup' || !flags.profile || !/^[a-f0-9]{64}$/.test(migration))) {
    console.error('Use weft setup --profile tablet.json --from-v1 REVISION with the revision printed by the importer.')
    process.exit(1)
}
if (flags.profile !== undefined && command !== 'setup') {
    console.error('Use weft setup --profile tablet.json.')
    process.exit(1)
}

if (TOKEN?.trim().startsWith('che_')) {
    console.error('Use the encrypted tablet profile for this pairing.')
    process.exit(1)
}

switch (command) {
    case 'setup':
        try { await setup() }
        catch (error) { console.error(error instanceof Error ? error.message : 'Setup failed'); process.exitCode = 1 }
        break
    case 'doctor':
        doctor()
        break
    case 'uninstall':
        uninstall()
        break
    case 'link':
        try { link() }
        catch (error) { console.error(error instanceof Error ? error.message : 'Link failed'); process.exitCode = 1 }
        break
    case 'restore-notebook':
        try { await restoreNotebook() }
        catch (e) { console.error(e instanceof Error ? e.message : 'Restore failed'); process.exitCode = 1 }
        break
    case 'restore-duplicate':
        try { await restoreDuplicate() }
        catch (e) { console.error(e instanceof Error ? e.message : 'Duplicate recovery failed'); process.exitCode = 1 }
        break
    default:
        console.log('usage: weft <setup [--profile tablet.json [--from-v1 REVISION]] [--release tablet-vMAJOR.MINOR.PATCH] [--store-timeout ms] [--no-auto-reinstall] [--experimental-rm2] [--cloud URL --token chd_...]|doctor|uninstall|link|restore-notebook|restore-duplicate> --host root@10.11.99.1 [--password X] [--dry-run]')
        console.log('       weft setup --paired-profile PROFILE | weft setup --weft-only')
        console.log(`       ${backupUsage} (local USB backup before Developer Mode)`)
        console.log(`       ${restoreUsage} (import a stock USB backup)`)
        console.log(`       ${captureUsage} (check a held archive locally)`)
        process.exit(command && command !== '--help' && command !== '-h' ? 1 : 0)
}
