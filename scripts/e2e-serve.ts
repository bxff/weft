import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'weft-browser-'))
const port = Number(process.env.WEFT_E2E_PORT || 9100)
for (const key of Object.keys(process.env)) {
    if (/^(WEFT_|CLERK_|CLOUD_)/.test(key)) delete process.env[key]
}
process.env.HOST = '127.0.0.1'
process.env.WEFT_PASSWORD = 'browser-fixture'
const { startCloud } = await import('../apps/cloud/src/server')
const relay = startCloud({
    port, db: join(dir, 'relay.db'), staticDir: 'apps/web/build',
})
function close() {
    relay.stop()
    relay.store.close()
    rmSync(dir, { recursive: true, force: true })
    process.exit()
}
process.once('SIGTERM', close)
process.once('SIGINT', close)
