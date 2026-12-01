import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { Pen, PenColor, RmDocument, crdtId } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { diffToOps, encodeOp, encodeSnapshot } from '@weft/sync-engine'
import { opStorageColumn, readStoredOp, rewriteOpStorage } from '../src/op-storage'
import { startCloud } from '../src/server'
import { CloudStore } from '../src/store'

const KEY = ['op-storage-fixture', 'fixture-doc', 'fixture-page'] as const
const AUTHOR = 'aaaaaaaa-0000-4000-a000-000000000037'
const AUTH = { authorization: `Bearer dev:${KEY[0]}` }
const text = (value: string) => new TextEncoder().encode(value)

function inkFixtures() {
    const drawing = RmDocument.empty(AUTHOR)
    const base = drawing.serialize()
    let previous = base
    const edit = (offset: number) => {
        drawing.appendLine({
            kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
            startingLength: 0, moveId: null, timestamp: crdtId(0, 1),
            points: polylineToPoints(Array.from({ length: 500 }, (_, i) => ({
                x: i / 3, y: offset + Math.sin(i / 15) * 7,
            })), { width: 20 }),
        }, { authorUuid: AUTHOR })
        const current = drawing.serialize()
        const ops = diffToOps(previous, current).ops.map(encodeOp)
        previous = current
        return ops
    }
    return {
        base: encodeSnapshot(base, { shapes: [] }),
        first: edit(20),
        second: edit(150),
    }
}

function tableBytes(db: Database, column = opStorageColumn(db)): number {
    return db.query<{ n: number }, []>(`SELECT SUM(LENGTH(${column})) AS n FROM page_ops`).get()!.n
}

test('packing preserves exact wire bytes, history/replay, snapshots, quota, backup, and raw rollback', async () => {
    const fixture = inkFixtures()
    const dir = mkdtempSync(join(tmpdir(), 'weft-op-storage-'))
    const path = join(dir, 'weft.db')
    const before = new CloudStore(path)
    const inspect = new Database(path, { readonly: true })
    let relay: ReturnType<typeof startCloud> | undefined
    process.env.CLOUD_DEV_USER = '1'
    try {
        const base = before.putSnapshot(...KEY, fixture.base)
        const head = before.appendOps(...KEY, fixture.first, 'Example editor').lastSeq
        const opsBefore = before.opsSince(...KEY, 0)
        const historyBefore = before.historyPoints(...KEY)
        const stateBefore = before.stateAt(...KEY, head)
        const reconstruction = before.reconstructDevicePage(...KEY)
        const usage = before.usageBytes(KEY[0], 'created')
        const opBytes = tableBytes(inspect)
        expect(opStorageColumn(inspect)).toBe('op')
        expect(opBytes).toBe(fixture.first.reduce((total, op) => total + op.byteLength, 0))
        expect(fixture.first.some(op => op.byteLength > 256)).toBe(true)

        const packed = rewriteOpStorage(path, 'pack')
        expect(packed.rows).toBeGreaterThan(0)
        expect(packed.payloadBytesSaved).toBeGreaterThan(opBytes / 2)
        expect(opStorageColumn(inspect)).toBe('stored_op')
        // Previous code selected length(op) at startup, and SELECT op on read.
        expect(() => inspect.query("SELECT LENGTH(op) FROM page_ops").get()).toThrow()
        expect(rewriteOpStorage(path, 'pack').rows).toBe(0)

        relay = startCloud({ port: 0, db: path })
        const live = relay.store
        const url = `http://localhost:${relay.port}/api/documents/${KEY[1]}/pages/${KEY[2]}/ops`
        const read = await fetch(url, { headers: AUTH })
        expect(read.status).toBe(200)
        expect((await read.json()).ops.map(({ op }: { op: string }) => op)).toEqual(opsBefore.map(r => Buffer.from(r.op).toString('base64')))
        expect(live.opsSince(...KEY, 0)).toEqual(opsBefore)
        expect(live.historyPoints(...KEY)).toEqual(historyBefore)
        expect(live.stateAt(...KEY, head)).toEqual(stateBefore)
        expect(live.reconstructDevicePage(...KEY)).toEqual(reconstruction)
        expect(live.latestSnapshot(...KEY)?.seq).toBe(base)
        expect(live.usageBytes(KEY[0], 'created')).toBe(usage)
        expect(live.usageByDoc(KEY[0])[0]!.opsBytes).toBe(opBytes)
        expect(tableBytes(inspect)).toBe(opBytes - packed.payloadBytesSaved)

        const nextBytes = fixture.second.reduce((sum, op) => sum + op.byteLength, 0)
        const append = () => fetch(url, {
            method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' },
            body: JSON.stringify({ ops: fixture.second.map(op => Buffer.from(op).toString('base64')), author: 'Fixture peer' }),
        })
        live.setUserQuota(KEY[0], 'created', usage + nextBytes - 1)
        expect((await append()).status).toBe(507) // would fit if charged packed bytes
        live.setUserQuota(KEY[0], 'created', usage + nextBytes)
        expect((await append()).status).toBe(200)
        expect((await append()).status).toBe(507)
        expect(live.opsSince(...KEY, head).map(r => r.op)).toEqual(fixture.second)
        expect(live.usageBytes(KEY[0], 'created')).toBe(usage + nextBytes)
        expect(live.usageByDoc(KEY[0])[0]!.opsBytes).toBe(opBytes + nextBytes)
        expect(tableBytes(inspect)).toBeLessThan(opBytes + nextBytes)

        // A historical raw row can look exactly like a zlib frame. No guessing.
        const rawFrame = deflateSync(text('arbitrary opaque legacy bytes '.repeat(24)))
        live.appendOps(KEY[0], KEY[1], 'opaque-page', [rawFrame], null)
        expect(live.opsSince(KEY[0], KEY[1], 'opaque-page', 0)[0]!.op).toEqual(new Uint8Array(rawFrame))

        // Compaction and time travel still work over mixed rows, with no retention changes.
        const count = live.opsSince(...KEY, 0).length
        const nextState = live.reconstructDevicePage(...KEY).bytes
        live.compact(...KEY)
        const nextHistory = live.historyPoints(...KEY)
        expect(live.opsSince(...KEY, 0)).toHaveLength(count)
        expect(live.stateAt(...KEY, head)).toEqual(stateBefore)
        expect(live.reconstructDevicePage(...KEY).bytes).toEqual(nextState)
        const nextRows = live.opsSince(...KEY, 0)

        const archive = live.backup(join(dir, 'backups'))
        const restoredPath = join(dir, 'restored.db')
        cpSync(join(archive, 'weft.db'), restoredPath)
        cpSync(join(archive, 'files'), restoredPath + '-files', { recursive: true })
        const restored = new CloudStore(restoredPath, { readOnly: true })
        expect(restored.opsSince(...KEY, 0)).toEqual(nextRows)
        expect(restored.historyPoints(...KEY)).toEqual(nextHistory)
        expect(restored.reconstructDevicePage(...KEY).bytes).toEqual(nextState)

        relay.stop()
        relay = undefined
        const unpacked = rewriteOpStorage(path, 'unpack')
        expect(unpacked.rows).toBeGreaterThan(0)
        expect(opStorageColumn(inspect)).toBe('op')
        expect(inspect.query("SELECT op FROM page_ops ORDER BY seq").all()).toHaveLength(count + 1)
        const rawAgain = new CloudStore(path)
        expect(rawAgain.opsSince(...KEY, 0)).toEqual(nextRows)
        expect(rawAgain.historyPoints(...KEY)).toEqual(nextHistory)
        expect(rawAgain.reconstructDevicePage(...KEY).bytes).toEqual(nextState)
        expect(rawAgain.usageByDoc(KEY[0])[0]!.opsBytes).toBe(tableBytes(inspect))
        expect(rewriteOpStorage(path, 'unpack').rows).toBe(0)
        // A later activation tolerates the empty metadata column left on rollback.
        expect(rewriteOpStorage(path, 'pack').rows).toBe(unpacked.rows)
        expect(new CloudStore(path).opsSince(...KEY, 0)).toEqual(nextRows)
    } finally {
        relay?.stop()
        inspect.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('packed rows refuse length mismatches, trailing bytes and invalid streams instead of skipping history', () => {
    const exact = text('ordinary stroke bytes '.repeat(120))
    const valid = deflateSync(exact)
    expect(readStoredOp({ op: valid, rawLength: exact.length })).toEqual(exact)
    expect(() => readStoredOp({ op: valid, rawLength: exact.length - 1 })).toThrow()
    expect(() => readStoredOp({ op: valid, rawLength: 33 * 1024 * 1024 })).toThrow()
    expect(() => readStoredOp({ op: Buffer.concat([valid, Uint8Array.of(3)]), rawLength: exact.length })).toThrow()
    expect(() => readStoredOp({ op: valid.subarray(0, -1), rawLength: exact.length })).toThrow()
    expect(readStoredOp({ op: valid, rawLength: null })).toEqual(new Uint8Array(valid))
})

test.each(['layout', 'row'] as const)('an interrupted %s transaction preserves history and usage', async stopAt => {
    const fixture = inkFixtures()
    const dir = mkdtempSync(join(tmpdir(), 'weft-op-storage-crash-'))
    const path = join(dir, 'weft.db')
    const store = new CloudStore(path)
    const head = store.appendOps(...KEY, fixture.first, 'Crash fixture').lastSeq
    const original = store.opsSince(...KEY, 0)
    const usage = store.usageBytes(KEY[0], 'created')
    const worker = join(dir, 'child.ts')
    await Bun.write(worker, `
        import { Database } from 'bun:sqlite'
        import { writeSync } from 'node:fs'
        const [modulePath, db, stopAt] = Bun.argv.slice(2)
        const { rewriteOpStorage } = await import(modulePath)
        const pause = () => {
            writeSync(1, 'before commit')
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
        }
        if (stopAt === 'layout') {
            const run = Database.prototype.run
            Database.prototype.run = function (sql, ...args) {
                const result = run.call(this, sql, ...args)
                if (sql.startsWith('ALTER TABLE page_ops ADD COLUMN')) pause()
                return result
            }
        } else {
            const query = Database.prototype.query
            Database.prototype.query = function (sql) {
                const statement = query.call(this, sql)
                if (sql.startsWith('UPDATE page_ops SET stored_op=')) {
                    const run = statement.run.bind(statement)
                    statement.run = (...args) => { const result = run(...args); pause(); return result }
                }
                return statement
            }
        }
        rewriteOpStorage(db, 'pack')
    `)
    const child = Bun.spawn([process.execPath, worker, join(import.meta.dir, '../src/op-storage.ts'), path, stopAt], {
        stdout: 'pipe', stderr: 'inherit',
    })
    const reader = child.stdout.getReader()
    const deadline = setTimeout(() => child.kill('SIGKILL'), 4_000)
    try {
        const { value, done } = await reader.read()
        expect(done).toBe(false)
        expect(new TextDecoder().decode(value)).toBe('before commit')
    } finally {
        clearTimeout(deadline)
        reader.releaseLock()
        child.kill('SIGKILL')
        await child.exited
    }
    try {
        const db = new Database(path, { readonly: true })
        try {
            const column = opStorageColumn(db)
            expect(column).toBe(stopAt === 'layout' ? 'op' : 'stored_op')
            expect(tableBytes(db, column)).toBe(usage)
            if (column === 'stored_op') expect(() => db.query("SELECT LENGTH(op) FROM page_ops").get()).toThrow()
        } finally {
            db.close()
        }
        const interrupted = new CloudStore(path)
        expect(interrupted.latestOpSeq(...KEY)).toBe(head)
        expect(interrupted.opsSince(...KEY, 0)).toEqual(original)
        expect(interrupted.usageBytes(KEY[0], 'created')).toBe(usage)
        expect(rewriteOpStorage(path, 'pack').rows).toBeGreaterThan(0)
        expect(new CloudStore(path).opsSince(...KEY, 0)).toEqual(original)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
