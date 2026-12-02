import { expect, test } from 'bun:test'
import { RmDocument, createRootText, insertText, mergeRootTextInto, crdtIdKey, rootTextCharPositions,
    linearizeRootText, type CrdtId } from '@weft/rm-format'
import type { RootTextEdit } from '../src/apply-ops'
import { FakeDaemon } from '../src/fake-daemon'
import { OfflineSession, type SyncStatus } from '../src/offline-session'
import { decodeSnapshot, encodeSnapshot } from '../src/snapshot'
import { MemoryStorage, type StorageEntry } from '../src/storage'

const doc = 'scoped-doc', page = 'scoped-page'
const author = 'aaaaaaaa-0000-4000-a000-000000000001'
const peer = 'bbbbbbbb-0000-4000-b000-000000000002'
const other = 'cccccccc-0000-4000-a000-000000000003'
const owner = 'original-scope'
const pending = 'page/' + doc + '/' + page + '/pending/' + author

function notebook(writer: string, value: string): RmDocument {
    const native = RmDocument.empty(writer)
    createRootText(native)
    insertText(native, null, value, { authorUuid: writer })
    return native
}

function readText(native: RmDocument): string {
    return linearizeRootText(native.tree().rootText!).flatMap(p => p.spans.map(s => s.text)).join('')
}

function snapshot(native: RmDocument): Uint8Array {
    return encodeSnapshot(native.serialize(), { shapes: [] })
}

class DraftDisk extends MemoryStorage {
    async setPairStrict(first: StorageEntry, second: readonly [string, Uint8Array | null], mayWrite?: () => boolean) {
        if (mayWrite && !mayWrite()) return
        if (second[1]) await this.setPair(first, [second[0], second[1]])
        else await this.setAndDelete(first[0], first[1], second[0])
    }
}

function testPeer() {
    const daemon = FakeDaemon.withMissingPage(doc, page)
    daemon.subscribe = () => () => {}
    const seed = daemon.putSnapshot.bind(daemon)
    const remote = async () => RmDocument.parse(decodeSnapshot((await daemon.getSnapshot(doc, page))!.bytes).rm)
    return { daemon, seed, remote }
}

function open(daemon: FakeDaemon, disk: MemoryStorage, scope = () => owner, onStatus?: (status: SyncStatus) => void) {
    return OfflineSession.open(disk, daemon, doc, page, {
        authorUuid: author, clientId: author, snapshotRecoveryScope: scope, retryIntervalMs: 100_000,
        onPatch() {}, ...(onStatus && { onStatus }),
    })
}

async function drain(session: OfflineSession): Promise<void> {
    for (let i = 0; i < 4; i++) await session.reconcile()
}

function reuseSlot(bytes: Uint8Array, keepAuthor: boolean): Uint8Array {
    const decoded = decodeSnapshot(bytes)
    const competing = RmDocument.parse(decoded.rm)
    for (const block of competing.blocks) {
        if (block.type === 'authorIds' && !keepAuthor) {
            block.authors = new Map([...block.authors].map(([slot, id]) => [slot, id === author ? peer : id]))
        } else if (block.type === 'rootText') {
            block.textItems = block.textItems.map(item => item.value === ' first' ? { ...item, value: ' peers' } : item)
        }
    }
    return snapshot(competing)
}

test.each([
    'refused and reassigned', 'unconfirmed and reassigned', 'merged and reassigned',
    'rendered basis reassigned', 'unchanged success', 'accepted with lost reply', 'merged with unchanged text',
] as const)('ordinary text preserves a dependent draft across its predecessor (%s)', async cut => {
    const { daemon, seed, remote } = testPeer()
    await seed(doc, page, snapshot(notebook(author, 'Original')))
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let first = true
    class Disk extends DraftDisk {
        override async setPairStrict(...args: Parameters<DraftDisk['setPairStrict']>) {
            if (first) {
                first = false
                entered.resolve()
                await release.promise
            }
            await super.setPairStrict(...args)
        }
    }
    const disk = new Disk(), writes: Uint8Array[] = []
    const changed = cut.endsWith('reassigned')
    const usesBasis = cut === 'rendered basis reassigned'
    daemon.putSnapshot = async (d, p, bytes) => {
        writes.push(bytes)
        if (writes.length === 1) {
            const accepted = await seed(d, p, changed ? reuseSlot(bytes, usesBasis) : bytes)
            if (usesBasis || cut === 'refused and reassigned' || cut.startsWith('unconfirmed') || cut === 'accepted with lost reply') {
                throw new Error('snapshot was not confirmed to this browser')
            }
            if (cut.startsWith('merged')) return { ...accepted, merged: true }
            return accepted
        }
        return seed(d, p, bytes)
    }
    let selected = owner
    let status: SyncStatus | undefined
    let session = await open(daemon, disk, () => selected, value => { status = value })
    try {
        await session.reconcile()
        const last = () => crdtIdKey(rootTextCharPositions(session.document.tree().rootText!).at(-1)!.id)
        await session.apply([{ type: 'edit-root-text', inserts: [{ afterKey: last(), text: ' first' }] }])
        await entered.promise
        expect(readText(session.document)).toBe('Original first')
        const key = last()
        const basis = usesBasis ? session.captureRootTextBasis([key]) : undefined
        const text: RootTextEdit = { type: 'edit-root-text', inserts: [{ afterKey: key, text: ' second' }] }
        const later = basis ? undefined : session.apply([text])
        release.resolve()
        await later
        if (basis) {
            await drain(session)
            expect(readText(session.document)).toBe('Original peers')
            await session.apply([session.captureRootTextEdit(text, basis)])
            session.releaseCapturedRootText(basis)
        }
        await drain(session)

        if (!changed) {
            expect(writes).toHaveLength(2)
            expect(readText(await remote())).toBe('Original first second')
            expect(session.pendingCount).toBe(0)
            return
        }
        expect(writes).toHaveLength(1)
        expect(readText(await remote())).toBe('Original peers')
        expect(readText(session.document)).toBe('Original peers')
        expect(status).toMatchObject({ state: 'error', detail: expect.stringContaining('Download queued changes') })
        const untouched = await disk.get(pending)
        expect(untouched).toBeTruthy()
        const queued = JSON.parse(new TextDecoder().decode(untouched!)).ops[0]
        expect(queued.expectedTextBasis).toMatch(/^sha256-v1:/)
        expect(queued.inserts[0].afterKey).toStartWith(author + '@')
        expect(queued.inserts[0].text).toBe(' second')
        expect(await session.readGuardedOutbox()).toEqual(untouched)
        if (cut === 'refused and reassigned') {
            const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
            const read = disk.get.bind(disk)
            disk.get = async key => {
                const bytes = await read(key)
                if (key === pending) {
                    started.resolve()
                    await finish.promise
                }
                return bytes
            }
            const downloading = session.readGuardedOutbox()
            await started.promise
            selected = 'other-scope'
            finish.resolve()
            expect(await downloading).toBeNull()
            disk.get = read
        }
        selected = 'other-scope'
        expect(await session.readGuardedOutbox()).toBeNull()
        selected = owner
        await session.disposeAndDrainLocalWrites()
        session = await open(daemon, disk, () => selected)
        await drain(session)
        expect(writes).toHaveLength(1)
        expect(await session.readGuardedOutbox()).toEqual(untouched)
        expect(session.pendingCount).toBe(1)
    } finally {
        release.resolve()
        await session.disposeAndDrainLocalWrites()
    }
})

function reorderAuthors(native: RmDocument): RmDocument {
    const reordered = RmDocument.parse(native.serialize())
    const ref = (id: CrdtId): CrdtId => id.part1 ? { ...id, part1: 3 - id.part1 } : id
    for (const block of reordered.blocks) {
        if (block.type === 'authorIds') block.authors = new Map([...block.authors].map(([slot, id]) => [3 - slot, id]))
        if (block.type === 'rootText') block.textItems = block.textItems.map(item => ({
            ...item, itemId: ref(item.itemId), leftId: ref(item.leftId), rightId: ref(item.rightId),
        }))
    }
    return reordered
}

test.each([false, true])('a committed ordinary anchor survives reorder and unrelated native insertion: %s', async insert => {
    const { daemon, seed, remote } = testPeer()
    const native = notebook(author, 'A')
    mergeRootTextInto(native, notebook(peer, 'B'))
    await seed(doc, page, snapshot(native))
    const session = await open(daemon, new DraftDisk())
    try {
        await session.reconcile()
        const target = rootTextCharPositions(session.document.tree().rootText!).find(char =>
            session.document.authorTable().get(char.id.part1) === author)!.id
        const captured = session.captureRootTextEdit({ type: 'edit-root-text', deleteKeys: [crdtIdKey(target)] })
        const changed = reorderAuthors(native)
        expect(changed.authorTable().get(target.part1)).toBe(peer)
        if (insert) insertText(changed, null, 'C', { authorUuid: other })
        await seed(doc, page, snapshot(changed))
        await session.apply([captured])
        await drain(session)
        expect([...readText(await remote())].sort().join('')).toBe(insert ? 'BC' : 'B')
        expect(captured.expectedTextBasis).toBeUndefined()
        expect(session.pendingCount).toBe(0)
    } finally { await session.disposeAndDrainLocalWrites() }
})

test('a scoped stable planner stores portable references and does not republish a legacy numeric record', async () => {
    const { daemon, seed, remote } = testPeer()
    const storage = new DraftDisk()
    await seed(doc, page, snapshot(notebook(author, 'A')))
    let session = await open(daemon, storage)
    try {
        await session.reconcile()
        const last = crdtIdKey(rootTextCharPositions(session.document.tree().rootText!).at(-1)!.id)
        await session.applyStableLocalBatch(stage => {
            stage({ type: 'edit-root-text', inserts: [{ afterKey: last, text: 'B' }] })
        })
        await drain(session)
        expect(readText(await remote())).toBe('AB')
        await session.disposeAndDrainLocalWrites()

        const legacy: RootTextEdit = { type: 'edit-root-text', deleteKeys: [last] }
        const untouched = new TextEncoder().encode(JSON.stringify([legacy]))
        await storage.set(pending, untouched)
        session = await open(daemon, storage)
        await drain(session)
        expect(readText(await remote())).toBe('AB')
        expect(readText(session.document)).toBe('AB')
        expect(await session.readGuardedOutbox()).toEqual(untouched)
    } finally { await session.disposeAndDrainLocalWrites() }
})
