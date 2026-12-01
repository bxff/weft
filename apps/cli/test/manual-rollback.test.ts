import { expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.each(['success', 'mask', 'stop', 'restart', 'health', 'upgrade', 'xochitl', 'wrong-owner', 'delayed-owner', 'auto-success', 'auto-health', 'auto-upgrade-health', 'auto-xochitl', 'auto-no-config-health', 'auto-config-stage', 'auto-activation-busy', 'auto-flock-busy', 'auto-stale-activation', 'auto-runtime-mask-health', 'auto-missing-owner'])('setup activates or restores the previous tablet state on failure (%s)', failure => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-manual-rollback-'))
    const path = (name: string) => join(dir, name)
    try {
        for (const name of [
            'apps/cli/src', 'device/target/aarch64-unknown-linux-musl/release',
            'usr/bin', 'usr/lib/systemd/system/multi-user.target.wants',
            'usr/lib/systemd/system/xochitl.service.d', 'home/root/weft', 'run',
        ]) mkdirSync(path(name), { recursive: true })
        const cli = path('apps/cli/src/cli.ts')
        copyFileSync(join(import.meta.dir, '../src/cli.ts'), cli)
        writeFileSync(path('device/target/aarch64-unknown-linux-musl/release/rmsyncd'), '')
        writeFileSync(path('usr/bin/rm-sync'), 'stock binary fixture')
        writeFileSync(path('home/root/weft/cloud.json'), 'original config')
        writeFileSync(path('home/root/weft/rmsyncd'), 'original daemon')
        writeFileSync(path('usr/lib/systemd/system/weft.service'), 'original unit')
        writeFileSync(path('usr/lib/systemd/system/xochitl.service.d/weft.conf'), 'original drop-in')
        symlinkSync('/previous/weft.service', path('usr/lib/systemd/system/multi-user.target.wants/weft.service'))
        const auto = failure.startsWith('auto-')
        const upgrade = failure === 'upgrade' || failure === 'auto-upgrade-health'
        if (auto) {
            if (upgrade) writeFileSync(path('usr/bin/rm-sync.original'), 'older preserved stock copy')
            writeFileSync(path('home/root/weft/boot-guard.sh'), 'original boot guard')
            writeFileSync(path('home/root/weft/install-service.sh'), 'original legacy script')
            writeFileSync(path('home/root/weft/firmware-mismatch'), 'original mismatch marker')
        }
        const runtimeMask = failure === 'auto-runtime-mask-health'
        writeFileSync(path(runtimeMask ? 'stock-mask-runtime' : upgrade ? 'stock-mask' : 'stock-active'), '')
        const fallbackBusy = failure === 'auto-activation-busy'
        const flockBusy = failure === 'auto-flock-busy'
        const staleActivation = failure === 'auto-stale-activation'
        if (fallbackBusy) mkdirSync(path('run/weft-setup-activation.busy'))
        if (staleActivation) {
            mkdirSync(path('home/root/weft/setup-activation.lock'))
            writeFileSync(path('run/weft-setup-activation.lock'), '')
        }
        // Restrict the fake tablet's tools so a host flock does not hide the fallback path.
        for (const tool of ['cat', 'chmod', 'cp', 'cut', 'grep', 'head', 'ln', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'sed', 'touch', 'tr']) {
            symlinkSync(Bun.which(tool)!, path(tool))
        }
        const mock = (name: string, script: string) =>
            writeFileSync(path(name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        if (flockBusy || staleActivation) {
            mock('flock', 'test "$*" = "-n 9" && test -f /dev/fd/9 && test "$FAILURE" != auto-flock-busy')
        }
        mock('journalctl', 'exit 0')
        mock('sleep', 'exit 0')
        mock('mount', 'printf "%s\\n" "$*" >> "$TABLET/mount.log"')
        mock('wget', 'case "$FAILURE" in *health) exit 1 ;; *) exit 0 ;; esac')
        mock('dbus-send', `
printf 'probe\\n' >> "$TABLET/dbus.log"
case "$FAILURE" in
    wrong-owner) echo '  uint32 222'; exit 0 ;;
    auto-missing-owner) exit 1 ;;
    delayed-owner) [ "$(cat "$TABLET/dbus.log")" != probe ] || exit 1 ;;
esac
echo '  uint32 111'
`)
        mock('scp', `
for arg do target=$arg; done
target=$(printf '%s' "$target" | cut -d: -f2-)
cat > "$TABLET$target" <<'DAEMON'
#!/bin/sh
test "$1" = --check-dbus-profile || exit 2
if [ -e "$TABLET/incompatible" ]; then
    echo 'FIRMWARE MISMATCH: unrecognized stock sync D-Bus interface' >&2
    exit 78
fi
echo weft-dbus-profile=current
DAEMON
`)
        mock('ssh', `
case "$1" in -fNM|-O) exit 0 ;; esac
for arg do remote=$arg; done
rewrite() {
    sed -e "s|/usr/|$TABLET/usr/|g" -e "s|/etc/|$TABLET/etc/|g" -e "s|/home/root/|$TABLET/home/root/|g" -e "s|/run/weft-setup-activation|$TABLET/run/weft-setup-activation|g"
}
case "$remote" in
    "uname -m"*) echo aarch64; exit 0 ;;
    "sh -s") rewrite | /bin/sh -s; exit $? ;;
    *cloud.json.new*) if [ "$FAILURE" = auto-config-stage ]; then exit 1; fi ;;

esac
/bin/sh -c "$(printf '%s' "$remote" | rewrite)"
`)
        mock('systemctl', `
printf '%s\\n' "$*" >> "$TABLET/systemctl.log"
case "$*" in
    "show --property=MainPID --value weft.service") echo 111 ;;
    "is-enabled rm-sync.service"|"is-enabled rm-sync")
        if [ -f "$TABLET/stock-mask" ]; then echo masked; exit 1; fi
        if [ -f "$TABLET/stock-mask-runtime" ]; then echo masked-runtime; exit 1; fi
        if { [ "$FAILURE" = upgrade ] || [ "$FAILURE" = auto-upgrade-health ]; }; then echo masked; exit 1; fi
        echo enabled ;;
    "is-active rm-sync.service")
        if [ -f "$TABLET/stock-mask-runtime" ]; then echo inactive; exit 3; fi
        if { [ "$FAILURE" = upgrade ] || [ "$FAILURE" = auto-upgrade-health ]; }; then echo inactive; exit 3; fi
        echo active ;;
    "is-active xochitl.service") echo active ;;
    "is-active weft.service")
        if { [ "$FAILURE" = upgrade ] || [ "$FAILURE" = auto-upgrade-health ]; }; then echo active; else echo inactive; exit 3; fi ;;
    "mask rm-sync.service"|"mask rm-sync")
        touch "$TABLET/stock-mask"
        test "$FAILURE" != mask ;;
    "unmask rm-sync.service") rm -f "$TABLET/stock-mask" ;;
    "unmask --runtime rm-sync.service") rm -f "$TABLET/stock-mask-runtime" ;;
    "stop rm-sync.service"|"stop rm-sync")
        rm -f "$TABLET/stock-active"
        test "$FAILURE" != stop ;;
    "start rm-sync.service"|"start --no-block rm-sync.service") touch "$TABLET/stock-active" ;;
    "restart weft.service")
        { test -f "$TABLET/stock-mask" || test -f "$TABLET/stock-mask-runtime"; } && test ! -f "$TABLET/stock-active" || exit 1
        test "$FAILURE" != restart && test "$FAILURE" != upgrade || exit 1
        guard() {
            sed -e "s|/usr/|$TABLET/usr/|g" -e "s|/etc/|$TABLET/etc/|g" -e "s|/home/root/|$TABLET/home/root/|g" "$TABLET/home/root/weft/boot-guard.sh" | /bin/sh -s -- "$@"
        }
        guard || exit 1
        case "$FAILURE" in
            auto*) guard --repair ;;
        esac ;;
    "restart xochitl") case "$FAILURE" in *xochitl) exit 1 ;; esac ;;
esac
`)
        const run = Bun.spawnSync([
            process.execPath, cli, 'setup',
            ...(auto ? [] : ['--no-auto-reinstall']),
            ...(failure === 'auto-no-config-health' ? [] : ['--cloud', 'https://relay.example', '--token', 'sample']),
        ], {
            env: { ...process.env, PATH: dir, TABLET: dir, FAILURE: failure, RM_SSH_PASS: '' },
        })
        const calls = existsSync(path('systemctl.log')) ? readFileSync(path('systemctl.log'), 'utf8') : ''
        if (failure === 'success' || failure === 'auto-success' || failure === 'delayed-owner' || staleActivation) {
            expect(run.exitCode, run.stderr.toString()).toBe(0)
            expect(existsSync(path('stock-mask'))).toBe(true)
            expect(existsSync(path('stock-active'))).toBe(false)
            expect(calls).toContain('restart xochitl')
            const unit = readFileSync(path('usr/lib/systemd/system/weft.service'), 'utf8')
            expect(unit).toContain(`ExecCondition=${path('home/root/weft/boot-guard.sh')}`)
            expect(unit.includes(`ExecStartPre=${path('home/root/weft/boot-guard.sh')} --repair`)).toBe(auto)
            expect(readFileSync(path('home/root/weft/boot-guard.sh'), 'utf8')).toContain('weft-guard')
            expect(existsSync(path('usr/bin/rm-sync.original'))).toBe(auto)
            expect(readFileSync(path('home/root/weft/rmsyncd'), 'utf8')).toContain('weft-dbus-profile=current')
            expect(JSON.parse(readFileSync(path('home/root/weft/cloud.json'), 'utf8')).token).toBe('sample')
            const mountCalls = readFileSync(path('mount.log'), 'utf8')
            writeFileSync(path('incompatible'), '')
            const restart = Bun.spawnSync([path('systemctl'), 'restart', 'weft.service'], {
                env: { ...process.env, PATH: dir, TABLET: dir, FAILURE: failure },
            })
            expect(restart.exitCode).toBe(1)
            expect(existsSync(path('stock-mask'))).toBe(false)
            expect(existsSync(path('stock-active'))).toBe(true)
            expect(readFileSync(path('mount.log'), 'utf8')).toBe(mountCalls)
            expect(readFileSync(path('home/root/weft/firmware-mismatch'), 'utf8')).toContain('unrecognized stock sync D-Bus interface')
        } else {
            expect(run.exitCode).toBe(1)
            expect(existsSync(path('stock-mask'))).toBe(upgrade)
            expect(existsSync(path('stock-active'))).toBe(!upgrade && !runtimeMask)
            expect(existsSync(path('stock-mask-runtime'))).toBe(runtimeMask)
            if (upgrade) {
                expect(calls).toContain('start weft.service\n')
                expect(calls).not.toContain('unmask rm-sync.service')
            }
            if (failure.endsWith('xochitl')) expect(calls).toContain('start xochitl.service')
            else expect(calls).not.toContain('restart xochitl')
            if (auto) {
                expect(readFileSync(path('home/root/weft/boot-guard.sh'), 'utf8')).toBe('original boot guard')
                expect(readFileSync(path('home/root/weft/firmware-mismatch'), 'utf8')).toBe('original mismatch marker')
                expect(readFileSync(path('home/root/weft/install-service.sh'), 'utf8')).toBe('original legacy script')
                if (upgrade) expect(readFileSync(path('usr/bin/rm-sync.original'), 'utf8')).toBe('older preserved stock copy')
                else expect(existsSync(path('usr/bin/rm-sync.original'))).toBe(false)
            }
            expect(readFileSync(path('home/root/weft/cloud.json'), 'utf8')).toBe('original config')
            expect(readFileSync(path('home/root/weft/rmsyncd'), 'utf8')).toBe('original daemon')
            expect(readFileSync(path('usr/lib/systemd/system/weft.service'), 'utf8')).toBe('original unit')
            expect(readFileSync(path('usr/lib/systemd/system/xochitl.service.d/weft.conf'), 'utf8')).toBe('original drop-in')
            expect(readlinkSync(path('usr/lib/systemd/system/multi-user.target.wants/weft.service'))).toBe('/previous/weft.service')
        }
        expect(readdirSync(path('home/root/weft')).filter(name => name.startsWith('setup-stage-'))).toEqual([])
        expect(existsSync(path('home/root/weft/setup-activation.lock'))).toBe(staleActivation)
        expect(existsSync(path('run/weft-setup-activation.busy'))).toBe(fallbackBusy)
        if (failure === 'auto-config-stage' || fallbackBusy || flockBusy) expect(calls).toBe('')
        if (fallbackBusy) expect(run.stderr.toString()).toContain('restart the tablet if setup was interrupted')
        if (flockBusy) expect(run.stderr.toString()).toContain('another setup may be in progress')
        if (failure === 'delayed-owner') expect(readFileSync(path('dbus.log'), 'utf8')).toBe('probe\nprobe\n')
        if (failure === 'wrong-owner' || failure === 'auto-missing-owner') {
            expect(run.stderr.toString()).toContain('Weft did not claim the sync bus name')
            expect(readFileSync(path('dbus.log'), 'utf8')).toBe('probe\n'.repeat(5))
        }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}, 15000)
