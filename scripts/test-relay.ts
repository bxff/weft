/** Bun subprocess for Playwright workers. Every relay owns a private cluster. */
import { startCloud } from '../apps/cloud/src/server'
import { testDatabase } from '../apps/cloud/test/postgres'

const database = await testDatabase()
const [port, staticDir] = process.argv.slice(2)
const cloud = await startCloud({ port: Number(port), db: database.url, ...(staticDir ? { staticDir } : {}) })
async function stop() {
    await cloud.stop()
    await database.close()
    process.exit(0)
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
