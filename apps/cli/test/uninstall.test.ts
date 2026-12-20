import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const scenario of ['paired', 'stop fails', 'lingering writer', 'lingering control', 'unknown state', 'start fails', 'wrong owner', 'removed', 'ready']) {
    test(`uninstall restarts the editor only with working stock sync (${scenario})`, () => {
        const dir = mkdtempSync(join(tmpdir(), 'weft-uninstall-'))
        try {
            if (scenario === 'paired') {
                const generators = join(dir, 'usr/local/lib/systemd/system-generators')
                mkdirSync(generators, { recursive: true })
                writeFileSync(join(generators, 'weft-paired'), '# weft-sync-mode=weft-only')
            }
            // Execute the generated remote command with a closed set of mock commands.
            const mock = (name: string, body: string) =>
                writeFileSync(join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 })
            mock('ssh', `case "$1" in -fNM|-O) exit 0;; esac
for arg do remote=$arg; done
remote=$(printf '%s' "$remote" | /usr/bin/sed -e "s|/home/root|$MOCK_BIN/home/root|g" -e "s|/usr/|$MOCK_BIN/usr/|g" -e "s|/etc/|$MOCK_BIN/etc/|g")
PATH="$MOCK_BIN" /bin/sh -c "$remote"`)
            for (const name of ['mount', 'rm', 'sleep', 'mkdir', 'rmdir']) mock(name, 'exit 0')
            mock('systemctl', `echo "$*" >> "$MOCK_BIN/calls"
case "$*" in
    'stop weft.service')
        [ "$SCENARIO" != 'stop fails' ] || exit 1
        : > "$MOCK_BIN/stopped" ;;
    'show -p ActiveState -p ControlPID -p MainPID weft.service')
        [ "$SCENARIO" != 'unknown state' ] || exit 1
        state=inactive main=0 control=0
        if [ "$SCENARIO" != removed ] && [ ! -e "$MOCK_BIN/stopped" ]; then state=active; main=831; fi
        if [ "$SCENARIO" = 'lingering writer' ]; then main=831; fi
        if [ "$SCENARIO" = 'lingering control' ]; then control=832; fi
        printf 'ActiveState=%s\\nMainPID=%s\\nControlPID=%s\\n' "$state" "$main" "$control" ;;
    'start rm-sync.service') [ "$SCENARIO" != 'start fails' ] ;;
    'show --property=MainPID --value rm-sync.service') echo 742 ;;
    *) exit 0 ;;
esac`)
            mock('dbus-send', `if [ "$SCENARIO" = "wrong owner" ]; then echo '  uint32 91'; else echo '  uint32 742'; fi`)
            // The two PID checks use sed and sort.
            mock('sort', 'exec /usr/bin/sort "$@"')
            mock('sed', 'exec /usr/bin/sed "$@"')
            const result = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'uninstall', '--host', 'fixture.invalid'], {
                env: { ...process.env, RM_SSH_PASS: '', PATH: dir + ':' + process.env.PATH, MOCK_BIN: dir, SCENARIO: scenario },
            })
            if (scenario === 'paired') {
                expect(result.exitCode).toBe(1)
                expect(result.stderr.toString()).toContain('separate stock library')
                expect(existsSync(join(dir, 'calls'))).toBe(false)
                return
            }
            const ready = scenario === 'ready' || scenario === 'removed'
            const calls = readFileSync(join(dir, 'calls'), 'utf8')
            expect(calls.includes('stop weft.service')).toBe(scenario !== 'removed')
            expect(calls.includes('unmask rm-sync.service')).toBe(ready || scenario === 'start fails' || scenario === 'wrong owner')
            expect(calls.includes('restart xochitl')).toBe(ready)
            expect(result.exitCode === 0).toBe(ready)
            expect(result.stdout.toString().includes('Daemon removed')).toBe(ready)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
}
