/** Exercise the stripped preview build on localhost; never use a live relay. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { startCloud } from '../apps/cloud/src/server'

const staticDir = resolve(process.argv[2] ?? 'apps/web/build')
for (const name of ['index.html', 'library.html']) assert.ok(existsSync(resolve(staticDir, name)), name)
for (const name of ['_headers', 'service-worker.js', 'service-worker.js.br', 'service-worker.js.gz']) {
    assert.ok(!existsSync(resolve(staticDir, name)), `Unexpected preview file: ${name}`)
}

const password = 'local-preview-smoke'
delete process.env.CLERK_SECRET_KEY
delete process.env.CLOUD_DEV_USER
process.env.HOST = '127.0.0.1'
process.env.WEFT_PASSWORD = password
const dir = mkdtempSync(resolve(tmpdir(), 'weft-preview-'))
const relay = startCloud({ port: 0, db: resolve(dir, 'relay.db'), staticDir })
try {
    const smoke = Bun.spawn(['node', 'scripts/selfhost-smoke.mjs', 'http://127.0.0.1:' + relay.port],
        { stdout: 'inherit', stderr: 'inherit' })
    assert.equal(await smoke.exited, 0)
} finally {
    relay.stop()
    relay.store.close()
    rmSync(dir, { recursive: true, force: true })
}
