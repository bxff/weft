#!/usr/bin/env bun
/**
 * weft — installer & doctor for the reMarkable tablet daemon.
 *
 *   weft backup --output NEW_FOLDER | --dry-run
 *   weft verify-native-capture /absolute/path/to/capture-UUID [--expect-manifest-sha256 SHA256]
 *   weft setup     --host root@10.11.99.1 [--cloud URL --token chd_...] [--password X] [--dry-run]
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
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
            confirm: process.stdin.isTTY && process.stdout.isTTY ? confirmBackup : undefined,
        })
        if (result === 'incomplete') process.exitCode = 1
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'USB backup failed')
        process.exitCode = 1
    }
    process.exit()
}
async function confirmBackup(): Promise<boolean> {
    const { createInterface } = await import('node:readline')
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    prompt.on('SIGINT', () => prompt.close())
    prompt.setPrompt('Back up before enabling Developer Mode? (Recommended) [Y/n] ')
    try {
        const lines = prompt[Symbol.asyncIterator]()
        while (true) {
            prompt.prompt()
            const { value, done } = await lines.next()
            if (done) return false
            switch (value.trim().toLowerCase()) {
                case '': case 'y': case 'yes': return true
                case 'n': case 'no': return false
                default: console.log('Enter Y or N. Enter alone chooses Yes.')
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

/** Daemon binary for `arch`: a local source-tree build if present, otherwise
 *  downloaded from the cloud's release endpoint (the file tablets self-update
 *  from). */
async function daemonBinary(arch: 'aarch64' | 'armv7'): Promise<string> {
    const target = arch === 'armv7' ? 'armv7-unknown-linux-musleabihf' : 'aarch64-unknown-linux-musl'
    const local = join(REPO_ROOT, `device/target/${target}/release/rmsyncd`)
    if (existsSync(local)) return local
    if (!CLOUD || !TOKEN) {
        console.error(
            'no daemon binary: not in a source tree and no --cloud/--token to download from.\n' +
                'Use the setup page (it fills both in), or build from source:\n' +
                `  cd device && cargo zigbuild --release --target ${target}`,
        )
        process.exit(1)
    }
    process.stdout.write(`  downloading daemon (${arch}) from ${CLOUD} ... `)
    const r = await fetch(`${CLOUD}/api/daemon/release?arch=${arch}`, {
        headers: { 'x-device-token': TOKEN },
    }).catch((e: unknown) => {
        console.error(`\ncouldn't reach ${CLOUD}: ${e instanceof Error ? e.message : e}`)
        return process.exit(1)
    })
    if (!r.ok) {
        console.error(
            `\ndaemon download failed (${r.status})${r.status === 401 ? ' — bad or expired token' : ''}` +
                `${r.status === 404 ? ` — the relay has no readable ${arch} release; configure one or run the installer from a source checkout with a local build` : ''}`,
        )
        process.exit(1)
    }
    const bytes = new Uint8Array(await r.arrayBuffer())
    if (bytes.length < 1024 * 1024 || bytes[0] !== 0x7f || bytes[1] !== 0x45) {
        console.error('\ndownloaded file does not look like the daemon binary')
        process.exit(1)
    }
    const path = join(tmpdir(), `weft-rmsyncd-${process.pid}`)
    writeFileSync(path, bytes)
    console.log(`ok (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`)
    return path
}

const INSTALL_DIR = '/home/root/weft'
const PAIRED_GENERATOR = '/usr/local/lib/systemd/system-generators/weft-paired'
const firmwareGuardInstalled = `grep -qxF '# weft-sync-mode=weft-only' ${PAIRED_GENERATOR} 2>/dev/null`
const preservePairedInstall = `if grep -qxF '# weft-sync-mode=paired' ${PAIRED_GENERATOR} 2>/dev/null; then
    echo 'This tablet is using paired sync. Use weft setup --weft-only to return to Weft-only sync.' >&2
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
    return { ok: r.status === 0, out: (r.stdout ?? '') + (r.stderr ?? '') }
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

// An older daemon ignores the check flag and would start its normal service.
// Verify the staged binary implements the check before asking it to run.
const firmwarePreflight = (binary: string): string => `check_sync_profile() {
    if ! LC_ALL=C grep -qF -- '--check-dbus-profile' ${binary}; then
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
    configured: boolean, autoReinstall: boolean, stageDir: string,
    release?: { tag: string; commit: string; sha256: string },
): void {
    const receipt = `${INSTALL_DIR}/verified-release`
    const activate = `set -e
${setupActivationLock}
${preservePairedInstall}
${autoReinstall ? `if ${firmwareGuardInstalled}; then
    echo 'The Weft firmware guard is active. Run setup again to use the current mode.' >&2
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
/usr/bin/rm-sync.original` : ''}${configured ? `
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
    if [ "$files_changed" -eq 1 ]; then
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

files_changed=1
rm -f ${INSTALL_DIR}/rmsyncd
mv ${stageDir}/rmsyncd.new ${INSTALL_DIR}/rmsyncd
chmod +x ${INSTALL_DIR}/rmsyncd
rm -f ${INSTALL_DIR}/boot-guard.sh
mv ${stageDir}/boot-guard.sh.new ${INSTALL_DIR}/boot-guard.sh
chmod +x ${INSTALL_DIR}/boot-guard.sh
${configured ? `rm -f ${INSTALL_DIR}/cloud.json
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
    if (flags['weft-only']) {
        if (flags['paired-profile'] !== undefined || flags.release !== undefined ||
            flags.cloud !== undefined || flags.token !== undefined) {
            throw Error('Use --weft-only on its own to restore the existing Weft-only service.')
        }
        await restoreWeftOnly()
        return
    }
    if (flags['paired-profile'] !== undefined) {
        if (flags.cloud !== undefined || flags.token !== undefined) {
            throw Error('Paired setup uses the relay named in its profile.')
        }
        await setupPaired(flags['paired-profile'])
        return
    }
    if (flags.release !== undefined && AUTO_REINSTALL) {
        throw Error('Verified GitHub releases require --no-auto-reinstall for rollback-safe installation.')
    }
    if ((flags.cloud !== undefined || flags.token !== undefined) && (!CLOUD?.trim() || !TOKEN?.trim())) {
        throw Error('Use --cloud URL and --token TOKEN together, or omit both to keep the existing configuration.')
    }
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
    const autoReinstall = AUTO_REINSTALL && (DRY || !ssh(firmwareGuardInstalled).ok)
    const targetArch = isArm32 ? 'armv7' : 'aarch64'
    const release = !DRY && flags.release !== undefined
        ? (await import('./tablet-release')).stageTabletDaemon(targetArch, flags.release)
        : undefined
    const daemonBin = release?.path ?? (DRY ? DAEMON_BIN : await daemonBinary(targetArch))
    if (release) console.log(`  verified GitHub release ${release.tag}`)
    const stageDir = `${INSTALL_DIR}/setup-stage-${crypto.randomUUID()}`
    try {
        setupStep('create private staging dir', ssh(`mkdir -p ${INSTALL_DIR} && mkdir -m 700 ${stageDir}`))
        setupStep('deploy daemon', scp(daemonBin, `${stageDir}/rmsyncd.new`))
        console.log(
            `  config: store-timeout=${STORE_TIMEOUT}ms, auto-reinstall=${autoReinstall ? 'on' : 'off'}, ` +
                `cloud=${CLOUD ? CLOUD : 'unchanged (keeping existing config if present)'}`,
        )
        setupStep('stage boot guard', run(
            [...sshBase(), `umask 077; cat > ${stageDir}/boot-guard.sh.new`], bootGuard(STORE_TIMEOUT),
        ))
        if (CLOUD && TOKEN) {
            setupStep('stage cloud config', run(
                [...sshBase(), `umask 077; cat > ${stageDir}/cloud.json.new`], JSON.stringify({ url: CLOUD, token: TOKEN }),
            ))
        }
        activateSetup(Boolean(CLOUD && TOKEN), autoReinstall, stageDir, release)
    } finally {
        release?.remove()
        const cleanup = ssh(`rm -rf ${stageDir}`)
        if (!cleanup.ok) console.error(`Could not clean up temporary setup files at ${stageDir}.`)
    }
    step('unit parses cleanly', ssh('journalctl -u weft --no-pager | grep -c "Missing" | grep -q "^0$" || systemd-analyze verify /usr/lib/systemd/system/weft.service 2>&1 | head -n 2; echo ok'))
    // no --cloud: keep the existing cloud.json, so re-running setup is a safe redeploy
    const keptUrl = CLOUD
        ? null
        : (() => {
              const raw = ssh(`cat ${INSTALL_DIR}/cloud.json 2>/dev/null`).out.trim()
              try {
                  return raw.startsWith('{') ? ((JSON.parse(raw) as { url?: string }).url ?? null) : null
              } catch {
                  return null
              }
          })()
    console.log(
        CLOUD
            ? `\nWeft installed and started. The tablet will try to sync to ${CLOUD}.\nKeep it awake and connected to Wi-Fi, and open Library in the web app to check.\nNotebook names can appear before their pages and files finish uploading.`
            : keptUrl
              ? `\nDone. Redeployed and kept your existing settings (configured to sync to ${keptUrl}).\nRe-running 'weft setup' any time is safe, it remembers your account and config.`
              : `\nDone, but no cloud is configured yet: the tablet won't sync anywhere.\nRun 'weft setup --cloud <url> --token <chd_...>' (or use the web setup page).`,
    )
}

async function setupPaired(profile: string): Promise<void> {
    const { pairedDirectory, pairedGenerator } = await import('./paired-service')
    const contents = readFileSync(profile, 'utf8')
    const installedRelay = `${INSTALL_DIR}/cloud.json`
    const usesInstalledRelay = JSON.parse(contents)?.relayConfig === installedRelay
    if (!DRY && flags.release === undefined && !existsSync(DAEMON_BIN)) {
        throw Error('Use --release with a paired tablet release or build the Paper Pro daemon with paired-broker.')
    }
    if (!DRY && ssh('uname -m').out.trim() !== 'aarch64') {
        throw Error('This paired setup requires a reachable Paper Pro.')
    }
    const release = !DRY && flags.release !== undefined
        ? (await import('./tablet-release')).stageTabletDaemon('aarch64', flags.release)
        : undefined
    const deployment = `${pairedDirectory}/${crypto.randomUUID()}`
    try {
        const binary = release?.path ?? (DRY ? DAEMON_BIN : await daemonBinary('aarch64'))
        setupStep('create paired service directory', ssh(`set -eu
umask 077
private_install_directory() {
    [ ! -L "$1" ] && [ -d "$1" ] && [ "$(readlink -f "$1")" = "$1" ] || return 1
    [ "$(stat -c %u "$1")" = 0 ] || return 1
    mode=$(stat -c %a "$1")
    [ "$((0$mode & 022))" -eq 0 ]
}
for directory in /home /home/root ${INSTALL_DIR}; do
    private_install_directory "$directory" || { echo 'Unsafe Weft installation directory.' >&2; exit 1; }
done
if [ ! -e ${pairedDirectory} ] && [ ! -L ${pairedDirectory} ]; then mkdir ${pairedDirectory}; fi
private_install_directory ${pairedDirectory} || { echo 'Unsafe paired service directory.' >&2; exit 1; }
${usesInstalledRelay ? `# Legacy installations could leave this pairing file readable.
if [ -f ${installedRelay} ] && [ ! -L ${installedRelay} ] &&
    [ "$(stat -c '%u:%h' ${installedRelay})" = 0:1 ]; then
    chmod 600 ${installedRelay}
fi
` : ''}mkdir ${deployment}
`))
        setupStep('deploy paired daemon', scp(binary, `${deployment}/rmsyncd`))
        setupStep('stage paired profile', run(
            [...sshBase(), `umask 077; cat > ${deployment}/profile.json`], contents,
        ))
        const verify = `${release ? `printf '%s  %s\\n' '${release.sha256}' ${deployment}/rmsyncd | sha256sum -c - >/dev/null` : ':'}
chmod 700 ${deployment}/rmsyncd
if ! LC_ALL=C grep -qF -- '--check-paired-profile' ${deployment}/rmsyncd ||
    [ "$(${deployment}/rmsyncd --check-paired-profile ${deployment}/profile.json)" != weft-paired-profile=v1 ]; then
    echo 'The daemon could not verify the paired profile.' >&2
    exit 1
fi`
        activatePairedService(pairedGenerator(PAIRED_GENERATOR, setupActivationLock, STORE_TIMEOUT, deployment), verify, true)
        console.log('Paired sync is running. Check Weft and the reMarkable app for delivery.')
    } finally {
        release?.remove()
    }
}

async function restoreWeftOnly(): Promise<void> {
    const { pairedGenerator } = await import('./paired-service')
    activatePairedService(pairedGenerator(PAIRED_GENERATOR, setupActivationLock, STORE_TIMEOUT), '', false)
    console.log('Weft-only sync is running. The isolated stock library and its recovery files are still on the tablet.')
}

function activatePairedService(generator: string, verifyProfile: string, paired: boolean): void {
    const nextMode = paired ? 'paired' : 'weft-only'
    const activate = `set -eu
${setupActivationLock}
generator=${PAIRED_GENERATOR}
if [ -L "$generator" ] || { [ -e "$generator" ] && ! grep -qxE '# weft-sync-mode=(paired|weft-only)' "$generator"; }; then
    echo 'An unrelated systemd generator occupies the Weft path.' >&2
    exit 1
fi
if [ '${nextMode}' = weft-only ] && ! grep -qxF '# weft-sync-mode=paired' "$generator" 2>/dev/null; then
    echo 'No paired service is installed.' >&2
    exit 1
fi
test -x ${INSTALL_DIR}/rmsyncd
previous_service=$(systemctl is-active weft.service 2>/dev/null) || :
case "$previous_service" in
    active|inactive|failed) ;;
    *) echo 'Weft service state is changing. Try again once it settles.' >&2; exit 1 ;;
esac
check_stock_mask() {
    case "$(systemctl is-enabled rm-sync.service 2>/dev/null || :)" in
        masked|masked-runtime) ;;
        *) echo 'Stock sync must be masked.' >&2; return 1 ;;
    esac
    test "$(systemctl show -p ActiveState -p MainPID -p ControlPID rm-sync.service | sort)" = "$(printf '%s\\n' ActiveState=inactive ControlPID=0 MainPID=0)"
}
check_stock_mask
active_root=$(/usr/sbin/rootdev --active)
test -n "$active_root"
if [ "$active_root" != "$(/usr/sbin/rootdev --next-boot)" ]; then
    echo 'The next firmware slot is already selected. Finish the firmware transition first.' >&2
    exit 1
fi
${verifyProfile}
mount -o remount,rw / 2>/dev/null || true
mkdir -p /usr/local/lib/systemd/system-generators
stage=$(mktemp -d /usr/local/lib/systemd/.weft-activation.XXXXXX)
attempted=0
published=0
restore() {
    result=$?
    trap - 0
    trap '' HUP INT TERM
    if [ "$result" -ne 0 ] && [ "$attempted" -eq 1 ]; then
        if ! (
            systemctl stop weft.service || exit 1
            if [ "$published" -eq 1 ]; then
                if [ -f "$stage/previous" ]; then mv -f "$stage/previous" "$generator" || exit 1
                else rm -f "$generator" || exit 1
                fi
                sync && systemctl daemon-reload || exit 1
            fi
            if [ "$previous_service" = active ]; then systemctl start weft.service; fi
        ); then
            echo "Could not restore the previous Weft service. Recovery files remain at $stage." >&2
            unlock_setup
            exit "$result"
        fi
    fi
    rm -rf "$stage"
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
attempted=1
systemctl stop weft.service
published=1
mv -f "$stage/next" "$generator"
sync
systemctl daemon-reload
test "$(systemctl show -p FragmentPath --value rm-sync.service)" = /run/systemd/generator.early/rm-sync.service
check_stock_mask
weft_unit=$(systemctl show -p FragmentPath --value weft.service)
${paired ? 'test "$weft_unit" = /run/systemd/generator.early/weft.service' :
    'test "$weft_unit" = /run/systemd/generator.early/weft.service || test "$weft_unit" = /usr/lib/systemd/system/weft.service'}
systemctl show -p Requires --value systemd-reboot.service | grep -qw weft-ota-reboot.service
systemctl show -p After --value systemd-reboot.service | grep -qw weft-ota-reboot.service
systemctl show -p After --value weft-ota-reboot.service | grep -qw rm-apply-ota.service
systemctl show -p ExecCondition --value rm-apply-ota.service | grep -q -- '--permit-ota-switch'
systemctl start weft.service
for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if systemctl is-active --quiet weft.service &&
       ${paired ? '' : 'wget -q -O- http://127.0.0.1:9000/api/health >/dev/null && '}${ownsSyncName('weft')} 2>/dev/null; then exit 0; fi
    sleep 1
done
echo 'Weft did not take ownership of the sync bus.' >&2
exit 1
`
    openMux()
    setupStep('switch tablet sync service', run([...sshBase(), 'sh -s'], activate, 180_000))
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

function doctor(): void {
    console.log(`Doctor for ${HOST}\n`)
    const paired = !DRY && ssh(`grep -qxF '# weft-sync-mode=paired' ${PAIRED_GENERATOR}`).ok
    const checks: [string, string][] = [
        ['ssh reachable', 'echo ok'],
        ['daemon running', 'pidof rmsyncd'],
        ['daemon healthy', paired ? 'systemctl is-active weft.service' : 'wget -q -O- http://127.0.0.1:9000/api/health'],
        ['weft owns sync bus name', ownsSyncName('weft')],
        ['xochitl active', 'systemctl is-active xochitl'],
        ['stock rm-sync masked', 'systemctl is-enabled rm-sync 2>&1 | grep -q masked && echo masked || systemctl is-enabled rm-sync'],
        ['store timeout drop-in', 'grep -q XOCHITL_STORE_TIMEOUT /usr/lib/systemd/system/xochitl.service.d/weft.conf && echo present'],
        // the env must be in the RUNNING xochitl, not just the config
        ['store timeout LIVE in xochitl', 'tr "\\0" "\\n" < /proc/$(pidof xochitl)/environ | grep -q XOCHITL_STORE_TIMEOUT && echo live || (echo "MISSING - restart xochitl"; false)'],
        ['rm-sync.original preserved', 'ls /usr/bin/rm-sync.original'],
        ['no firmware mismatch flag', `[ ! -f ${INSTALL_DIR}/firmware-mismatch ] && echo clean || cat ${INSTALL_DIR}/firmware-mismatch`],
    ]
    let failures = 0
    for (const [label, remote] of checks) {
        const r = ssh(remote)
        console.log(`${r.ok ? '✓' : '✗'} ${label}${r.ok ? '' : `\n    ${r.out.trim().split('\n')[0] ?? ''}`}`)
        if (!r.ok) failures++
    }
    const recovery = paired ? 'See the weft.service journal for the paired service error.' : 'Re-run: weft setup'
    console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed. ${recovery}`)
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
                    echo 'The tablet has an isolated stock library. Reconcile the two libraries before returning to stock sync.' >&2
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
${preservePairedInstall}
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
        console.log('usage: weft <setup [--release tablet-vMAJOR.MINOR.PATCH] [--store-timeout ms] [--no-auto-reinstall] [--experimental-rm2] [--cloud URL --token chd_...]|doctor|uninstall|link|restore-notebook|restore-duplicate> --host root@10.11.99.1 [--password X] [--dry-run]')
        console.log('       weft setup --paired-profile FILE | weft setup --weft-only')
        console.log(`       ${backupUsage} (local USB backup before Developer Mode)`)
        console.log(`       ${captureUsage} (check a held archive locally)`)
        process.exit(command && command !== '--help' && command !== '-h' ? 1 : 0)
}
