/** Test-only Bun subprocess. An optional worker lease is a fresh private database. */
import { stat } from 'node:fs/promises'
import { checkPostgres, postgres } from '../apps/cloud/src/postgres'
import { startCloud } from '../apps/cloud/src/server'
import { testDatabase } from '../apps/cloud/test/postgres'

async function leasedDatabase(value: string) {
    const url = new URL(value)
    const host = url.searchParams.get('host') ?? ''
    if (url.protocol !== 'postgres:' || url.hostname !== 'localhost' || url.port || url.password ||
        url.username !== 'weft_trial' || !/^\/test_[a-f0-9]{32}$/.test(url.pathname) ||
        !/^\/tmp\/weft-pg-[^/]+$/.test(host) || [...url.searchParams.keys()].join(',') !== 'host' ||
        typeof process.getuid !== 'function') throw Error('invalid private test database lease')
    const dir = await stat(host)
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw Error('test database lease is not private')
    const sql = postgres(value)
    try { await checkPostgres(sql) } finally { await sql.close({ timeout: 1 }) }
    // Parent worker broker drops this database after the relay exits.
    return { url: value, close: async () => {} }
}
const database = process.env.WEFT_TEST_RELAY_DATABASE
    ? await leasedDatabase(process.env.WEFT_TEST_RELAY_DATABASE) : await testDatabase()
const [port, staticDir] = process.argv.slice(2)
const cloud = await startCloud({ port: Number(port), db: database.url, ...(staticDir ? { staticDir } : {}) })
async function stop() {
    await cloud.stop()
    await database.close()
    process.exit(0)
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
