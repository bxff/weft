import { expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('paired setup keeps the old exit path open and protects both journal readers', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-paired-upgrade-'))
    const path = (name: string) => join(root, name)
    try {
        const home = 'home/root/weft'
        const journal = home + '/history-' + '1'.repeat(32) + '-' + '2'.repeat(32) + '/directory'
        const target = 'device/target/aarch64-unknown-linux-musl/release'
        const generator = 'usr/local/lib/systemd/system-generators'
        for (const name of ['apps/cli/src', target, generator, journal, 'run']) mkdirSync(path(name), { recursive: true })
        for (const file of ['cli', 'paired-service', 'paired-firmware']) {
            copyFileSync(join(import.meta.dir, '../src/' + file + '.ts'), path('apps/cli/src/' + file + '.ts'))
        }
        for (const name of ['awk', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'grep', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'sed', 'sort', 'tr', 'unlink']) {
            symlinkSync(Bun.which(name)!, path(name))
        }
        const tool = (name: string, script: string) => writeFileSync(path(name), '#!/bin/sh\n' + script + '\n', { mode: 0o755 })
        tool('ssh', `
case "$1" in -fNM|-O) exit 0 ;; esac
for arg do remote=$arg; done
rewrite() {
    sed -e "s|/usr/|$TABLET/usr/|g" -e "s|/home|$TABLET/home|g" -e "s|/run/weft-|$TABLET/run/weft-|g"
}
case "$remote" in
    "uname -m") echo aarch64 ;;
    "sh -s") rewrite | /bin/sh -s ;;
    *) /bin/sh -c "$(printf '%s' "$remote" | rewrite)" ;;
esac`)
        tool('scp', `
for arg do src=$dest; dest=$arg; done
cp "$src" "$TABLET$(printf '%s' "$dest" | cut -d: -f2-)"`)
        tool('readlink', 'echo "$2"')
        tool('stat', 'case "$2" in %u) echo 0 ;; %a) echo 700 ;; %d:%i) echo 1:2 ;; *) exit 1 ;; esac')
        for (const name of ['sync', 'mount', 'sleep']) tool(name, 'exit 0')
        tool('seq', 'echo 1')
        tool('wget', 'echo "{}"')
        tool('dbus-send', 'echo "uint32 111"')
        tool('systemctl', `
case "$*" in
    "is-active weft.service") echo active ;;
    "is-enabled rm-sync.service") echo masked ;;
    "show -p ActiveState "*) printf 'ActiveState=inactive\\nControlPID=0\\nMainPID=0\\n' ;;
    "show -p FragmentPath "*) echo "/run/systemd/generator.early/$5" ;;
    "show --property=MainPID --value weft.service") echo 111 ;;
    "stop weft.service") echo stopped > "$TABLET/stopped" ;;
    "start weft.service") rm -f "$TABLET/stopped" ;;
esac`)
        const daemon = (name: string, modern: boolean) => tool(name + '/rmsyncd', `
case "$1" in
    --check-encrypted-profile) echo weft-encrypted-profile=v1 ;;
    ${modern ? '--check-journal-format) echo weft-journal=v3 ;;' : ''}
    --check-paired-profile)
        test -e "$TABLET/stopped" || exit 78
        printf converted > "$TABLET/${journal}/journal.v3"
        printf captured > "$TABLET/${journal}/saves.v3"
        if [ "$FAULT" = preflight ]; then exit 78; fi
        echo weft-paired-profile=v2 ;;
    *) echo unexpected > "$TABLET/unrecognized"; exit 2 ;;
esac`)
        writeFileSync(path('paired.json'), JSON.stringify({ version: 2, seed: {} }))
        writeFileSync(path(home + '/cloud.json'), '{}')
        writeFileSync(path(journal + '/original'), 'old')
        const service = path(generator + '/weft-paired')
        writeFileSync(service, '# weft-sync-mode=paired\n')
        const setup = (mode: 'exit' | 'preflight' | 'pair') => Bun.spawnSync([
            process.execPath, path('apps/cli/src/cli.ts'), 'setup',
            ...(mode === 'exit' ? ['--weft-only'] : ['--paired-profile', path('paired.json')]),
        ], { env: { PATH: root, TABLET: root, FAULT: mode, RM_SSH_PASS: '' } })
        daemon(home, false)
        const leave = setup('exit')
        expect(leave.exitCode, leave.stderr.toString()).toBe(0)
        expect(readFileSync(service, 'utf8')).toContain('# weft-sync-mode=weft-only')
        for (const installed of [false, true]) {
            daemon(home, installed)
            daemon(target, !installed)
            const result = setup('pair')
            expect(result.exitCode).toBe(1)
            expect(result.stderr.toString()).toContain('weft setup --no-auto-reinstall')
            expect(existsSync(path('unrecognized'))).toBe(false)
            expect(existsSync(path(journal + '/journal.v3'))).toBe(false)
        }
        daemon(target, true)
        const failed = setup('preflight')
        expect(failed.exitCode).toBe(1)
        expect(failed.stderr.toString()).toContain('interrupted journal conversion')
        expect(readFileSync(path(journal + '/original'), 'utf8')).toBe('old')
        expect(existsSync(path(journal + '/journal.v3'))).toBe(false)
        expect(existsSync(path('stopped'))).toBe(false)
        const paired = setup('pair')
        expect(paired.exitCode, paired.stderr.toString()).toBe(0)
        expect(readFileSync(service, 'utf8')).toContain('# weft-sync-mode=paired')
        expect(readFileSync(path(journal + '/saves.v3'), 'utf8')).toBe('captured')
        expect(setup('exit').exitCode).toBe(0)
        expect(readFileSync(path(journal + '/saves.v3'), 'utf8')).toBe('captured')
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}, 20_000)
