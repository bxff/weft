import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRootText, insertText, RmDocument } from '@weft/rm-format'
import { applyOps, encodeOp, encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { CloudStore, COMPACT_EVERY_N_OPS, saveReceiptBytes } from '../src/store'
import { ensureUsageTriggers } from '../src/usage-triggers'

const user = 'text-lineage-quota'
const doc = 'doc'
const page = 'page'
const author = 'aaaaaaaa-0000-4000-a000-000000000001'
const peer = 'bbbbbbbb-0000-4000-a000-000000000001'
const snapshot = (rm: RmDocument) => encodeSnapshot(rm.serialize(), { shapes: [] })

function textFork(store: CloudStore) {
    const initial = RmDocument.empty(author)
    createRootText(initial)
    const anchor = insertText(initial, null, 'AZ', { authorUuid: author })
    store.putSnapshot(user, doc, page, snapshot(initial))
    const base = store.reconstructDevicePage(user, doc, page)
    const first = RmDocument.parse(base.bytes)
    const second = RmDocument.parse(base.bytes)
    insertText(first, anchor, 'X'.repeat(250), { authorUuid: peer })
    insertText(second, anchor, 'Y'.repeat(250), { authorUuid: author })
    store.putSnapshotMerged(user, doc, page, snapshot(first), base.revision)
    return { base, second }
}

test('startup replaces old size-only triggers and charges UTF-8 lineage through updates and rollback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-lineage-quota-'))
    const path = join(dir, 'store.sqlite')
    const meter = new Database(path)
    try {
        const old = new CloudStore(path, { nativeTextConvergence: true })
        // Simulate a database written by the pre-fix draft.
        for (const event of ['ai', 'ad', 'au']) meter.run(`DROP TRIGGER page_snapshots_usage_${event}`)
        ensureUsageTriggers(meter, 'page_snapshots', 'created', 'OLD.size', 'NEW.size')
        const { base, second } = textFork(old)
        old.applyDevicePut(user, doc, page, second.serialize(), base.revision)
        const rows = () => meter.query<{ seq: number; size: number; text_lineage: string | null }, []>(
            'SELECT seq, size, text_lineage FROM page_snapshots ORDER BY seq',
        ).all()
        const wire = rows().reduce((sum, row) => sum + row.size, 0)
        const receipt = saveReceiptBytes(user, doc, page)
        const lineage = rows().reduce((sum, row) => sum + Buffer.byteLength(row.text_lineage ?? ''), 0)
        expect(lineage).toBeGreaterThan(0)
        expect(old.usageBytes(user, 'created')).toBe(wire + receipt)
        const source = new Uint8Array([1, 2, 3])
        old.putFile(user, doc, source, 'application/pdf')

        const repaired = new CloudStore(path, { nativeTextConvergence: true })
        const expectUsage = (bytes: number) => {
            expect(repaired.usageBytes(user, 'created')).toBe(bytes + receipt)
            expect(repaired.usageBytes(user, 'sources')).toBe(source.length)
            expect(repaired.totalUsageBytes()).toBe(bytes + receipt + source.length)
            expect(repaired.usageByDoc(user)[0]?.snapshotBytes).toBe(bytes)
        }
        expectUsage(wire + lineage)
        const row = rows().at(-1)!
        const oldLineage = Buffer.byteLength(row.text_lineage!)
        // Accounting applies to the persisted UTF-8 bytes even if a future
        // lineage version uses non-ASCII fields.
        const unicode = JSON.stringify({ text: 'café 🖊' })
        const set = (value: string | null) => meter.run('UPDATE page_snapshots SET text_lineage=? WHERE seq=?', [value, row.seq])
        set(unicode)
        const replaced = wire + lineage - oldLineage + Buffer.byteLength(unicode)
        expectUsage(replaced)
        expect(repaired.getSnapshotBytes(user, doc, page, row.seq)?.length).toBe(row.size)

        expect(() => meter.transaction(() => {
            set(null)
            throw new Error('simulated refusal')
        })()).toThrow('simulated refusal')
        expectUsage(replaced)
        meter.run('DELETE FROM page_snapshots WHERE seq=?', [row.seq])
        expectUsage(replaced - row.size - Buffer.byteLength(unicode))
    } finally {
        meter.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

for (const publisher of ['browser', 'tablet'] as const) {
    test(`${publisher} admission rolls back a merged lineage when the native file would fit`, async () => {
        const oldDevUser = process.env.CLOUD_DEV_USER
        process.env.CLOUD_DEV_USER = '1'
        const dir = mkdtempSync(join(tmpdir(), 'weft-lineage-admission-'))
        const server = startCloud({ port: 0, nativeTextConvergence: true, db: join(dir, 'store.sqlite') })
        try {
            const store = server.store
            const preview = new CloudStore(undefined, { nativeTextConvergence: true })
            const predicted = textFork(preview)
            if (publisher === 'tablet') {
                preview.applyDevicePut(user, doc, page, predicted.second.serialize(), predicted.base.revision)
            } else {
                preview.putSnapshotMerged(user, doc, page, snapshot(predicted.second), predicted.base.revision)
            }
            const wire = preview.latestSnapshot(user, doc, page)!.bytes.length
            const { base, second } = textFork(store)
            const body = publisher === 'tablet' ? second.serialize() : snapshot(second)
            const before = store.usageBytes(user, 'created')
            const receipt = publisher === 'tablet' ? saveReceiptBytes(user, doc, page) : 0
            const limit = before + Math.max(wire, body.length) + receipt
            expect(preview.usageBytes(user, 'created')).toBeGreaterThan(limit)
            store.setUserQuota(user, 'created', limit)
            const oldPage = store.reconstructDevicePage(user, doc, page)
            const oldChanges = store.changesSince(user, 0)
            const directory = join(dir, 'store.sqlite-files', 'snapshots')
            const files = readdirSync(directory).sort()
            const auth = { authorization: `Bearer dev:${user}` }
            const headers = publisher === 'tablet'
                ? { 'x-device-token': store.mintDeviceToken(user, 'tablet') } : auth
            const endpoint = `http://localhost:${server.port}/api/documents/${doc}/pages/${page}`
            const put = () => fetch(endpoint + (publisher === 'tablet' ? '/rm' : '/snapshot'), {
                method: 'PUT',
                headers: { ...headers, 'x-base-revision': base.revision },
                body: body as unknown as BodyInit,
            })
            const refusal = await put()
            expect(refusal.status).toBe(507)
            expect(await refusal.json()).toMatchObject({ reason: 'quota', class: 'created', usage: before, limit })
            expect(store.usageBytes(user, 'created')).toBe(before)
            expect(store.totalUsageBytes()).toBe(before)
            expect(store.reconstructDevicePage(user, doc, page)).toEqual(oldPage)
            expect(store.changesSince(user, 0)).toEqual(oldChanges)
            expect(readdirSync(directory).sort()).toEqual(files)

            store.setUserQuota(user, 'created', 0)
            expect((await put()).status).toBe(200)
            expect(store.usageBytes(user, 'created')).toBeGreaterThan(limit)
            if (publisher === 'browser') {
                // Restoring the accepted checkpoint copies lineage as well
                // as the wire bytes. There is room for the wire and marker.
                const head = store.latestSnapshot(user, doc, page)!
                const current = store.reconstructDevicePage(user, doc, page)
                const used = store.usageBytes(user, 'created')
                store.setUserQuota(user, 'created', used + head.bytes.length + 128)
                const restored = await fetch(endpoint + '/revert', {
                    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
                    body: JSON.stringify({ toSnapshot: head.seq }),
                })
                expect(restored.status).toBe(507)
                expect(await restored.json()).toMatchObject({ reason: 'quota', usage: used })
                expect(store.reconstructDevicePage(user, doc, page)).toEqual(current)
                expect(store.usageBytes(user, 'created')).toBe(used)
            }
        } finally {
            server.stop()
            if (oldDevUser === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = oldDevUser
            rmSync(dir, { recursive: true, force: true })
        }
    })
}


test('a guarded receipt pays for retained lineage and an ordinary append defers compaction', async () => {
    const oldDevUser = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const server = startCloud({ port: 0, nativeTextConvergence: true })
    try {
        const store = server.store
        const { base, second } = textFork(store)
        store.applyDevicePut(user, doc, page, second.serialize(), base.revision)
        store.putDocuments(user, JSON.stringify({
            documents: [{ id: doc, name: 'Native text', type: 'notebook', parent: '', pages: [{ id: page }] }],
        }))
        const api = `http://localhost:${server.port}/api/documents/${doc}/pages/${page}`
        const auth = { authorization: `Bearer dev:${user}` }
        const head = await fetch(api + '/snapshot', { headers: auth })
        const id = crypto.randomUUID()
        const filename = id + '.png'
        const pixels = new Uint8Array([1, 2, 3])
        const assetHash = new Bun.CryptoHasher('sha256').update(pixels).digest('hex')
        store.putAsset(user, doc, page, filename, pixels)
        const native = RmDocument.parse(store.reconstructDevicePage(user, doc, page).bytes)
        applyOps(native, { shapes: [] }, [{ type: 'insert-image', assetUuid: id, filename,
            vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1, 0, 10, 0, 1] }], { authorUuid: author })
        const packet = snapshot(native)
        const receipt = () => fetch(api + '/snapshot-once', { method: 'PUT', headers: {
            ...auth,
            'x-weft-publication-id': id,
            'x-weft-publication-base': head.headers.get('x-snapshot-seq')!,
            'x-weft-snapshot-authority': head.headers.get('x-weft-snapshot-authority')!,
            'x-weft-publication-asset-sha256': assetHash,
        }, body: packet as unknown as BodyInit })
        const before = store.usageBytes(user, 'created')
        const beforePage = store.reconstructDevicePage(user, doc, page)
        store.setUserQuota(user, 'created', before + packet.length)
        const denied = await receipt()
        expect(denied.status).toBe(507)
        expect(denied.headers.get('x-weft-publication-status')).toBe('uncommitted-admission')
        expect(store.reconstructDevicePage(user, doc, page)).toEqual(beforePage)
        expect(store.usageBytes(user, 'created')).toBe(before)

        store.setUserQuota(user, 'created', 0)
        const accepted = await receipt()
        expect(accepted.status).toBe(200)
        store.setUserQuota(user, 'created', store.usageBytes(user, 'created'))
        const retry = await receipt()
        expect(await retry.json()).toEqual(await accepted.json())

        const op = encodeOp({ op: 'delete-object', id: 'shape:unused', version: { ts: 1, actor: 'test' } })
        store.appendOps(user, doc, page, Array<Uint8Array>(COMPACT_EVERY_N_OPS - 1).fill(op), 'test')
        const oldPage = store.reconstructDevicePage(user, doc, page)
        const oldOps = store.latestOpSeq(user, doc, page)
        const checkpoint = store.latestSnapshot(user, doc, page)!
        const aliases = store.guardedTextAliases(user, doc, page, checkpoint.seq)
        expect(Object.keys(aliases ?? {})).not.toHaveLength(0)
        const used = store.usageBytes(user, 'created')
        store.setUserQuota(user, 'created', used + checkpoint.bytes.length + op.length + 128)
        const append = () => fetch(api + '/ops', {
            method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({ ops: [Buffer.from(op).toString('base64')] }),
        })
        const deferred = await append()
        expect(deferred.status).toBe(200)
        expect(await deferred.json()).toMatchObject({ firstSeq: oldOps + 1, lastSeq: oldOps + 1 })
        expect(store.latestOpSeq(user, doc, page)).toBe(oldOps + 1)
        expect(store.latestSnapshotSeq(user, doc, page)).toBe(checkpoint.seq)
        expect(store.reconstructDevicePage(user, doc, page).bytes).toEqual(oldPage.bytes)
        expect(store.usageBytes(user, 'created')).toBe(used + op.length)

        store.setUserQuota(user, 'created', 0)
        expect((await append()).status).toBe(200)
        const compacted = store.latestSnapshotSeq(user, doc, page)
        expect(compacted).toBeGreaterThan(checkpoint.seq)
        expect(store.guardedTextAliases(user, doc, page, compacted)).toEqual(aliases)
        expect(store.reconstructDevicePage(user, doc, page).bytes).toEqual(oldPage.bytes)
    } finally {
        server.stop()
        if (oldDevUser === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = oldDevUser
    }
})
