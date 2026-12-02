import { expect, test } from 'bun:test'
import { RmDocument } from '@weft/rm-format'
import { applyOps, decodeSnapshot, encodeSnapshot, HttpTransport, MemoryStorage, OfflineSession, type StorageEntry } from '@weft/sync-engine'
import { startCloud } from '../src/server'

const user = 'snapshot-draft-tester'
const doc = 'draft-doc', page = 'draft-page'
const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
const peer = 'bbbbbbbb-0000-4000-a000-000000000002'
const pendingKey = `page/${doc}/${page}/pending/${authorUuid}`
const owner = 'confirmed-original-clerk-account'
const name = 'New local layer'
const edit = { type: 'create-layer' as const, label: name }

class DraftStorage extends MemoryStorage {
    failCache = false
    failSeal = false
    sealedBytes?: Uint8Array

    async setPair(first: StorageEntry, second: StorageEntry, mayWrite?: () => boolean) {
        if (this.failCache && first[0] === `page/${doc}/${page}/base`) throw new Error('Fixture checkpoint failed')
        return super.setPair(first, second, mayWrite)
    }

    async setPairStrict(first: StorageEntry, second: readonly [string, Uint8Array | null], mayWrite?: () => boolean) {
        if (this.failSeal) throw new Error('Fixture strict write failed')
        if (mayWrite && !mayWrite()) return
        this.sealedBytes = first[1].slice()
        await this.set(first[0], first[1])
        if (second[1] === null) await this.delete(second[0])
        else await this.set(second[0], second[1])
    }
}

test.each(['checkpoint failure', 'lost reply and rewind', 'healthy acknowledgement', 'seal failure and restart',
    'legacy pending', 'asset-bearing page', 'unscoped notebook', 'rejection then separate save',
    'rejection repaint preserves newer edits'] as const)(
    'ordinary snapshot local recovery handles %s', async fault => {
        const previous = process.env.CLOUD_DEV_USER
        process.env.CLOUD_DEV_USER = '1'
        const relay = startCloud({ port: 0, db: ':memory:' })
        const source = new HttpTransport({ baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}` })
        source.subscribe = () => () => {}
        const put = source.putSnapshot.bind(source)
        const getSnapshot = source.getSnapshot.bind(source)
        const storage = new DraftStorage()
        const key = [user, doc, page] as const
        let scope = fault === 'unscoped notebook' ? null : owner
        let editor: OfflineSession | undefined
        const sends: Uint8Array[] = []
        let sawNotModified = false
        let rejectedWithNewer = false
        const newer = 'Newer unpublished layer'
        const repaints: string[][] = []
        const errors: string[] = []
        const opts = { authorUuid, clientId: authorUuid, snapshotRecoveryScope: () => scope, retryIntervalMs: 100_000,
            onPatch(patch) {
                if (patch.type === 'document-replaced' && editor) repaints.push(editor.document.layers().map(layer => layer.label))
                if (rejectedWithNewer) throw new Error('Fixture repaint observer failed')
            },
            onStatus(status) { if (status.state === 'error') errors.push(status.detail) },
        } satisfies Parameters<typeof OfflineSession.open>[4]
        try {
            const initial = RmDocument.empty(authorUuid)
            if (fault === 'asset-bearing page') {
                const assetUuid = crypto.randomUUID()
                applyOps(initial, { shapes: [] }, [{ type: 'insert-image', assetUuid, filename: `${assetUuid}.png`,
                    vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1] }], { authorUuid })
            }
            const before = relay.store.putSnapshot(...key, encodeSnapshot(initial.serialize(), { shapes: [] }))
            if (fault === 'legacy pending') await storage.set(pendingKey, new TextEncoder().encode(JSON.stringify([edit])))
            source.putSnapshot = async (...args) => {
                sends.push(args[2].slice())
                if (fault === 'rejection then separate save' && sends.length === 1) throw new Error('Fixture rejects the write')
                if (fault === 'rejection repaint preserves newer edits' && sends.length === 1) {
                    await editor!.apply([{ type: 'create-layer', label: newer }], undefined, 100_000)
                    rejectedWithNewer = true
                    throw new Error('Fixture rejects the write')
                }
                const response = await put(...args)
                if (fault === 'lost reply and rewind') throw new Error('Fixture loses the accepted reply')
                return response
            }
            source.getSnapshot = async (...args) => {
                if (rejectedWithNewer) throw new Error('Fixture parks the later pending edit')
                const result = await getSnapshot(...args)
                sawNotModified ||= args[2] !== undefined && result === null
                return result
            }
            editor = await OfflineSession.open(storage, source, doc, page, opts)
            await editor.reconcile()
            if (fault !== 'legacy pending') {
                storage.failCache = fault === 'checkpoint failure'
                storage.failSeal = fault === 'seal failure and restart'
                await editor.apply([edit])
                await editor.reconcile()
            }
            if (fault === 'seal failure and restart') {
                expect(sends).toHaveLength(0)
                expect(await editor.localSnapshotDraftIds()).toEqual([])
                expect(await storage.get(pendingKey)).not.toBeNull()
                await editor.disposeAndDrainLocalWrites()
                storage.failSeal = false
                storage.failCache = true
                editor = await OfflineSession.open(storage, source, doc, page, opts)
                await editor.reconcile()
            }
            if (fault === 'rejection repaint preserves newer edits') {
                expect(sends).toHaveLength(1)
                expect(await editor.localSnapshotDraftIds()).toHaveLength(1)
                expect(await storage.get(pendingKey)).not.toBeNull()
                expect(editor.pendingCount).toBe(1)
                expect(repaints.at(-1)).toContain(newer)
                expect(repaints.at(-1)).not.toContain(name)
                expect(errors).toContain('Error: Fixture rejects the write')
                return
            }
            expect(await storage.get(pendingKey)).toBeNull()
            if (fault === 'healthy acknowledgement' || fault === 'legacy pending' ||
                fault === 'asset-bearing page' || fault === 'unscoped notebook') {
                expect(sends).toHaveLength(1)
                expect(await editor.localSnapshotDraftIds()).toEqual([])
                expect(Boolean(storage.sealedBytes)).toBe(fault === 'healthy acknowledgement')
                return
            }
            const attempted = fault === 'lost reply and rewind' || fault === 'rejection then separate save'
            expect(sends).toHaveLength(Number(attempted))
            const ids = await editor.localSnapshotDraftIds()
            expect(ids).toHaveLength(1)
            const exact = (await editor.readLocalSnapshotDraft(ids[0]!))!
            expect(exact).toEqual(storage.sealedBytes!)
            if (fault === 'lost reply and rewind') {
                expect(exact).toEqual(sends[0]!)
                expect(relay.store.latestSnapshotSeq(...key)).toBe(before + 1)
                relay.store.revertToSnapshot(...key, before)
            }
            await editor.disposeAndDrainLocalWrites()
            storage.failCache = false
            sawNotModified = false
            editor = await OfflineSession.open(storage, source, doc, page, {
                ...opts, authorUuid: peer, adoptOrphanAuthor: async (_author, adopt) => { await adopt(); return true },
            })
            await editor.reconcile()
            expect(editor.pendingCount).toBe(0)
            expect(await editor.localSnapshotDraftIds()).toEqual(ids)
            const downloaded = (await editor.readLocalSnapshotDraft(ids[0]!))!
            expect(downloaded).toEqual(exact)
            expect(RmDocument.parse(decodeSnapshot(downloaded).rm).layers().map(layer => layer.label)).toContain(name)
            expect(sends).toHaveLength(Number(attempted))
            if (fault === 'rejection then separate save') {
                expect(sawNotModified).toBe(true)
                expect(editor.document.layers().map(layer => layer.label)).not.toContain(name)
                const later = 'Later independent layer'
                await editor.apply([{ type: 'create-layer', label: later }])
                await editor.reconcile()
                expect(sends).toHaveLength(2)
                const uploaded = RmDocument.parse(decodeSnapshot(sends[1]!).rm).layers().map(layer => layer.label)
                expect(uploaded).toContain(later)
                expect(uploaded).not.toContain(name)
                expect(await editor.localSnapshotDraftIds()).toEqual(ids)
            }
            expect(RmDocument.parse(relay.store.reconstructDevicePage(...key).bytes).layers().map(layer => layer.label)).not.toContain(name)
            scope = 'replacement-clerk-account'
            expect(await editor.localSnapshotDraftIds()).toEqual([])
            expect(await editor.readLocalSnapshotDraft(ids[0]!)).toBeNull()
        } finally {
            await editor?.disposeAndDrainLocalWrites()
            source.close()
            relay.stop()
            if (previous === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = previous
        }
    },
)
