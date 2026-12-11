import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const scenario of ['start fails', 'wrong owner', 'ready']) {
    test(`uninstall restarts the editor only with working stock sync (${scenario})`, () => {
        const dir = mkdtempSync(join(tmpdir(), 'weft-uninstall-'))
        try {
            // Execute the generated remote command with a closed set of mock commands.
            const mock = (name: string, body: string) =>
                writeFileSync(join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 })
            mock('ssh', `case "$1" in -fNM|-O) exit 0;; esac
for arg do remote=$arg; done
remote=$(printf '%s' "$remote" | /usr/bin/sed "s|/run/weft-setup-activation|$MOCK_BIN/setup-activation|g")
PATH="$MOCK_BIN" /bin/sh -c "$remote"`)
            mock('mkdir', 'exec /bin/mkdir "$@"')
            mock('rmdir', 'exec /bin/rmdir "$@"')
            for (const name of ['mount', 'rm', 'sleep']) mock(name, 'exit 0')
            mock('systemctl', `echo "$*" >> "$MOCK_BIN/calls"
case "$1" in
    start) [ "$SCENARIO" != 'start fails' ] ;;
    show) echo 742 ;;
    *) exit 0 ;;
esac`)
            mock('dbus-send', `if [ "$SCENARIO" = "wrong owner" ]; then echo '  uint32 91'; else echo '  uint32 742'; fi`)
            // The PID lookup uses sed; no other host command is available to the remote script.
            mock('sed', 'exec /usr/bin/sed "$@"')
            const result = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'uninstall', '--host', 'fixture.invalid'], {
                env: { ...process.env, RM_SSH_PASS: '', PATH: dir + ':' + process.env.PATH, MOCK_BIN: dir, SCENARIO: scenario },
            })
            const ready = scenario === 'ready'
            expect(readFileSync(join(dir, 'calls'), 'utf8').includes('restart xochitl')).toBe(ready)
            expect(result.exitCode === 0).toBe(ready)
            expect(result.stdout.toString().includes('Daemon removed')).toBe(ready)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
}
