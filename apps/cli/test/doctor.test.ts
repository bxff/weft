import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('doctor fails and shows the reason when the firmware guard left a marker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-doctor-'))
    try {
        writeFileSync(join(dir, 'systemctl'), '#!/bin/sh\necho "$STOCK_STATE"\n[ "$STOCK_STATE" = enabled ]', { mode: 0o755 })
        writeFileSync(join(dir, 'ssh'), `#!/bin/sh
for arg do remote=$arg; done
case "$remote" in
    *api/health*) echo '{"historyPending":0,"pairedPending":16}' ;;
    *is-enabled*rm-sync*) /bin/sh -c "$remote" ;;
    *firmware-mismatch*) cd "$MOCK_BIN" && printf '%s\\n' "$remote" | sed 's|/home/root/weft/|./|g' | /bin/sh ;;
esac`, { mode: 0o755 })
        const run = (STOCK_STATE = 'masked') => Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'doctor', '--host', 'fixture.invalid'], {
            env: { ...process.env, RM_SSH_PASS: '', PATH: dir + ':' + process.env.PATH, MOCK_BIN: dir, STOCK_STATE },
        })
        const healthy = run()
        expect(healthy.exitCode).toBe(0)
        expect(healthy.stdout.toString()).toContain('16 reMarkable copies are still pending')
        expect(healthy.stdout.toString()).toContain('Offline history is ready')
        expect(run('masked-runtime').exitCode).toBe(0)
        const enabled = run('enabled')
        expect(enabled.exitCode).toBe(1)
        expect(enabled.stdout.toString()).toContain('✗ stock rm-sync masked')
        const reason = 'unrecognized stock sync D-Bus interface'
        writeFileSync(join(dir, 'firmware-mismatch'), reason)
        const result = run()
        expect(result.exitCode).toBe(1)
        expect(result.stdout.toString()).toContain(reason)
        expect(result.stdout.toString()).not.toContain('Service checks passed.')
    } finally { rmSync(dir, { recursive: true, force: true }) }
})
