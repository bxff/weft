import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('doctor fails and shows the reason when the firmware guard left a marker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-doctor-'))
    try {
        // Run just the marker check in the fixture. The other checks pass.
        writeFileSync(join(dir, 'ssh'), `#!/bin/sh
for arg do remote=$arg; done
case "$remote" in
    *firmware-mismatch*) cd "$MOCK_BIN" && printf '%s\\n' "$remote" | sed 's|/home/root/weft/|./|g' | /bin/sh ;;
esac`, { mode: 0o755 })
        const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'doctor', '--host', 'fixture.invalid'], {
            env: { ...process.env, RM_SSH_PASS: '', PATH: dir + ':' + process.env.PATH, MOCK_BIN: dir },
        })
        expect(run().exitCode).toBe(0)
        const reason = 'unrecognized stock sync D-Bus interface'
        writeFileSync(join(dir, 'firmware-mismatch'), reason)
        const result = run()
        expect(result.exitCode).toBe(1)
        expect(result.stdout.toString()).toContain(reason)
        expect(result.stdout.toString()).not.toContain('Service checks passed.')
    } finally { rmSync(dir, { recursive: true, force: true }) }
})
