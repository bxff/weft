import { testDatabase } from '../apps/cloud/test/postgres'

const port = Number(process.env.WEFT_E2E_PORT || 9100)
for (const key of Object.keys(process.env)) {
    if (key !== 'WEFT_TEST_PG_BIN' && /^(WEFT_|CLERK_|CLOUD_)/.test(key)) delete process.env[key]
}
process.env.HOST = '127.0.0.1'
process.env.WEFT_PASSWORD = 'browser-fixture'
const { startCloud } = await import('../apps/cloud/src/server')
const database = await testDatabase()
const relay = await startCloud({
    port, db: database.url, staticDir: 'apps/web/build',
})
async function close() {
    await relay.stop()
    await database.close()
    process.exit()
}
process.once('SIGTERM', close)
process.once('SIGINT', close)
