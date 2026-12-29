#!/usr/bin/env node
/**
 * weft — installer & doctor for the reMarkable tablet daemon.
 *
 *   weft mac [--read-only] [--no-open]
 *   weft backup --output NEW_FOLDER [--previous BACKUP_FOLDER] | --dry-run
 *   weft restore --before-reset --input BACKUP_FOLDER
 *   weft restore --input BACKUP_FOLDER [--dry-run | --yes] [--to-root]
 *   weft verify-native-capture /absolute/path/to/capture-UUID [--expect-manifest-sha256 SHA256]
 *   weft setup     --host root@10.11.99.1 [--connect SITE | --profile tablet.json] [--password X] [--dry-run]
 *   weft doctor    --host root@10.11.99.1 [--password X]
 *   weft uninstall --host root@10.11.99.1 [--password X]
 *
 * The profile and history live in /home/root/weft. The boot guard
 * checks each firmware update before starting sync.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

async function exitAfterOutput(): Promise<never> {
    await Promise.all([process.stdout, process.stderr].map(stream =>
        new Promise<void>(resolve => stream.write('', () => resolve())),
    ))
    process.exit()
}

const inputArgs = process.argv.slice(2)
if (!inputArgs.length && process.stdin.isTTY && process.stdout.isTTY) {
    const { installerMenu } = await import('./installer-menu')
    const chosen = await installerMenu()
    if (!chosen) await exitAfterOutput()
    else inputArgs.push(...chosen)
}
const [command, ...commandArgs] = inputArgs
if (command === 'mac') {
    try {
        const { runMac } = await import(new URL(import.meta.url.endsWith('.ts') ? './mac.ts' : './mac.js', import.meta.url).href)
        await runMac(commandArgs)
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'Could not open Weft on this Mac.')
        process.exitCode = 1
    }
    await exitAfterOutput()
}
if (command === 'mcp' || command === 'tool') {
    try {
        const { run } = await import(new URL(import.meta.url.endsWith('.ts') ? './mcp.ts' : './mcp.js', import.meta.url).href)
        await run(command, commandArgs)
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'Weft tool failed')
        process.exitCode = 1
    }
    await exitAfterOutput()
}
const captureUsage = 'weft verify-native-capture /absolute/path/to/capture-UUID [--expect-manifest-sha256 SHA256]'
if (command === 'verify-native-capture') {
    try {
        const { values, positionals } = parseArgs({
            args: commandArgs, allowPositionals: true,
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
    await exitAfterOutput()
}

// Stock USB backup takes neither a relay nor SSH options.
const backupUsage = 'weft backup --output NEW_FOLDER [--previous BACKUP_FOLDER] | --dry-run'
if (command === 'backup') {
    try {
        const { values } = parseArgs({
            args: commandArgs,
            options: { output: { type: 'string' }, previous: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
        })
        if (values.help) {
            console.log(backupUsage)
            console.log('  --output NEW_FOLDER  Save native .rmdoc archives and a manifest. A terminal asks before writing.')
            console.log('  --previous FOLDER    Reuse matching disk blocks on a clone-capable drive. Every file is still read from USB.')
            console.log('  --dry-run            List documents and reported sizes without saving files. Add --output to see available space.')
            process.exit(0)
        }
        const { backupLibrary } = await import('./backup')
        const result = await backupLibrary({
            output: values.output,
            previous: values.previous,
            dryRun: values['dry-run'],
            confirm: process.stdin.isTTY && process.stdout.isTTY
                ? () => confirmUsbAction('Back up before enabling Developer Mode? (Recommended)', true) : undefined,
        })
        if (result === 'incomplete' || result === 'blocked') process.exitCode = 1
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'USB backup failed')
        process.exitCode = 1
    }
    await exitAfterOutput()
}
const restoreUsage = 'weft restore --before-reset --input BACKUP_FOLDER\n       weft restore --input BACKUP_FOLDER [--dry-run | --yes] [--to-root]'
if (command === 'restore') {
    let beforeReset = false
    try {
        const { values } = parseArgs({
            args: commandArgs,
            options: {
                input: { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' },
                'to-root': { type: 'boolean' }, 'before-reset': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
            },
        })
        if (values.help) {
            console.log(`Usage: ${restoreUsage}`)
            console.log('  --before-reset  Check every visible document and folder against this backup without uploading.')
            console.log('  --dry-run  Verify the entire backup and check tablet destinations without importing.')
            console.log('  --yes      Import without a terminal prompt. Keep the tablet awake and close the USB browser tab first.')
            console.log('  --to-root  Import all documents into My files without preserving their folders.')
            process.exit(0)
        }
        beforeReset = !!values['before-reset']
        if (beforeReset && (values.yes || values['dry-run'] || values['to-root'])) throw Error(`Usage: ${restoreUsage}`)
        if (!values.input || (values['dry-run'] && values.yes)) throw Error(`Usage: ${restoreUsage}`)
        if (!beforeReset && !values['dry-run'] && !values.yes && !(process.stdin.isTTY && process.stdout.isTTY)) {
            throw Error('Use --yes to import outside a terminal, or --dry-run to check the backup and tablet.')
        }
        const { restoreUsbBackup } = await import('./usb-restore')
        await restoreUsbBackup({
            input: values.input,
            toRoot: values['to-root'],
            beforeReset,
            dryRun: values['dry-run'],
            confirm: values.yes ? async () => true : () => confirmUsbAction('Import into the connected tablet? Close the USB browser tab first.', false),
        })
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'USB restore failed')
        if (beforeReset) console.error('Do not reset the tablet. Keep the original files and the backup.')
        process.exitCode = 1
    }
    await exitAfterOutput()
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
            args: commandArgs,
            options: {
                host: { type: 'string' },
                password: { type: 'string' },
                cloud: { type: 'string' },
                token: { type: 'string' },
                profile: { type: 'string' },
                connect: { type: 'string' },
                companion: { type: 'string' },
                release: { type: 'string' },
                'store-timeout': { type: 'string' },
                'dry-run': { type: 'boolean' },
                'no-auto-reinstall': { type: 'boolean' },
                'experimental-rm2': { type: 'boolean' },
                'paired-profile': { type: 'string' },
                'update-paired': { type: 'boolean' },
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
    if (flags.companion !== undefined) {
        const file = resolve(flags.companion)
        if (!lstatSync(file).isFile()) throw Error('Choose a built rmsyncd file.')
        return file
    }
    const target = arch === 'armv7' ? 'armv7-unknown-linux-musleabihf' : 'aarch64-unknown-linux-musl'
    const local = join(REPO_ROOT, `device/target/${target}/release/rmsyncd`)
    if (DRY || existsSync(local)) return local
    throw Error('Build the tablet companion from source. You can supply it with --companion /path/to/rmsyncd.')
}

function tabletProfile(path: string): string {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1 << 20) throw Error('Invalid tablet profile.')
    return checkedProfile(readFileSync(path, 'utf8'))
}

function checkedProfile(data: string): string {
    try {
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
const tabletState = 'cloud-state.json cloud-state.json.corrupt recovery-v1 initial-asset-installs-v1 initial-page-installs-v1 document-reloads-v1'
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
        '-o', flags.connect ? 'ControlPersist=720' : 'ControlPersist=120',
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

// An older daemon ignores the check flag and would start its normal service.
// Match an emitted receipt. The compiler can inline a flag comparison
// without keeping the flag itself as a string in the executable.
const supports = (binary: string, text: string) =>
    `LC_ALL=C tr '\\000' '\\n' < ${binary} | LC_ALL=C grep -qF -- '${text}'`

// The previous journal reader also advertises encrypted-profile=v1.
const incompatibleJournal = (binary: string) =>
    `! ${supports(binary, 'weft-journal=v3')} ||
       ! format=$(${binary} --check-journal-format) ||
       [ "$format" != weft-journal=v3 ]`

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
    log "encrypted sync paused"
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
# Yield to the editor when CPU or storage is busy.
CPUWeight=25
IOWeight=25
Restart=always
RestartPreventExitStatus=78
RestartSec=3

[Install]
WantedBy=multi-user.target
`

// The installer and pairing switch share one activation lock.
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

const stopWeft = `weft_stopped() {
    state=$(systemctl show -p ActiveState -p ControlPID -p MainPID weft.service) || return 1
    test "$(printf '%s\\n' "$state" | sort)" = "$(printf 'ActiveState=inactive\\nControlPID=0\\nMainPID=0')"
}
stop_weft() {
    systemctl stop weft.service && weft_stopped
}`

// The new daemon can convert the root journal before it claims D-Bus.
// The old reader rejects v3 files. While both writers are stopped, note
// which roots can be rolled back without moving any prior history.
const setupJournals = `journal_guard=''
journals_ready=0
${stopWeft}
visit_journals() {
    for tree in ${histories}; do
        label=\${tree##*/history-}
        case "$label" in *[!a-f0-9-]*) continue ;; esac
        for dir in "$tree" "$tree/directory"; do
            marker="$journal_guard/before/$label"
            saved="$journal_guard/saved/$label"
            # Never follow a directory symlink, including a dangling one.
            if [ -L "$dir" ] || [ ! -d "$dir" ]; then
                if [ "$1" = before ] && { [ -e "$dir" ] || [ -L "$dir" ]; }; then
                    : > "$marker" || return 1
                elif [ "$1" = restore ] && [ -s "$marker" ]; then
                    return 1
                fi
                break
            fi
            identity=$(stat -c '%d:%i' "$dir") && test -n "$identity" || return 1
            if [ "$1" = before ]; then
                printf '%s\\n' "$identity" > "$marker" || return 1
                for item in "$dir/journal.v3" "$dir/saves.v3" "$dir"/object-*; do
                    if [ -e "$item" ] || [ -L "$item" ]; then
                        # Mixed and interrupted v3 journals stay in place.
                        : > "$marker.v3" || return 1
                        break
                    fi
                done
            elif [ ! -f "$marker" ]; then
                # A fresh attempt may already contain a full root journal.
                mkdir -p "$journal_guard/saved" && mv "$dir" "$saved" || return 1
                break
            else
                original=$(cat "$marker") && test "$identity" = "$original" || return 1
                if [ ! -f "$marker.v3" ]; then
                    for item in "$dir/journal.v3" "$dir/saves.v3" "$dir"/object-${'?'.repeat(64)}; do
                        if [ ! -f "$item" ] || [ -L "$item" ]; then continue; fi
                        case "$item" in
                            */object-*) case "\${item##*/object-}" in *[!a-f0-9]*) continue ;; esac ;;
                        esac
                        mkdir -p "$saved" && mv "$item" "$saved/" || return 1
                    done
                fi
            fi
            label="$label-directory"
        done
    done
}
remember_journals() {
    journal_guard=$(mktemp -d "${INSTALL_DIR}/setup-history.XXXXXX")
    mkdir "$journal_guard/before"
    visit_journals before
    journals_ready=1
}
restore_journals() {
    if [ "$journals_ready" = 1 ]; then visit_journals restore || return 1; fi
}
finish_journals() {
    if [ -n "$journal_guard" ]; then
        rm -rf "$journal_guard/before"
        if [ -d "$journal_guard/saved" ]; then
            echo "The interrupted journal conversion is preserved in $journal_guard." >&2
        else
            rmdir "$journal_guard" || :
        fi
    fi
}`

// Parse the entire activation, including its final health checks, before
// stopping a service. EOF on an SSH stream can otherwise look like success.
function activationScript(script: string) {
    return "trap 'exit 1' 0\n{\n" + script + "}\n"
}

type VerifiedRelease = { tag: string; commit: string; sha256: string }

const releaseFloor = (receipt: string, release: VerifiedRelease) => `if [ -e "${receipt}" ] || [ -L "${receipt}" ]; then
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
    ' "${receipt}"; then
        echo 'Verified release is older, replaced, or the installed release receipt is invalid.' >&2
        exit 1
    fi
fi`

/** Activate either setup mode in one remote operation; a failure restores the old install. */
function activateSetup(
    config: string | undefined, autoReinstall: boolean, stageDir: string,
    release?: VerifiedRelease,
): void {
    const receipt = `${INSTALL_DIR}/verified-release`
    const incoming = `${stageDir}/cloud.json.new`
    const installed = `${INSTALL_DIR}/cloud.json`
    const binary = `${stageDir}/rmsyncd.new`
    const digest = config && createHash('sha256').update(config).digest('hex')
    const activate = `set -e
${setupActivationLock}
${setupJournals}
${requireWeftOnly}
${encryptedState}
${autoReinstall ? `if [ -e ${PAIRED_GENERATOR} ]; then
    echo 'Run setup with --no-auto-reinstall. The tablet already has a firmware guard.' >&2
    exit 1
fi` : ''}
${release ? `printf '%s  %s\n' '${release.sha256}' '${stageDir}/rmsyncd.new' | sha256sum -c - >/dev/null
${releaseFloor(receipt, release)}` : ''}
chmod +x ${stageDir}/rmsyncd.new
${firmwarePreflight(`${stageDir}/rmsyncd.new`)}
check_sync_profile
${digest ? `printf '%s  %s\\n' '${digest}' '${incoming}' | sha256sum -c - >/dev/null` : ''}
if [ "$encrypted" = 0 ] && [ "${config ? 1 : 0}" = 0 ]; then
    echo 'Use setup --profile tablet.json. Existing installations need the original encrypted profile.' >&2
    exit 1
fi
if ! ${supports(binary, 'weft-encrypted-profile=v1')}; then
    echo 'This build cannot install an encrypted tablet profile.' >&2
    exit 1
fi
if ${incompatibleJournal(binary)}; then
    echo 'This companion cannot use the current journal format. Rebuild it from the same checkout as the installer or select a current tablet release.' >&2
    exit 1
fi
set -- ${config ? incoming : installed}
if [ -e ${installed} ] || [ -L ${installed} ]; then
    set -- "$@" --cloud-config ${installed}
else
    for state in ${tabletState}; do
        if [ "$encrypted" = 1 ] || [ -e "${INSTALL_DIR}/$state" ] || [ -L "${INSTALL_DIR}/$state" ]; then
            echo 'Restore the original profile for this tablet history.' >&2
            exit 1
        fi
    done
fi
result=$(${binary} --check-encrypted-profile "$@")
test "$result" = weft-encrypted-profile=v1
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
activated=0
rollback() {
    result=$?
    trap - 0
    trap '' HUP INT TERM
    if [ "$activated" -eq 1 ] && [ "$result" -eq 0 ]; then
        finish_journals
        rm -rf "$backup"
        unlock_setup
        return
    fi
    if [ "$result" -eq 0 ]; then result=1; fi
    set +e
    failed=0
    if [ "$weft_attempted" -eq 1 ] && { ! stop_weft || ! restore_journals; }; then
        echo "Could not safely restore the previous service. Backups remain at $backup and $journal_guard." >&2
        unlock_setup
        exit "$result"
    fi
    finish_journals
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

if [ "$weft_active" != inactive ]; then
    weft_attempted=1
    stop_weft
fi
remember_journals
files_changed=1
test ! -d ${INSTALL_DIR}/rmsyncd
mv -f ${stageDir}/rmsyncd.new ${INSTALL_DIR}/rmsyncd
chmod +x ${INSTALL_DIR}/rmsyncd
test ! -d ${INSTALL_DIR}/boot-guard.sh
mv -f ${stageDir}/boot-guard.sh.new ${INSTALL_DIR}/boot-guard.sh
chmod +x ${INSTALL_DIR}/boot-guard.sh
${config ? `test ! -d ${INSTALL_DIR}/cloud.json
mv -f ${stageDir}/cloud.json.new ${INSTALL_DIR}/cloud.json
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
# On an upgrade the directory must authenticate before health is available.
attempt=0
until systemctl is-active --quiet weft.service &&
    wget -q -T 2 -O- http://127.0.0.1:9000/api/health; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 30 ]; then echo 'Weft did not become ready.' >&2; exit 1; fi
    sleep 1
done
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
` : ''}activated=1
`
    setupStep('activate setup', run([...sshBase(), 'sh -s'], activationScript(activate), 300_000))
}

function setupStep(label: string, result: { ok: boolean; out: string }): void {
    console.log(`${result.ok ? '✓' : '✗'} ${label}`)
    if (!result.ok) throw Error(result.out.trim() || label + ' failed')
}

// ----- commands -----

async function setup(): Promise<void> {
    if (flags['update-paired']) return updatePaired()
    const profile = flags['paired-profile']
    if (flags.profile !== undefined && (profile !== undefined || flags['weft-only'])) {
        throw Error('Use --profile on its own to set up an encrypted tablet.')
    }
    if (profile !== undefined || flags['weft-only']) {
        if (flags['experimental-rm2']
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
    let config = flags.profile !== undefined ? tabletProfile(flags.profile) : undefined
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
                `it has not been verified on this hardware yet. Setup checks compatibility\n` +
                `before switching services. If a firmware update breaks compatibility,\n` +
                `Weft pauses sync. To proceed, re-run with --experimental-rm2.\n` +
                `Nothing was installed or changed.`,
        )
        process.exit(1)
    }
    // A browser connection creates a new writer. Check before issuing a
    // credential, then validate the identity again under the activation lock.
    if (flags.connect !== undefined && !DRY) {
        setupStep('check for a retained tablet profile', ssh(`set -e
${encryptedState}
for state in cloud.json ${tabletState}; do
    if [ "$encrypted" = 1 ] || [ -e "${INSTALL_DIR}/$state" ] || [ -L "${INSTALL_DIR}/$state" ]; then
        echo 'This tablet has Weft state. Repeat your setup command without --connect, keeping any --release TAG --no-auto-reinstall or --companion PATH options. If the profile is missing, restore the original tablet profile first.' >&2
        exit 1
    fi
done`))
    }
    const targetArch = isArm32 ? 'armv7' : 'aarch64'
    const release = !DRY && flags.release !== undefined
        ? await (await import('./tablet-release')).stageTabletDaemon(targetArch, flags.release)
        : undefined
    const daemonBin = release?.path ?? daemonBinary(targetArch)
    if (release) console.log(`  verified GitHub release ${release.tag}`)
    const stageDir = `${INSTALL_DIR}/setup-stage-${crypto.randomUUID()}`
    try {
        if (flags.connect !== undefined) {
            const { connectTablet } = await import('./connect-tablet')
            config = await connectTablet(flags.connect, DRY, checkedProfile)
        }
        setupStep('create private staging dir', ssh(`mkdir -p ${INSTALL_DIR} && mkdir -m 700 ${stageDir}`))
        setupStep('deploy daemon', scp(daemonBin, `${stageDir}/rmsyncd.new`))
        console.log(
            `  config: store-timeout=${STORE_TIMEOUT}ms, auto-reinstall=${AUTO_REINSTALL ? 'on' : 'off'}, ` +
                `cloud=${config || flags.connect ? 'encrypted' : 'unchanged'}`,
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

const privateDirectory = `private_dir() {
    [ -d "$1" ] && [ "$(readlink -f "$1")" = "$1" ] &&
        [ "$(stat -c %u "$1")" = 0 ] && [ "$((0$(stat -c %a "$1") & 022))" -eq 0 ]
}`

const stockExcluded = `stock_excluded() {
    case "$(systemctl is-enabled rm-sync.service 2>/dev/null || :)" in masked|masked-runtime) ;; *) return 1 ;; esac
    test "$(systemctl show -p ActiveState -p MainPID -p ControlPID rm-sync.service | sort)" = "$(printf '%s\\n' ActiveState=inactive ControlPID=0 MainPID=0)"
}`

const pairedHealthy = `systemctl is-active --quiet weft.service &&
       wget -q -T 2 -O /dev/null http://127.0.0.1:9000/api/health &&
       ${ownsSyncName('weft')} 2>/dev/null`

async function updatePaired(): Promise<void> {
    const { activePairing } = await import('./paired-service')
    const { stageTabletDaemon, checkTabletReleaseTag } = await import('./tablet-release')
    const tag = flags.release!
    checkTabletReleaseTag(tag)
    if (DRY) {
        console.log(`Would verify ${tag} and update the active paired companion. Pairing and save delay stay on the tablet.`)
        return
    }
    const probe = ssh('uname -m')
    if (!probe.ok || probe.out.trim() !== 'aarch64') throw Error('Paired sync requires a reachable Paper Pro.')
    const installed = `${privateDirectory}
${stockExcluded}
${activePairing(PAIRED_GENERATOR, INSTALL_DIR + '/cloud.json')}
${ownsSyncName('weft')} 2>/dev/null`
    // Nothing from a profile or a daemon's diagnostics crosses the SSH channel.
    const probeScript = activationScript(`set -eu\n${installed}\ntrap - 0\n`)
    if (!run([...sshBase(), 'sh -s'], probeScript).ok) throw Error('Could not verify one active paired Weft installation.')
    const release = await stageTabletDaemon('aarch64', tag)
    const stage = `${INSTALL_DIR}/setup-stage-${crypto.randomUUID()}`
    const binary = `${stage}/rmsyncd.new`
    let created = false
    try {
        console.log(`  verified GitHub release ${release.tag}`)
        setupStep('create private staging dir', ssh(`set -eu\n${privateDirectory}\nprivate_dir ${INSTALL_DIR}\nmkdir -m 700 ${stage}`))
        created = true
        setupStep('stage paired daemon', scp(release.path, binary))
        const activate = `set -eu
umask 077
${setupActivationLock}
${setupJournals}
${installed}
private_dir ${stage}
safe_file ${binary}
staged_device=$(stat -c %d ${stage})
deployed_device=$(stat -c %d "$deployment")
test "$staged_device" = "$deployed_device"
receipt="$deployment/verified-release"
for floor in ${INSTALL_DIR}/verified-release "$receipt"; do
    if [ -e "$floor" ] || [ -L "$floor" ]; then safe_file "$floor"; fi
    ${releaseFloor('$floor', release)}
done
if [ -f "$receipt" ]; then
    installed_hash=$(awk '{ print $3 }' "$receipt")
    printf '%s  %s\\n' "$installed_hash" "$daemon" | sha256sum -c - >/dev/null
fi
verified() {
    printf '%s  %s\\n' '${release.sha256}' "$1" | sha256sum -c - >/dev/null
}
verified ${binary}
chmod 700 ${binary}
${firmwarePreflight(binary)}
check_sync_profile
test "$profile" = weft-dbus-profile=current
if ${incompatibleJournal(binary)}; then exit 1; fi
${supports(binary, 'weft-encrypted-profile=v1')}
${supports(binary, 'weft-paired-profile=v2')}
${supports(binary, 'weft-installed-pairing=v2')}
for reader in "$daemon" ${INSTALL_DIR}/rmsyncd; do
    safe_file "$reader"
    ${supports('"$reader"', 'weft-journal=v3')}
done
result=$(${binary} --check-encrypted-profile "$config" 2>/dev/null)
test "$result" = weft-encrypted-profile=v1
settings=$(sha256sum "$unit" "$generator" "$pair" "$config")
unchanged() {
    paired_files && stock_excluded &&
        [ "$(sha256sum "$unit" "$generator" "$pair" "$config")" = "$settings" ]
}
ready() {
    for attempt in $(seq 1 20); do
        if ${pairedHealthy} && paired_process; then return 0; fi
        sleep 1
    done
    return 1
}
# Keep rollback files separate from the disposable transfer directory.
backup=$(mktemp -d "$deployment/.weft-update.XXXXXX")
stopping=0
published=0
restore() {
    status=$?
    trap - 0
    trap '' HUP INT TERM
    if [ "$status" -ne 0 ] && [ "$stopping" = 1 ]; then
        if ! (
            stop_weft && restore_journals || exit 1
            if [ "$published" = 1 ]; then
                mv -f "$backup/rmsyncd" "$daemon" || exit 1
                if [ -f "$backup/receipt" ]; then mv -f "$backup/receipt" "$receipt" || exit 1
                else rm -f "$receipt" || exit 1
                fi
                sync || exit 1
            fi
            unchanged && systemctl start weft.service && ready
        ); then
            echo 'Paired rollback incomplete.' >&2
            unlock_setup
            exit 1
        fi
        echo 'Previous paired service restored.' >&2
    fi
    finish_journals
    rm -f "$backup/rmsyncd" "$backup/receipt"
    rmdir "$backup"
    unlock_setup
    exit "$status"
}
trap restore 0
trap 'exit 1' HUP INT TERM
cp -p "$daemon" "$backup/rmsyncd"
if [ -f "$receipt" ]; then cp -p "$receipt" "$backup/receipt"; fi
printf '%s %s %s\\n' '${release.tag}' '${release.commit}' '${release.sha256}' > ${stage}/receipt.new
sync
unchanged
paired_process
stopping=1
stop_weft
remember_journals
# The enrollment check can contact the relay. Only use the local receipt check.
result=$(${binary} --check-installed-pairing "$pair" --cloud-config "$config" 2>/dev/null)
test "$result" = weft-installed-pairing=v2
unchanged
cmp -s "$daemon" "$backup/rmsyncd"
verified ${binary}
published=1
mv -f ${binary} "$daemon"
mv -f ${stage}/receipt.new "$receipt"
sync
verified "$daemon"
systemctl start weft.service
ready
unchanged
verified "$daemon"
`
        const result = run([...sshBase(), 'sh -s'], activationScript(activate), 300_000)
        const failure = result.out.includes('Paired rollback incomplete.')
            ? 'Paired rollback incomplete. Check the service and the .weft-update backup in the paired deployment.'
            : result.out.includes('Previous paired service restored.')
                ? 'Update failed. The previous paired service was restored.'
                : 'Could not verify paired activation. Check the installation and release before retrying.'
        setupStep('update paired companion', { ok: result.ok, out: failure })
    } finally {
        release.remove()
        if (created && !ssh(`rm -f ${binary} ${stage}/receipt.new && rmdir ${stage}`).ok) {
            console.error('Could not clean up the temporary release files.')
        }
    }
    checkHistory()
    console.log('Paired companion updated. The existing profiles and save delay were kept.')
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
        throw Error('Use the paired tablet profile for this installation.')
    }
    if (!DRY && ssh('uname -m').out.trim() !== 'aarch64') {
        throw Error('Paired sync requires a reachable Paper Pro.')
    }
    if (!DRY && flags.release === undefined && !existsSync(DAEMON_BIN)) {
        throw Error('Build the Paper Pro daemon locally or use --release with a paired tablet release.')
    }
    const release = !DRY && flags.release !== undefined
        ? await (await import('./tablet-release')).stageTabletDaemon('aarch64', flags.release)
        : undefined
    const deployment = `${pairedDirectory}/${crypto.randomUUID()}`
    try {
        setupStep('create private paired deployment', ssh(`set -eu
umask 077
${privateDirectory}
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
${setupJournals}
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
if ! ${supports(INSTALL_DIR + '/rmsyncd', 'weft-paired-profile=v2')} ||
    [ "$(${INSTALL_DIR}/rmsyncd --check-encrypted-profile ${INSTALL_DIR}/cloud.json)" != weft-encrypted-profile=v1 ]; then
    echo 'Update the Weft-only companion and its encrypted profile before switching sync modes.' >&2
    exit 1
fi
if [ ! -f "$generator" ]; then test -s /usr/lib/systemd/system/weft.service; fi
systemctl is-active --quiet xochitl.service
previous=$(systemctl is-active weft.service 2>/dev/null) || :
case "$previous" in active|inactive|failed) ;; *) exit 1 ;; esac
${stockExcluded}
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
for binary in ${INSTALL_DIR}/rmsyncd ${paired.deployment}/rmsyncd; do
    if ${incompatibleJournal('"$binary"')}; then
        echo 'Both companions must use the current journal format. If already paired, run weft setup --weft-only first. Update the installed companion with weft setup --no-auto-reinstall using the same current build or release, then retry paired setup.' >&2
        exit 1
    fi
done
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
            stop_weft && restore_journals || exit 1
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
    finish_journals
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
stop_weft
remember_journals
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
    if ${pairedHealthy}; then exit 0; fi
    sleep 1
done
echo 'Weft did not become ready. Check the weft.service journal.' >&2
exit 1
`
    openMux()
    setupStep(paired ? 'start paired sync' : 'restore Weft-only sync', run([...sshBase(), 'sh -s'], activationScript(activate), 300_000))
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
    let state
    try { state = JSON.parse(result) }
    catch { return }
    const pending = state?.historyPending
    const oversized = state?.sourceOversized
    if (Number.isSafeInteger(oversized) && oversized > 0) {
        console.log(`${oversized} ${oversized === 1 ? 'file exceeds' : 'files exceed'} the 128 MiB limit for PDFs and EPUBs.`)
        console.log('Weft can’t save new edits to these files. Back up the originals and annotations separately.')
    }
    if (state?.uploadPaused === 'quota') console.log('Uploads paused. Your Weft storage is full.')
    if (state?.uploadPaused === 'capacity') console.log('Uploads paused. The Weft server is out of space.')
    const held = state?.mergePending
    if (Number.isSafeInteger(held) && held > 0) {
        console.log(`Edits are waiting to merge in ${held} ${held === 1 ? 'notebook' : 'notebooks'}.`)
    }
    const paired = state?.pairedPending
    if (state?.stockScanPending === true) console.log('Weft couldn’t finish checking the reMarkable copy.')
    else if (Number.isSafeInteger(paired) && paired > 0) {
        console.log(`${paired} reMarkable ${paired === 1 ? 'copy is' : 'copies are'} still pending. Keep both libraries until they match.`)
    }
    const registrations = state?.registrationPending
    if (Number.isSafeInteger(registrations) && registrations > 0) {
        console.log(registrations === 1
            ? '1 notebook is waiting for validation before its first upload.'
            : `${registrations} notebooks are waiting for validation before their first upload.`)
        console.log('Missing images can delay registration. Keep the original files until the upload completes.')
        if (pending === 0) return
    }
    if (pending === undefined || pending !== null && (!Number.isSafeInteger(pending) || pending < 0)) return
    if (pending === 0) return console.log('Offline history is ready for registered notebooks.')
    console.log(pending === null ? 'Checking the library.' :
        `Offline history is pending for ${pending} ${pending === 1 ? 'notebook' : 'notebooks'}.`)
    if (pending === null || pending !== oversized) console.log('Stay connected and check again with weft doctor.')
}

function doctor(): void {
    console.log(`Doctor for ${HOST}\n`)
    const checks: [string, string][] = [
        ['ssh reachable', 'echo ok'],
        ['daemon running', 'pidof rmsyncd'],
        ['daemon healthy', health],
        ['weft owns sync bus name', ownsSyncName('weft')],
        ['xochitl active', 'systemctl is-active xochitl'],
        ['stock rm-sync masked', `mask=$(systemctl is-enabled rm-sync 2>&1) || :
            case "$mask" in masked|masked-runtime) ;; *) echo "$mask"; exit 1 ;; esac`],
        ['store timeout drop-in', 'systemctl cat xochitl.service | grep -q XOCHITL_STORE_TIMEOUT'],
        // the env must be in the RUNNING xochitl, not just the config
        ['store timeout LIVE in xochitl', 'tr "\\0" "\\n" < /proc/$(pidof xochitl)/environ | grep -q XOCHITL_STORE_TIMEOUT && echo live || (echo "MISSING - restart xochitl"; false)'],
        ['reMarkable sync executable installed', 'test -x /usr/bin/rm-sync'],
        ['no firmware mismatch flag', `if [ -f ${INSTALL_DIR}/firmware-mismatch ]; then cat ${INSTALL_DIR}/firmware-mismatch; exit 1; fi`],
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
                stopWeft,
                `if ! weft_stopped && ! stop_weft; then
                    echo 'Could not verify that Weft stopped. Stock sync was left untouched. Check weft.service, then retry uninstall.' >&2
                    exit 1
                fi`,
                // A firmware update may already have staged an enabled unit
                // on the other slot. Make its persistent ExecCondition skip
                // startup until an explicit setup restores the real guard.
                `if [ -e ${INSTALL_DIR}/boot-guard.sh ] || [ -L ${INSTALL_DIR}/boot-guard.sh ]; then
                    test ! -d ${INSTALL_DIR}/boot-guard.sh
                    guard=$(mktemp ${INSTALL_DIR}/.uninstall-guard.XXXXXX)
                    printf '#!/bin/sh\\n# Weft uninstalled\\nexit 1\\n' > "$guard"
                    chmod 700 "$guard"
                    mv -f "$guard" ${INSTALL_DIR}/boot-guard.sh
                fi`,
                'mount -o remount,rw / 2>/dev/null || true',
                `if [ -e /usr/lib/systemd/system/weft.service ] || [ -e /etc/systemd/system/weft.service ]; then
                    systemctl disable weft.service
                fi`,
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
    if (!DRY) {
        console.log(`\nDaemon removed. Stock sync is running. Native notebooks remain on the tablet.`)
        console.log(`Keep ${INSTALL_DIR}. It contains your profile, history, unsent changes and any verified release receipt.`)
        console.log('To reconnect, repeat setup without --connect. Keep any --release TAG --no-auto-reinstall or --companion PATH options.')
    }
}

if (flags['update-paired'] && (command !== 'setup' || !flags.release || AUTO_REINSTALL ||
    Object.keys(flags).some(k => !['update-paired', 'release', 'no-auto-reinstall', 'dry-run', 'host', 'password'].includes(k)))) {
    console.error('Use weft setup --update-paired --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall.')
    process.exit(1)
}
if (flags.companion !== undefined && (command !== 'setup' || flags.release !== undefined || flags['paired-profile'] !== undefined || flags['weft-only'])) {
    console.error('Use --companion only with setup and a locally built tablet companion.')
    process.exit(1)
}
if (flags.connect !== undefined && (command !== 'setup' || flags.profile !== undefined || flags['paired-profile'] !== undefined || flags['weft-only'])) {
    console.error('Use setup --connect SITE on its own for a new or reset tablet.')
    process.exit(1)
}
if (flags.profile !== undefined && command !== 'setup') {
    console.error('Use weft setup --profile tablet.json.')
    process.exit(1)
}

if (command === 'link' || flags.token !== undefined || flags.cloud !== undefined) {
    console.error('Use weft setup --profile tablet.json. Get the profile from Add tablet.')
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
    default:
        console.log('usage: weft <setup [--connect SITE | --profile tablet.json] [--companion PATH | --release tablet-vMAJOR.MINOR.PATCH] [--store-timeout ms] [--no-auto-reinstall] [--experimental-rm2]|doctor|uninstall> --host root@10.11.99.1 [--password X] [--dry-run]')
        console.log('       weft setup --paired-profile PROFILE | weft setup --weft-only')
        console.log('       weft setup --update-paired --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall')
        console.log(`       ${backupUsage} (local USB backup before Developer Mode)`)
        console.log(`       ${restoreUsage} (import a stock USB backup)`)
        console.log(`       ${captureUsage} (check a held archive locally)`)
        console.log('       weft mac [--read-only] [--no-open] (open the reMarkable desktop library on this Mac)')
        console.log('       weft mcp [--write] | weft tool [--write] [name]')
        process.exit(command && command !== '--help' && command !== '-h' ? 1 : 0)
}
