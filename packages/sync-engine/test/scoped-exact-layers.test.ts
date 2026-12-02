import { expect, test } from 'bun:test'
import { RmDocument, crdtIdKey, createRootText, insertText, linearizeRootText, mergeRootTextInto,
    rootTextCharPositions, type CrdtId } from '@weft/rm-format'
import { nativeTextPlanBasis, type LocalOp } from '../src/apply-ops'
import { decodePublicationBytes, type BrowserPublication, type BrowserReceipt } from '../src/browser-publication'
import { FakeDaemon } from '../src/fake-daemon'
import { OfflineSession } from '../src/offline-session'
import { encodeOp } from '../src/ops'
import { decodeSnapshot, decodeSnapshotBatch, encodeSnapshot } from '../src/snapshot'
import { MemoryStorage, type StorageEntry } from '../src/storage'
import type { ObserveOperationAuthority, ObservePageAuthority, Transport } from '../src/transport'
import { EngineFailure } from '../src/types'

const doc = 'test-doc'
const page = 'test-page'
const author = '11111111-1111-4111-a111-111111111111'
const scope = 'original-account'
const authority = '22222222-2222-4222-a222-222222222222'
const pending = `page/${doc}/${page}/pending/${author}`
const layer = (label: string): LocalOp => ({ type: 'create-layer', label })
const stroke = (id: string): LocalOp => ({ type: 'upsert-shape', parts: [],
    shape: { shapeId: id, kind: 'draw-native', props: {}, x: 0, y: 0,
        rotation: 0, version: { ts: 1, actor: author }, renderRevision: '1' },
})

function blank() {
    return encodeSnapshot(RmDocument.empty(author).serialize(), { shapes: [] })
}

function relay() {
    const backend = FakeDaemon.withMissingPage(doc, page)
    let currentBackend = backend
    const read = (d: string, p: string, cursor?: number) => FakeDaemon.prototype.getSnapshot.call(currentBackend, d, p, cursor)
    const write = (d: string, p: string, bytes: Uint8Array) => FakeDaemon.prototype.putSnapshot.call(currentBackend, d, p, bytes)
    const since = (d: string, p: string, cursor: number) => FakeDaemon.prototype.opsSince.call(currentBackend, d, p, cursor)
    const attempts: BrowserPublication[] = []
    const reads: (number | undefined)[] = []
    const opsReads: number[] = []
    const legacy: string[] = []
    const receipts = new Map<string, BrowserReceipt>()
    const flags = { lost: false, authority, operationScope: scope, writeScope: scope, admit: true,
        nativeTextConvergence: false, badCursor: false, operationDelay: undefined as Promise<void> | undefined }
    const transport: Transport = Object.assign(backend, {
        subscribe: () => () => {}, pageEventsConnection: {}, usesRelayIncarnation: true,
        async getSnapshot(d: string, p: string, cursor?: number, observe?: ObservePageAuthority) {
            reads.push(cursor)
            const [result, latest] = await Promise.all([read(d, p, cursor), read(d, p)])
            const checkpoint = latest ? {
                kind: result ? 'snapshot' : 'unchanged', seq: latest.seq,
                opSeq: latest.opSeq + Number(flags.badCursor && !result),
            } as const : { kind: 'empty', seq: 0, opSeq: 0 } as const
            observe?.(flags.authority, scope, flags.admit, { ...checkpoint,
                ...(flags.nativeTextConvergence && { nativeTextConvergence: true }) })
            return result && { ...result, complete: true }
        },
        async opsSince(d: string, p: string, cursor: number, _snap?: number, observe?: ObserveOperationAuthority) {
            opsReads.push(cursor)
            await flags.operationDelay
            observe?.(flags.authority, flags.operationScope)
            return since(d, p, cursor)
        },
        async putSnapshot(d: string, p: string, bytes: Uint8Array) {
            legacy.push('snapshot')
            return write(d, p, bytes)
        },
        async publishBrowserSave(d: string, p: string, save: BrowserPublication,
            canSend?: (scope: string | null) => boolean): Promise<BrowserReceipt> {
            if (canSend && !canSend(flags.writeScope)) throw new EngineFailure({ _tag: 'Unauthorized' })
            attempts.push(save)
            let receipt = receipts.get(save.id)
            if (!receipt) {
                const current = await read(d, p)
                if ((current?.seq ?? 0) !== save.baseSeq) return { kind: 'stale', currentSeq: current!.seq }
                const image = decodeSnapshotBatch(decodePublicationBytes(save.payload))
                expect(image.deltas).toHaveLength(0)
                receipt = { kind: 'snapshot', authority: flags.authority, ...(await write(d, p, image.snapshot)) }
                receipts.set(save.id, receipt)
            }
            if (flags.lost) throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'lost test receipt' })
            return receipt
        },
    })
    const restore = async (bytes?: Uint8Array) => {
        currentBackend = FakeDaemon.withMissingPage(doc, page)
        if (bytes) await write(doc, page, bytes)
        flags.authority = '33333333-3333-4333-a333-333333333333'
    }
    return { transport, flags, reads, opsReads, attempts, legacy, write, read, restore }
}

function open(transport: Transport, storage: MemoryStorage, enabled = true) {
    return OfflineSession.open(storage, transport, doc, page, {
        onPatch() {}, retryIntervalMs: 100_000, clientId: 'test-tab', authorUuid: author,
        snapshotRecoveryScope: () => scope,
        ...(enabled && { scopedExactSaveScope: () => scope }),
    })
}

async function drain(session: OfflineSession) {
    for (let i = 0; i < 4; i++) await session.reconcile()
}

function scopedStorage() {
    return Object.assign(new MemoryStorage(), {
        async setPairStrict(first: StorageEntry, second: readonly [string, Uint8Array | null], mayWrite?: () => boolean) {
            if (!mayWrite || mayWrite()) {
                if (second[1]) await this.setPair(first, [second[0], second[1]])
                else await this.setAndDelete(first[0], first[1], second[0])
            }
        },
    })
}

function textOf(document: RmDocument): string {
    return linearizeRootText(document.tree().rootText!).flatMap(line => line.spans.map(span => span.text)).join('')
}

const typedCreate: LocalOp = { type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Sealed' }] }

test('an exact typed create recovers with admission paused and the pilot off', async () => {
    const { transport, flags, attempts, legacy, read } = relay()
    const store = scopedStorage()
    flags.nativeTextConvergence = true
    let session = await open(transport, store)
    try {
        await drain(session)
        expect(session.exactTypedSaveBasis).toBeDefined()
        flags.lost = true
        await session.apply([typedCreate])
        expect(textOf(session.document)).toBe('Sealed')
        await drain(session)
        const queued = await session.readGuardedOutbox()
        expect(queued).toEqual(await store.get(pending))
        expect(attempts[0]?.scopedText).toEqual({ owner: scope, bearerScope: scope })
        expect((await read(doc, page))?.seq).toBe(1)

        session.dispose()
        flags.lost = false
        flags.admit = flags.nativeTextConvergence = false
        flags.writeScope = 'replacement-account'
        session = await open(transport, store, false)
        const firstAttempts = attempts.length
        await drain(session)
        expect(attempts).toHaveLength(firstAttempts)
        expect(await session.readGuardedOutbox()).toEqual(queued)

        flags.writeScope = scope
        flags.operationScope = 'replacement-account'
        await drain(session)
        expect(await session.readGuardedOutbox()).toEqual(queued)
        flags.operationScope = scope
        await drain(session)
        expect(attempts.length).toBeGreaterThan(firstAttempts)
        expect(attempts.every(attempt => JSON.stringify(attempt) === JSON.stringify(attempts[0]))).toBe(true)
        expect(textOf(session.document)).toBe('Sealed')
        expect((await read(doc, page))?.seq).toBe(1)
        expect(await store.get(pending)).toBeNull()
        expect(legacy).toEqual([])
    } finally { session.dispose() }
})

for (const reverify of [false, true]) {
    test(`an anchored stable batch uses its original typed proof with reverify=${reverify}`, async () => {
        const { transport, flags, attempts, legacy, write } = relay()
        const fixture = RmDocument.empty(author)
        createRootText(fixture, {})
        insertText(fixture, null, 'A', { authorUuid: author })
        await write(doc, page, encodeSnapshot(fixture.serialize(), { shapes: [] }))
        flags.nativeTextConvergence = true
        const session = await open(transport, scopedStorage())
        try {
            await drain(session)
            const basis = session.exactTypedSaveBasis
            expect(basis).toBeDefined()
            if (reverify) await session.reconcile()
            expect(session.exactTypedSaveBasis).toBe(basis)
            const anchor = crdtIdKey(rootTextCharPositions(session.document.tree().rootText!)[0]!.id)
            await session.applyStableLocalBatch(stage => {
                stage({ type: 'edit-root-text', inserts: [{ afterKey: anchor, text: 'B' }] })
            }, { exactBasis: basis!, renderedBasis: nativeTextPlanBasis(session.document) })
            await drain(session)
            expect(attempts).toHaveLength(1)
            expect(attempts[0]?.scopedText).toBeDefined()
            expect(textOf(session.document)).toBe('AB')
            expect(legacy).toEqual([])
        } finally { session.dispose() }
    })
}

test('guarded admission alone does not opt an ordinary typed snapshot into the exact route', async () => {
    const { transport, attempts, legacy } = relay()
    const session = await open(transport, scopedStorage())
    try {
        await drain(session)
        expect(session.canStageExactLayer).toBe(true)
        expect(session.exactTypedSaveBasis).toBeUndefined()
        await session.apply([typedCreate])
        await drain(session)
        expect(textOf(session.document)).toBe('Sealed')
        expect(attempts).toEqual([])
        expect(legacy).toEqual(['snapshot'])
    } finally { session.dispose() }
})

test('a stale typed request stays sealed without minting or using the ordinary route', async () => {
    const { transport, flags, attempts, legacy, write } = relay()
    flags.nativeTextConvergence = true
    const session = await open(transport, scopedStorage())
    try {
        await drain(session)
        await write(doc, page, blank())
        await session.apply([typedCreate])
        await drain(session)
        expect(await session.readGuardedOutbox()).not.toBeNull()
        expect(session.pendingCount).toBe(1)
        expect(attempts.length).toBeGreaterThan(0)
        expect(attempts.every(attempt => JSON.stringify(attempt) === JSON.stringify(attempts[0]))).toBe(true)
        expect(legacy).toEqual([])
    } finally { session.dispose() }
})

for (const mixed of [false, true]) test(`a typed capture crossing a replacement keeps its original character intent (mixed: ${mixed})`, async () => {
    const { transport, flags, attempts, legacy, write } = relay()
    flags.nativeTextConvergence = true
    const withText = (text: string) => {
        const document = RmDocument.empty(author)
        createRootText(document, {})
        insertText(document, null, text, { authorUuid: author })
        return encodeSnapshot(document.serialize(), { shapes: [] })
    }
    await write(doc, page, withText('A'))
    const store = scopedStorage()
    const session = await open(transport, store)
    try {
        await drain(session)
        expect(session.exactTypedSaveBasis).toBeDefined()
        const anchor = crdtIdKey(rootTextCharPositions(session.document.tree().rootText!)[0]!.id)
        const edit = session.captureRootTextEdit({ type: 'edit-root-text', deleteKeys: [anchor] })
        await write(doc, page, withText('B'))
        await drain(session)
        expect(crdtIdKey(rootTextCharPositions(session.document.tree().rootText!)[0]!.id)).toBe(anchor)
        await session.apply(mixed ? [edit, layer('Independent layer')] : [edit])
        await drain(session)
        expect(textOf(session.document)).toBe('B')
        expect(await session.readGuardedOutbox()).toEqual(await store.get(pending))
        expect(session.pendingCount).toBe(mixed ? 2 : 1)
        expect(attempts).toEqual([])
        expect(legacy).toEqual([])
    } finally { session.dispose() }
})

test('a verified typed receipt still permits an independently committed ordinary dependent edit', async () => {
    const { transport, flags, attempts, legacy } = relay()
    flags.nativeTextConvergence = true
    const session = await open(transport, scopedStorage())
    try {
        await drain(session)
        flags.lost = true
        await session.apply([typedCreate])
        await drain(session)
        const anchor = rootTextCharPositions(session.document.tree().rootText!)[0]!.id
        await session.apply([{ type: 'edit-root-text', deleteKeys: [crdtIdKey(anchor)] }])
        flags.lost = false
        await drain(session)
        expect(textOf(session.document)).toBe('ealed')
        expect(attempts.every(attempt => JSON.stringify(attempt) === JSON.stringify(attempts[0]))).toBe(true)
        expect(session.pendingCount).toBe(0)
        expect(legacy).toEqual(['snapshot'])
    } finally { session.dispose() }
})

for (const stable of [false, true]) test(`ordinary actions on the same verified text can publish together (stable: ${stable})`, async () => {
    const { transport, flags, attempts, legacy, write } = relay()
    flags.nativeTextConvergence = true
    const fixture = RmDocument.empty(author)
    createRootText(fixture, {})
    insertText(fixture, null, 'AB', { authorUuid: author })
    await write(doc, page, encodeSnapshot(fixture.serialize(), { shapes: [] }))
    const session = await open(transport, scopedStorage())
    try {
        await drain(session)
        expect(session.exactTypedSaveBasis).toBeDefined()
        const [a, b] = rootTextCharPositions(session.document.tree().rootText!)
        const batch: LocalOp[] = [
            { type: 'edit-root-text', deleteKeys: [crdtIdKey(a!.id)] },
            layer('Independent layer'),
            { type: 'edit-root-text', inserts: [{ afterKey: crdtIdKey(b!.id), text: 'C' }] },
        ]
        if (stable) await session.applyStableLocalBatch(stage => batch.forEach(stage), {
            exactBasis: session.exactTypedSaveBasis!, renderedBasis: nativeTextPlanBasis(session.document),
        })
        else await session.apply(batch)
        await drain(session)
        expect(textOf(session.document)).toBe('BC')
        expect(session.document.layers().some(layer => layer.label === 'Independent layer')).toBe(true)
        expect(session.pendingCount).toBe(0)
        expect(attempts).toEqual([])
        expect(legacy).toEqual(['snapshot'])
    } finally { session.dispose() }
})

for (const paused of [false, true]) test(`an ordinary planned batch keeps its rendered text through a replacement (paused: ${paused})`, async () => {
    const { transport, flags, attempts, legacy, write } = relay()
    flags.nativeTextConvergence = true
    const native = (text: string) => {
        const document = RmDocument.empty(author)
        createRootText(document, {})
        insertText(document, null, text, { authorUuid: author })
        return document
    }
    await write(doc, page, encodeSnapshot(native('A').serialize(), { shapes: [] }))
    const store = scopedStorage()
    const session = await open(transport, store)
    const release = Promise.withResolvers<void>()
    try {
        await drain(session)
        expect(session.exactTypedSaveBasis).toBeDefined()
        const renderedBasis = nativeTextPlanBasis(session.document)
        const anchor = crdtIdKey(rootTextCharPositions(session.document.tree().rootText!)[0]!.id)
        if (paused) {
            flags.admit = flags.nativeTextConvergence = false
            await drain(session)
        }
        const exactBasis = session.exactTypedSaveBasis
        expect(!!exactBasis).toBe(!paused)
        const started = Promise.withResolvers<void>()
        const read = transport.getSnapshot!.bind(transport)
        transport.getSnapshot = async (...args) => {
            started.resolve()
            await release.promise
            return read(...args)
        }
        await session.applyStableLocalBatch(stage => {
            stage({ type: 'edit-root-text', deleteKeys: [anchor] })
            stage(layer('Local layer'))
        }, { renderedBasis, ...(exactBasis && { exactBasis }) })
        await started.promise
        const after = native('B')
        expect(crdtIdKey(rootTextCharPositions(after.tree().rootText!)[0]!.id)).toBe(anchor)
        await write(doc, page, encodeSnapshot(after.serialize(), { shapes: [] }))
        release.resolve()
        await drain(session)
        expect(textOf(session.document)).toBe('B')
        expect(session.pendingCount).toBe(2)
        expect(await session.readGuardedOutbox()).toEqual(await store.get(pending))
        expect(attempts).toEqual([])
        expect(legacy).toEqual([])
    } finally {
        release.resolve()
        session.dispose()
    }
})

test('an ahead accepted receipt does not publish a dependent suffix against a reused native identity', async () => {
    const { transport, flags, attempts, legacy, write, read } = relay()
    flags.nativeTextConvergence = true
    const store = scopedStorage()
    const session = await open(transport, store)
    try {
        await drain(session)
        flags.lost = true
        await session.apply([typedCreate])
        await drain(session)
        const anchor = rootTextCharPositions(session.document.tree().rootText!)[0]!.id
        await session.apply([{ type: 'edit-root-text', deleteKeys: [crdtIdKey(anchor)] }])
        const queued = await store.get(pending)
        const replacement = RmDocument.empty(author)
        createRootText(replacement, {})
        insertText(replacement, null, 'Other', { authorUuid: author })
        expect(rootTextCharPositions(replacement.tree().rootText!)[0]!.id).toEqual(anchor)
        await write(doc, page, encodeSnapshot(replacement.serialize(), { shapes: [] }))
        flags.lost = false
        await drain(session)
        expect(await session.readGuardedOutbox()).toEqual(queued)
        expect(session.pendingCount).toBe(2)
        expect(attempts.every(attempt => JSON.stringify(attempt) === JSON.stringify(attempts[0]))).toBe(true)
        expect(textOf(RmDocument.parse(decodeSnapshot((await read(doc, page))!.bytes).rm))).toBe('Other')
        expect(legacy).toEqual([])
    } finally { session.dispose() }
})

test('a lost exact receipt replays its original prefix and an ordinary text suffix still drains', async () => {
    const { transport, flags, attempts, legacy, read } = relay()
    const store = scopedStorage()
    let session = await open(transport, store)
    try {
        await drain(session)
        expect(session.canStageExactLayer).toBe(true)
        flags.lost = true
        await session.apply([layer('Sealed layer')])
        expect(session.document.layers().some(x => x.label === 'Sealed layer')).toBe(false)
        await session.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Later text' }] }])
        await drain(session)
        const queued = JSON.parse(new TextDecoder().decode(await store.get(pending)!))
        expect(queued.publication).toEqual(attempts[0]!)
        expect(queued.ops.map((op: LocalOp) => op.type)).toEqual(['create-layer', 'edit-root-text'])
        expect(legacy).toEqual([])
        expect((await read(doc, page))?.seq).toBe(1)

        session.dispose()
        flags.lost = false
        session = await open(transport, store, false)
        await drain(session)
        expect(attempts.every(attempt => JSON.stringify(attempt) === JSON.stringify(attempts[0]))).toBe(true)
        expect(session.document.layers().filter(x => x.label === 'Sealed layer')).toHaveLength(1)
        expect(session.document.rootTextBlock).toBeTruthy()
        expect(legacy).toEqual(['snapshot'])
        expect(await store.get(pending)).toBeNull()
    } finally { session.dispose() }
})

test('a mixed suffix behind an exact layer is archived before either ordinary write', async () => {
    const { transport, flags, attempts } = relay()
    const store = scopedStorage()
    const session = await open(transport, store)
    let appendAttempts = 0
    let snapshotAttempts = 0
    const draftPrefix = `snapshot-draft-v1/${scope}/${doc}/${page}/`
    const append = transport.appendOps!.bind(transport)
    transport.appendOps = async (...args) => {
        expect(await store.keys(draftPrefix)).toHaveLength(1)
        appendAttempts++
        return append(...args)
    }
    transport.putSnapshot = async () => {
        expect(await store.keys(draftPrefix)).toHaveLength(1)
        snapshotAttempts++
        throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'test snapshot refused' })
    }
    try {
        await drain(session)
        flags.lost = true
        await session.apply([layer('Exact layer')])
        await session.apply([stroke('shape:suffix'),
            { type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Retained suffix' }] }])
        await drain(session)
        expect(appendAttempts).toBe(0)
        expect(snapshotAttempts).toBe(0)

        flags.lost = false
        await drain(session)
        expect(appendAttempts).toBe(1)
        expect(snapshotAttempts).toBe(1)
        expect(attempts.every(attempt => JSON.stringify(attempt) === JSON.stringify(attempts[0]))).toBe(true)
        expect(session.document.layers().filter(x => x.label === 'Exact layer')).toHaveLength(1)
        const ids = await session.localSnapshotDraftIds()
        expect(ids).toHaveLength(1)
        const recovered = decodeSnapshot((await session.readLocalSnapshotDraft(ids[0]!))!)
        const text = RmDocument.parse(recovered.rm).rootTextBlock!.text
        expect(linearizeRootText(text).flatMap(p => p.spans.map(s => s.text)).join('')).toBe('Retained suffix')
        expect(recovered.overlay.shapes.map(shape => shape.shapeId)).toContain('shape:suffix')
    } finally { session.dispose() }
})

test('the cold socket shortcut needs a matching 304 and a fully scoped operation tail', async () => {
    const { transport, flags, reads, write } = relay()
    await write(doc, page, blank())
    const session = await open(transport, new MemoryStorage())
    try {
        // The first snapshot has consumed the socket shortcut. The ordinary
        // next pull is the first one allowed to certify the operation tail.
        flags.operationScope = 'another-account'
        await session.reconcile()
        expect(session.canStageExactLayer).toBe(false)
        expect(reads).toEqual([undefined, 1])

        // Use another fresh checkpoint to test renewal after a valid read.
        await write(doc, page, blank())
        flags.operationScope = scope
        await session.reconcile()
        expect(session.canStageExactLayer).toBe(true)
        await session.reconcile()
        expect(session.canStageExactLayer).toBe(true)
        flags.badCursor = true
        await session.reconcile()
        expect(session.canStageExactLayer).toBe(false)
    } finally { session.dispose() }
})

test('an explicit stale reply rebases the exact layer prefix without sending a legacy snapshot', async () => {
    const { transport, attempts, legacy, write } = relay()
    const session = await open(transport, new MemoryStorage())
    try {
        await drain(session)
        expect(session.canStageExactLayer).toBe(true)
        const peer = RmDocument.empty(author)
        peer.createLayer('Peer layer', { authorUuid: author })
        await write(doc, page, encodeSnapshot(peer.serialize(), { shapes: [] }))
        await session.apply([layer('Pilot layer')])
        await drain(session)
        expect(attempts.map(attempt => attempt.baseSeq)).toEqual([0, 1])
        expect(attempts[0]!.id).not.toBe(attempts[1]!.id)
        expect(attempts[1]!.relayEpoch).toBe(attempts[0]!.relayEpoch)
        expect(legacy).toEqual([])
        expect(session.document.layers().map(x => x.label)).toContain('Peer layer')
        expect(session.document.layers().filter(x => x.label === 'Pilot layer')).toHaveLength(1)
        expect(session.pendingCount).toBe(0)
    } finally { session.dispose() }
})

test('old pending layers and an unreadable capability still take the existing ordinary route', async () => {
    const { transport, attempts, legacy, flags } = relay()
    flags.admit = false
    const store = new MemoryStorage()
    await store.set(pending, new TextEncoder().encode(JSON.stringify([layer('Existing layer')])))
    const session = await OfflineSession.open(store, transport, doc, page, {
        onPatch() {}, retryIntervalMs: 100_000, clientId: 'old-tab', authorUuid: author,
        scopedExactSaveScope: () => scope,
    })
    try {
        await drain(session)
        await session.apply([layer('Old relay layer')])
        await drain(session)
        expect(attempts).toEqual([])
        expect(legacy).toEqual(['snapshot', 'snapshot'])
        expect(session.document.layers().map(x => x.label)).toContain('Old relay layer')
        expect(await store.get(pending)).toBeNull()
    } finally { session.dispose() }
})

test('an ordinary browser cache gets a verified body instead of using a cold 304 as a basis', async () => {
    const { transport, flags, reads, write } = relay()
    const store = new MemoryStorage()
    await write(doc, page, blank())
    let session = await open(transport, store, false)
    try {
        await drain(session)
        session.dispose()
        reads.length = 0
        const tail = Promise.withResolvers<void>()
        flags.operationDelay = tail.promise
        session = await open(transport, store)
        expect(session.canStageExactLayer).toBe(false)
        // No extra request is needed. Request the actual body in place of
        // the first cached conditional read and wait for its tail.
        expect(reads).toEqual([undefined])
        tail.resolve()
        await session.reconcile()
        expect(reads).toEqual([undefined, 1])
        expect(session.canStageExactLayer).toBe(true)
    } finally { session.dispose() }
})

test('a warmed ops-only page verifies its 204 by replaying the full log once', async () => {
    const { transport, reads, opsReads } = relay()
    await transport.appendOps!(doc, page, [encodeOp({
        op: 'delete-object', id: 'old shape', version: { ts: 1, actor: author },
    })], null)
    const store = new MemoryStorage()
    let session = await open(transport, store, false)
    try {
        await drain(session)
        session.dispose()
        reads.length = opsReads.length = 0
        session = await open(transport, store)
        await session.reconcile()
        expect(reads).toEqual([0, 0])
        expect(opsReads).toEqual([0, 1])
        expect(session.canStageExactLayer).toBe(true)
        expect(session.currentOverlay.tombstones?.['old shape']).toEqual({ ts: 1, actor: author })
    } finally { session.dispose() }
})

test('a same-URL restore with a reused sequence replaces the previous scoped page while admission is paused', async () => {
    const { transport, flags, reads, legacy, attempts, write, restore } = relay()
    const snapshot = (label: string) => {
        const native = RmDocument.empty(author)
        native.createLayer(label, { authorUuid: author })
        return encodeSnapshot(native.serialize(), { shapes: [] })
    }
    await write(doc, page, snapshot('Before restore'))
    const session = await open(transport, scopedStorage())
    try {
        await drain(session)
        expect(session.canStageExactLayer).toBe(true)
        flags.admit = false
        await session.reconcile()
        expect(session.canStageExactLayer).toBe(false)
        reads.length = 0
        await restore(snapshot('After restore'))
        await session.reconcile()
        expect(reads).toEqual([1, undefined])
        expect(session.canStageExactLayer).toBe(false)
        expect(session.document.layers().map(x => x.label)).not.toContain('Before restore')
        expect(session.document.layers().map(x => x.label)).toContain('After restore')
        await session.apply([layer('New ordinary layer')])
        await drain(session)
        expect(attempts).toEqual([])
        expect(legacy).toEqual(['snapshot'])
        expect(session.document.layers().map(x => x.label)).not.toContain('Before restore')
    } finally { session.dispose() }
})

test('an authenticated 204 replaces a warm cache from a previous nonempty relay', async () => {
    const { transport, reads, opsReads, restore, write } = relay()
    const native = RmDocument.empty(author)
    native.createLayer('Cached old layer', { authorUuid: author })
    await write(doc, page, encodeSnapshot(native.serialize(), { shapes: [] }))
    const store = scopedStorage()
    let session = await open(transport, store, false)
    try {
        await drain(session)
        expect(session.document.layers().map(x => x.label)).toContain('Cached old layer')
        session.dispose()
        await restore()
        reads.length = opsReads.length = 0
        session = await open(transport, store)
        await session.reconcile()
        expect(reads).toEqual([undefined, 0])
        expect(opsReads).toEqual([0, 0])
        expect(session.canStageExactLayer).toBe(true)
        expect(session.document.layers().map(x => x.label)).not.toContain('Cached old layer')
    } finally { session.dispose() }
})

test.each([
    'stable batch', 'overlapping applies', 'controller await', 'controller await before proof',
] as const)('ordinary native text preserves its original author after a layer save (%s)', async timing => {
    const { transport, flags, legacy, write } = relay()
    const peer = '77777777-7777-4777-a777-777777777777'
    const text = (writer: string, value: string) => {
        const doc = RmDocument.empty(writer)
        createRootText(doc)
        insertText(doc, null, value, { authorUuid: writer })
        return doc
    }
    const before = text(author, 'A')
    mergeRootTextInto(before, text(peer, 'B'))
    await write(doc, page, encodeSnapshot(before.serialize(), { shapes: [] }))
    const cold = timing === 'controller await before proof'
    flags.admit = !cold
    const session = await open(transport, scopedStorage())
    try {
        await drain(session)
        expect(session.canStageExactLayer).toBe(!cold)
        const key = rootTextCharPositions(session.document.tree().rootText!)
            .find(char => session.document.authorTable().get(char.id.part1) === author)!.id
        const edit: LocalOp = { type: 'edit-root-text', deleteKeys: [crdtIdKey(key)] }
        // Match applyRootText: capture before doing asynchronous work, then
        // enqueue only after the relay has replaced that displayed view.
        const held = timing.startsWith('controller') ? session.captureRootTextEdit(edit) : undefined
        if (cold) {
            flags.admit = true
            await write(doc, page, encodeSnapshot(before.serialize(), { shapes: [] }))
            await drain(session)
            expect(session.canStageExactLayer).toBe(true)
        }
        flags.lost = true
        const layerSave = session.apply([layer('Exact layer')])
        if (timing === 'overlapping applies') await Promise.all([layerSave, session.apply([edit])])
        else await layerSave
        await drain(session)
        if (timing === 'stable batch') await session.applyStableLocalBatch(stage => stage(edit))

        const reordered = RmDocument.parse(before.serialize())
        const remap = (id: CrdtId): CrdtId => id.part1 ? { ...id, part1: 3 - id.part1 } : id
        for (const block of reordered.blocks) {
            if (block.type === 'authorIds') block.authors = new Map([...block.authors].map(([slot, id]) => [3 - slot, id]))
            if (block.type === 'rootText') block.textItems = block.textItems.map(item => ({
                ...item, itemId: remap(item.itemId), leftId: remap(item.leftId), rightId: remap(item.rightId),
            }))
        }
        reordered.createLayer('Exact layer', { authorUuid: author })
        expect(reordered.authorTable().get(key.part1)).toBe(peer)
        await write(doc, page, encodeSnapshot(reordered.serialize(), { shapes: [] }))
        if (held) flags.admit = false
        flags.lost = false
        await drain(session)
        if (held) {
            expect(session.hasScopedLayerOutbox).toBe(false)
            expect(session.canStageExactLayer).toBe(false)
            await session.apply([held])
            await drain(session)
        }
        const final = linearizeRootText(session.document.tree().rootText!).flatMap(line => line.spans.map(span => span.text)).join('')
        expect(final).toBe('B')
        expect(session.document.layers().filter(x => x.label === 'Exact layer')).toHaveLength(1)
        expect(legacy).toEqual(['snapshot'])
        expect(session.pendingCount).toBe(0)
    } finally { session.dispose() }
})

test('local storage failure does not send an exact layer before its raw prefix is durable', async () => {
    const { transport, attempts, legacy } = relay()
    const store = scopedStorage()
    const write = store.setStrict.bind(store)
    let unavailable = true
    store.setStrict = async (...args) => {
        if (unavailable) throw new Error('test storage failure')
        return write(...args)
    }
    const session = await open(transport, store)
    try {
        await drain(session)
        await expect(session.apply([layer('Awaiting disk')])).rejects.toThrow('test storage failure')
        await drain(session)
        expect(await store.get(pending)).toBeNull()
        expect(attempts).toEqual([])
        expect(session.pendingCount).toBe(1)
        unavailable = false
        await session.savePending()
        await drain(session)
        expect(legacy).toEqual([])
        expect(attempts).toHaveLength(1)
        expect(session.document.layers().map(layer => layer.label)).toContain('Awaiting disk')
    } finally { session.dispose() }
})

test('ordinary ink can advance the local view and the next pull requalifies future layer saves', async () => {
    const { transport, reads, attempts, write } = relay()
    await write(doc, page, blank())
    const session = await open(transport, new MemoryStorage())
    try {
        await drain(session)
        expect(session.canStageExactLayer).toBe(true)
        reads.length = 0
        await session.apply([stroke('shape:next')])
        await drain(session)
        expect(reads.filter(value => value === undefined)).toHaveLength(1)
        expect(session.canStageExactLayer).toBe(true)
        expect(session.currentOverlay.shapes.map(shape => shape.shapeId)).toEqual(['shape:next'])
        await session.apply([layer('After ordinary ink')])
        await drain(session)
        expect(attempts).toHaveLength(1)
        expect(session.document.layers().map(layer => layer.label)).toContain('After ordinary ink')
    } finally { session.dispose() }
})

test('a stable opaque 204 tail stays readable without repeatedly replaying from zero', async () => {
    const { transport, opsReads } = relay()
    await transport.appendOps!(doc, page, [new TextEncoder().encode('{"op":"future-opaque"}')], null)
    const session = await open(transport, new MemoryStorage())
    try {
        await drain(session)
        for (let i = 0; i < 3; i++) {
            await session.apply([stroke(`shape:${i}`)])
            await drain(session)
        }
        expect(session.canStageExactLayer).toBe(false)
        expect(opsReads[0]).toBe(0)
        expect(opsReads.slice(1).every(cursor => cursor >= 1)).toBe(true)
        expect(session.currentOverlay.shapes).toHaveLength(3)
    } finally { session.dispose() }
})
