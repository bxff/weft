import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pen, PenColor, RmDocument, crdtId } from '../../../packages/rm-format/src/index'
import { limitPairedState, syncClosedPage } from '../src/paired-sync'

const doc = '11111111-1111-4111-8111-111111111111'
const page = '22222222-2222-4222-8222-222222222222'
const author = '33333333-3333-4333-8333-333333333333'
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function edit(bytes: Uint8Array, x: number) {
    const native = RmDocument.parse(bytes)
    native.appendLine({
        kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK,
        thicknessScale: 2, startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
        points: [{ x, y: 100, speed: 0, width: 12, direction: 0, pressure: 120 }],
    }, { authorUuid: author })
    return native.serialize()
}

test('never re-sends a possibly lost PUT after the stock predecessor changes', async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'paired-sync-recovery-')))
    const base = RmDocument.empty(author).serialize()
    const first = edit(base, 10)
    const newer = edit(base, 20)
    const heads = { stock: base, cloud: base, authority: 'old' }
    const writes: string[] = []
    const options = {
        state: join(scratch, 'state'), scope: 'fixture', doc, page, enroll: false,
        ports: {
            async readStock() {
                return { bytes: heads.stock, hash: hash(heads.stock), replica: 'fixture', catalog: 'fixture' }
            },
            async readCloud() {
                const digest = hash(heads.cloud)
                return { bytes: heads.cloud, hash: digest, etag: digest, revision: digest, authority: heads.authority }
            },
            async writeCloud(_intent: unknown, bytes: Uint8Array) {
                writes.push(hash(bytes))
                if (writes.length === 1) throw Error('upload may have been lost')
                heads.cloud = bytes
            },
            async installStock() { throw Error('local publication is unexpected') },
        },
    }
    try {
        await syncClosedPage({ ...options, enroll: true })
        heads.stock = first
        await expect(syncClosedPage(options)).rejects.toThrow('upload may have been lost')
        heads.stock = newer
        await expect(syncClosedPage(options)).resolves.toEqual({
            status: 'held', reason: 'Tablet changed while a prior relay write may still arrive',
        })
        expect(writes).toEqual([hash(first)])
        expect(heads.cloud).toEqual(base)
        expect(heads.stock).toEqual(newer)

        // Equal heads on a different relay instance do not prove that the
        // old instance stopped accepting the original request.
        heads.stock = base
        heads.authority = 'replacement'
        await expect(syncClosedPage({ ...options, enroll: true })).rejects.toThrow('relay write is still pending')
        expect(writes).toEqual([hash(first)])

        // The first request later lands. Native undo must remain held after
        // the pending attempt is archived, including across another process.
        heads.authority = 'old'
        heads.cloud = first
        await expect(syncClosedPage(options)).resolves.toMatchObject({ status: 'held' })
        await expect(syncClosedPage(options)).resolves.toMatchObject({ status: 'held' })
        expect(heads.stock).toEqual(base)
        expect(writes).toEqual([hash(first)])
        heads.cloud = base
        await expect(syncClosedPage({ ...options, enroll: true })).resolves.toMatchObject({ status: 'enrolled' })
        await expect(syncClosedPage(options)).resolves.toMatchObject({ status: 'current' })
    } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('finishes an interrupted exchange when both current heads already contain the target', async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'paired-sync-recovery-')))
    const base = RmDocument.empty(author).serialize()
    const target = edit(base, 10)
    let stock = base
    let cloud = base
    let installAttempts = 0
    const options = {
        state: join(scratch, 'state'), scope: 'fixture', doc, page, enroll: false,
        ports: {
            async readStock() {
                return { bytes: stock, hash: hash(stock), replica: 'fixture', catalog: 'fixture' }
            },
            async readCloud() {
                const digest = hash(cloud)
                return { bytes: cloud, hash: digest, etag: digest, revision: digest, authority: 'fixture' }
            },
            async writeCloud() { throw Error('relay publication is unexpected') },
            async installStock() {
                installAttempts++
                throw Error('native install did not acknowledge')
            },
        },
    }
    try {
        await syncClosedPage({ ...options, enroll: true })
        cloud = target
        await expect(syncClosedPage(options)).rejects.toThrow('native install did not acknowledge')
        stock = target
        await expect(syncClosedPage(options)).resolves.toEqual({ status: 'exchanged', sha256: hash(target) })
        expect(installAttempts).toBe(1)
    } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('SQLite refuses growth past the configured page cap and retains previous versions', () => {
    const db = new Database(':memory:')
    try {
        db.exec("CREATE TABLE bytes(body BLOB); INSERT INTO bytes VALUES(x'010203')")
        limitPairedState(db, 64 * 1024)
        expect(() => db.exec('INSERT INTO bytes VALUES(zeroblob(262144))')).toThrow()
        expect(db.query('SELECT hex(body) AS digest FROM bytes').all()).toEqual([{ digest: '010203' }])
        expect(() => limitPairedState(db, 4096)).toThrow('Paired page journal is at capacity')
    } finally { db.close() }
})
