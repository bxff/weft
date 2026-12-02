import { expect, test } from 'bun:test'
import { createRootText, crdtIdKey, insertText, linearizeRootText, RmDocument, rootTextCharPositions } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { decodeSnapshot, encodeOp, encodeSnapshot, HttpTransport, MemoryStorage, OfflineSession, type LocalOp, type StorageEntry } from '@weft/sync-engine'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { startCloud } from '../src/server'

const user = 'snapshot-draft-tester'
const author = 'aaaaaaaa-0000-4000-a000-000000000001'
const owner = 'fixture-clerk-scope'
const original = 'Original'
const edited = 'Original typed once'

function nativeText(doc: RmDocument): string {
    return linearizeRootText(doc.tree().rootText!).flatMap(paragraph => paragraph.spans.map(span => span.text)).join('')
}

function inkCount(doc: RmDocument): number {
    return doc.blocks.filter(block => block.type === 'sceneLineItem' && !block.deletedLength).length
}

const stroke: LocalOp = {
    type: 'upsert-shape',
    shape: {
        shapeId: 'shape:ink', kind: 'draw-native', props: {}, x: 0, y: 0, rotation: 0,
        version: { ts: 1, actor: author }, renderRevision: 'one',
    },
    parts: [{
        partKey: 'ink', strokes: [{
            color: 'black',
            points: polylineToPoints([{ x: 10, y: 10 }, { x: 90, y: 90 }], { width: 8 }),
        }],
    }],
}

test.each([
    'snapshot rejected', 'text rejected with existing ink', 'append acknowledgment lost',
    'strict transaction rejected', 'account switched during seal', 'account switched after append',
    'ordinary success', 'pure ink',
] as const)('scoped snapshot recovery against the real relay (%s)', async cut => {
    const savedDev = process.env.CLOUD_DEV_USER
    const realFetch = globalThis.fetch
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const row = [user, doc, page] as const
    const own = 'page/' + doc + '/' + page + '/'
    const draftPrefix = 'snapshot-draft-v1/' + owner + '/' + doc + '/' + page + '/'
    const existingInk = cut === 'text rejected with existing ink'
    const writes: string[] = []
    const sealed: (Uint8Array | null)[] = []
    let scope: string | null = owner
    let strictCalls = 0
    class Disk extends MemoryStorage {
        async setPairStrict(first: StorageEntry, second: readonly [string, Uint8Array | null], mayWrite?: () => boolean) {
            strictCalls++
            if (mayWrite && !mayWrite()) return
            if (cut === 'strict transaction rejected') throw new Error('fixture aborts the strict transaction')
            if (second[1]) await this.setPair(first, [second[0], second[1]])
            else await this.setAndDelete(first[0], first[1], second[0])
            if (cut === 'account switched during seal') scope = 'replacement'
        }
    }
    const storage = new Disk()
    let relay: ReturnType<typeof startCloud> | undefined
    let source: HttpTransport | undefined
    let editor: OfflineSession | undefined
    let clean: OfflineSession | undefined
    try {
        process.env.CLOUD_DEV_USER = '1'
        const cloud = startCloud({ port: 0, db: ':memory:' })
        relay = cloud
        const origin = 'http://127.0.0.1:' + cloud.port
        const pagePath = '/api/documents/' + doc + '/pages/' + page + '/'
        // Intercept only this fixture's requests and use the real relay's
        // HTTP handler directly so page assertions don't depend on TCP timing.
        globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input.toString())
            if (url.origin !== origin || !url.pathname.startsWith(pagePath)) return realFetch(input, init)
            const request = new Request(input, init)
            const headers = new Headers(request.headers)
            headers.set('accept-encoding', 'identity')
            const send = () => cloud.fetch(new Request(request, { headers }))
            if (request.method !== 'POST' && request.method !== 'PUT') return send()
            const resource = url.pathname.slice(pagePath.length)
            const keys = await storage.keys(draftPrefix)
            sealed.push(keys[0] ? await storage.get(keys[0]) : null)
            if (resource === 'snapshot' && (cut === 'snapshot rejected' || existingInk)) {
                writes.push('PUT snapshot 507')
                return Response.json({ error: 'injected failure' }, { status: 507 })
            }
            const reply = await send()
            writes.push(request.method + ' ' + resource + ' ' + reply.status)
            if (resource === 'ops' && cut === 'account switched after append') scope = 'replacement'
            if (resource === 'ops' && cut === 'append acknowledgment lost') {
                await reply.body?.cancel()
                return Response.json({ error: 'injected lost acknowledgment' }, { status: 504 })
            }
            return reply
        }, { preconnect: realFetch.preconnect })
        const transport = new HttpTransport({ baseUrl: origin, getAuthToken: () => 'dev:' + user })
        source = transport
        transport.subscribe = () => () => {}
        const open = (disk: MemoryStorage) => OfflineSession.open(disk, transport, doc, page, {
            clientId: author, authorUuid: author, snapshotRecoveryScope: () => scope,
            onPatch() {}, retryIntervalMs: 100_000,
        })
        const remote = () => RmDocument.parse(cloud.store.reconstructDevicePage(...row).bytes)
        const before = RmDocument.empty(author)
        createRootText(before)
        insertText(before, null, original, { authorUuid: author })
        cloud.store.putSnapshot(...row, encodeSnapshot(before.serialize(), { shapes: [] }))
        if (existingInk) {
            const { deltas } = applyOps(RmDocument.parse(before.serialize()), { shapes: [] }, [stroke], { authorUuid: author })
            cloud.store.appendOps(...row, deltas.map(encodeOp), author)
        }
        editor = await open(storage)
        await editor.reconcile()
        if (cut !== 'pure ink') {
            // Queue ink first to cover separately authored edits coalescing
            // in one scoped pending prefix before the snapshot is selected.
            if (!existingInk) await editor.apply([stroke], undefined, 100_000)
            const last = rootTextCharPositions(editor.document.tree().rootText!).at(-1)!
            await editor.apply([{ type: 'edit-root-text', inserts: [{ afterKey: crdtIdKey(last.id), text: ' typed once' }] }])
        } else await editor.apply([stroke])
        await editor.reconcile()

        if (cut === 'strict transaction rejected') {
            expect(strictCalls).toBeGreaterThan(0)
            expect(writes).toEqual([])
            expect(await storage.keys(own + 'pending/')).toHaveLength(1)
            expect(editor.pendingCount).toBe(2)
            expect(await editor.localSnapshotDraftIds()).toEqual([])
            expect(nativeText(remote())).toBe(original)
            expect(inkCount(remote())).toBe(0)
            return
        }
        const expected = cut === 'account switched during seal' ? []
            : cut === 'pure ink' || cut === 'append acknowledgment lost' || cut === 'account switched after append'
                ? ['POST ops 200']
                : cut === 'ordinary success' ? ['POST ops 200', 'PUT snapshot 200']
                    : existingInk ? ['PUT snapshot 507'] : ['POST ops 200', 'PUT snapshot 507']
        expect(writes).toEqual(expected)
        expect(await storage.keys(own + 'pending/')).toEqual([])
        expect(nativeText(remote())).toBe(cut === 'ordinary success' ? edited : original)
        expect(inkCount(remote())).toBe(cut === 'account switched during seal' ? 0 : 1)
        if (cut === 'pure ink') {
            expect(strictCalls).toBe(0)
            expect(sealed).toEqual([null])
            expect(await editor.localSnapshotDraftIds()).toEqual([])
            return
        }

        expect(strictCalls).toBe(1)
        expect(sealed.every(bytes => bytes && Buffer.from(bytes).equals(Buffer.from(sealed[0]!)))).toBe(true)
        if (cut === 'ordinary success') {
            expect(await editor.localSnapshotDraftIds()).toEqual([])
            return
        }
        let ids = await editor.localSnapshotDraftIds()
        if (scope !== owner) {
            expect(ids).toEqual([])
            const stored = await storage.keys(draftPrefix)
            expect(stored).toHaveLength(1)
            expect(await editor.readLocalSnapshotDraft(stored[0]!.slice(draftPrefix.length))).toBeNull()
            scope = owner
            ids = await editor.localSnapshotDraftIds()
        }
        expect(ids).toHaveLength(1)
        const archived = (await editor.readLocalSnapshotDraft(ids[0]!))!
        const { rm, overlay } = decodeSnapshot(archived)
        expect(nativeText(RmDocument.parse(rm))).toBe(edited)
        expect(inkCount(RmDocument.parse(rm))).toBe(1)
        expect(overlay.shapes.map(shape => shape.shapeId)).toEqual(['shape:ink'])
        if (sealed.length) expect(archived).toEqual(sealed[0]!)
        expect(nativeText(editor.document)).toBe(original)
        if (cut === 'snapshot rejected') expect(inkCount(editor.document)).toBe(1)
        await editor.disposeAndDrainLocalWrites()
        editor = await open(storage)
        await editor.reconcile()
        expect(await editor.readLocalSnapshotDraft(ids[0]!)).toEqual(archived)
        clean = await open(new MemoryStorage())
        await clean.reconcile()
        expect(nativeText(clean.document)).toBe(original)
        expect(inkCount(clean.document)).toBe(inkCount(remote()))
        expect(writes).toEqual(expected)
    } finally {
        try {
            await editor?.disposeAndDrainLocalWrites()
            await clean?.disposeAndDrainLocalWrites()
        } finally {
            globalThis.fetch = realFetch
            if (savedDev === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = savedDev
            source?.close()
            relay?.stop()
        }
    }
})
