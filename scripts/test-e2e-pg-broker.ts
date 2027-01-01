/** Explicit real-process fixture qualification (run with Node 22+). */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startTestDatabaseBroker } from '../e2e/pg-broker.ts'
import { startTestRelay } from '../e2e/test-relay.ts'

const broker = startTestDatabaseBroker()
const bin = process.env.WEFT_TEST_PG_CLIENT_BIN || process.env.WEFT_TEST_PG_BIN || ''
const sql = (url: string, query: string) => execFileSync(join(bin, 'psql'), [
    '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', url, '-c', query,
], { encoding: 'utf8' }).trim()
let socket = ''
try {
    const first = await broker.allocate()
    const firstUrl = new URL(first.url)
    socket = firstUrl.searchParams.get('host')!
    const db1 = firstUrl.pathname.slice(1)
    try {
        sql(first.url, 'CREATE TABLE broker_private_sentinel (value integer)')
        assert.equal(sql(first.url, "SELECT to_regclass('broker_private_sentinel')"), 'broker_private_sentinel')
    } finally { await first.close() }
    const second = await broker.allocate()
    const secondUrl = new URL(second.url)
    try {
        assert.equal(secondUrl.searchParams.get('host'), socket)
        assert.notEqual(secondUrl.pathname, firstUrl.pathname)
        assert.equal(sql(second.url, "SELECT to_regclass('broker_private_sentinel')"), '')
        assert.equal(sql(second.url, `SELECT count(*) FROM pg_database WHERE datname='${db1}'`), '0')
        const relay = await startTestRelay({ WEFT_PASSWORD: 'browser-fixture' }, { databaseUrl: second.url })
        try {
            assert.equal((await fetch(relay.origin + '/api/health')).status, 200)
        } finally { await relay.stopAndWait() }
    } finally { await second.close() }
    // Invalid lease addresses are rejected before making any connection.
    await assert.rejects(startTestRelay({}, { databaseUrl: 'postgres://wrong@localhost/not-a-private-lease' }))
    await assert.rejects(startTestRelay({}, { databaseUrl: first.url }))
    const third = await broker.allocate()
    assert.notEqual(new URL(third.url).pathname, secondUrl.pathname)
    // Intentionally leave this lease for broker teardown.
} finally {
    await broker.close()
    for (let i = 0; socket && existsSync(socket) && i < 50; i++) await sleep(200)
    assert.ok(!socket || !existsSync(socket), 'private postmaster/socket directory leaked')
}
console.log('browser database broker lease isolation, real relay and forgotten lease cleanup passed')
