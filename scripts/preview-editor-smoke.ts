/** Exercise the stripped preview build on localhost; never use a live relay. */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { testDatabase } from '../apps/cloud/test/postgres'
import { resolve } from 'node:path'
import { startCloud } from '../apps/cloud/src/server'

const staticDir = resolve(process.argv[2] ?? 'apps/web/build')
for (const name of ['index.html', 'library.html']) assert.ok(existsSync(resolve(staticDir, name)), name)
for (const name of ['_headers', 'service-worker.js', 'service-worker.js.br', 'service-worker.js.gz']) {
    assert.ok(!existsSync(resolve(staticDir, name)), `Unexpected preview file: ${name}`)
}

const password = 'local-preview-smoke'
for (const name of Object.keys(process.env)) {
    if (name !== 'WEFT_TEST_PG_BIN' && /^(WEFT_|CLERK_|CLOUD_)/.test(name)) delete process.env[name]
}
process.env.HOST = '127.0.0.1'
process.env.WEFT_PASSWORD = password
await using database = await testDatabase()
const relay = await startCloud({ port: 0, db: database.url, staticDir })
try {
    const smoke = Bun.spawn(['node', 'scripts/selfhost-smoke.mjs', 'http://127.0.0.1:' + relay.port],
        { stdout: 'inherit', stderr: 'inherit', env: { ...process.env, WEFT_PASSWORD: password } })
    assert.equal(await smoke.exited, 0)
} finally {
    await relay.stop()
}
