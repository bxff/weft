import { expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.each([
    [false, 'unsupported'],
    [true, 'unsupported'],
    [true, 'no-check'],
    [true, 'no-receipt'],
])('setup verifies the staged D-Bus contract before taking over (existing=%s, profile=%s)', (existing, mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-firmware-'))
    try {
        for (const path of [
            'apps/cli/src', 'device/target/aarch64-unknown-linux-musl/release',
            'usr/bin', 'usr/lib/systemd/system', 'home/root/weft', 'run',
        ]) {
            mkdirSync(join(dir, path), { recursive: true })
        }
        const cli = join(dir, 'apps/cli/src/cli.ts')
        copyFileSync(join(import.meta.dir, '../src/cli.ts'), cli)
        writeFileSync(join(dir, 'device/target/aarch64-unknown-linux-musl/release/rmsyncd'), '')
        writeFileSync(join(dir, 'usr/bin/rm-sync'), 'unsupported stock binary')
        writeFileSync(join(dir, 'usr/bin/rm-sync.original'), 'previous stock binary')
        const oldUnit = join(dir, 'usr/lib/systemd/system/weft.service')
        if (existing) writeFileSync(oldUnit, 'ExecStartPre=/home/root/weft/boot-guard.sh\n')
        const mock = (name: string, script: string) =>
            writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        mock('systemctl', 'printf "%s\\n" "$*" >> "$TABLET/mutations"; exit 1')
        mock('mount', 'printf "%s\\n" "$*" >> "$TABLET/mutations"; exit 1')
        mock('scp', `
for arg do target=$arg; done
target=$(printf '%s' "$target" | cut -d: -f2-)
if [ "$PROFILE" = no-check ]; then
    printf '#!/bin/sh\\ntouch "$TABLET/unexpected-launch"\\n' > "$TABLET$target"
else
    cat > "$TABLET$target" <<'DAEMON'
#!/bin/sh
test "$1" = --check-dbus-profile || exit 2
printf '%s\\n' "$1" >> "$TABLET/preflight"
test "$PROFILE" = no-receipt && exit 0
# weft-dbus-profile=current
echo "FIRMWARE MISMATCH: unrecognized stock sync D-Bus interface" >&2
exit 1
DAEMON
fi
`)
        mock('ssh', `
case "$1" in -fNM|-O) exit 0 ;; esac
for arg do remote=$arg; done
rewrite() {
    sed -e "s|/usr/|$TABLET/usr/|g" -e "s|/etc/|$TABLET/etc/|g" -e "s|/home/root/|$TABLET/home/root/|g" -e "s|/run/weft-setup-activation|$TABLET/run/weft-setup-activation|g"
}
case "$remote" in
    "uname -m"*) printf 'aarch64\\nfuture-build\\n'; exit 0 ;;
    "sh -s") rewrite | /bin/sh -s; exit $? ;;
esac
/bin/sh -c "$(printf '%s' "$remote" | rewrite)"
`)
        const run = Bun.spawnSync([
            process.execPath, cli, 'setup', ...(existing ? ['--no-auto-reinstall'] : []),
        ], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TABLET: dir, PROFILE: mode, RM_SSH_PASS: '' } })
        expect(run.exitCode).toBe(1)
        expect(run.stderr.toString()).toContain('FIRMWARE MISMATCH')
        if (mode === 'no-check') expect(existsSync(join(dir, 'preflight'))).toBe(false)
        else expect(readFileSync(join(dir, 'preflight'), 'utf8')).toBe('--check-dbus-profile\n')
        expect(existsSync(join(dir, 'unexpected-launch'))).toBe(false)
        expect(existsSync(join(dir, 'mutations'))).toBe(false)
        expect(readdirSync(join(dir, 'home/root/weft'))).toEqual([])
        expect(readFileSync(join(dir, 'usr/bin/rm-sync.original'), 'utf8')).toBe('previous stock binary')
        if (existing) {
            expect(readFileSync(oldUnit, 'utf8')).toBe('ExecStartPre=/home/root/weft/boot-guard.sh\n')
        }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
