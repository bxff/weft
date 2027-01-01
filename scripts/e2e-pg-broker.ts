/** Test-only worker process: one private postmaster, fresh DB per lease. */
import { createInterface } from 'node:readline'
import { testDatabase } from '../apps/cloud/test/postgres'

const databases = new Map<string, Awaited<ReturnType<typeof testDatabase>>>()
let closing = false
async function send(value: object) {
    await new Promise<void>(resolve => process.stdout.write(JSON.stringify(value) + '\n', () => resolve()))
}
async function shutdown() {
    if (closing) return
    closing = true
    const results = await Promise.allSettled([...databases.values()].map(db => db.close()))
    databases.clear()
    if (results.some(result => result.status === 'rejected')) process.exitCode = 1
}
process.once('SIGTERM', () => { void shutdown().finally(() => process.exit()) })
process.once('SIGINT', () => { void shutdown().finally(() => process.exit()) })
try {
    for await (const line of createInterface({ input: process.stdin })) {
        const message = JSON.parse(line) as { id: number; op: string; lease?: string }
        try {
            if (message.op === 'open') {
                if (closing) throw Error('worker is closing')
                const lease = crypto.randomUUID()
                const db = await testDatabase()
                databases.set(lease, db)
                await send({ id: message.id, lease, url: db.url })
            } else if (message.op === 'close') {
                const lease = message.lease ?? ''
                const db = databases.get(lease)
                if (!db) throw Error('unknown test database lease')
                await db.close()
                databases.delete(lease)
                await send({ id: message.id })
            } else if (message.op === 'shutdown') {
                await shutdown()
                if (process.exitCode) throw Error('test database cleanup failed')
                await send({ id: message.id })
                break
            } else throw Error('unknown broker operation')
        } catch (error) {
            await send({ id: message.id, error: error instanceof Error ? error.message : 'test database operation failed' })
        }
    }
} finally {
    await shutdown()
}
