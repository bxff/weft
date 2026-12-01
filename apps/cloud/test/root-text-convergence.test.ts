import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    ANCHOR_TEXT_END, BlockType, ParagraphStyle, RmDocument, RootTextIdentityConflict, crdtId,
    createRootText, deleteText, insertText, linearizeRootText, lww, rootTextCharPositions,
    setParagraphStyle,
} from '@weft/rm-format'
import { encodeOp, encodeSnapshot, HttpTransport, MemoryStorage, OfflineSession } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { CloudStore } from '../src/store'

const user = 'text-test'
const notebook = 'notebook'
const page = 'page'
const tablet = 'aaaaaaaa-0000-4000-a000-000000000001'
const web = 'bbbbbbbb-0000-4000-a000-000000000001'
const peer = 'cccccccc-0000-4000-a000-000000000001'
const overlay = { shapes: [] }
const temporary: string[] = []

afterEach(() => {
    for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'weft-text-'))
    temporary.push(dir)
    const path = join(dir, 'store.db')
    const store = new CloudStore(path)
    const doc = RmDocument.empty(tablet)
    createRootText(doc)
    const anchor = insertText(doc, null, 'A🪶Z', { authorUuid: tablet })
    const nodes = ['Character anchor', 'End anchor'].map(label => {
        const layer = doc.createLayer(label, { authorUuid: tablet })
        return doc.blocks.find(block => block.type === 'treeNode' && block.nodeId.part2 === layer.part2)!
    })
    for (const [i, node] of nodes.entries()) {
        if (node.type !== 'treeNode') throw new Error('Expected anchor layer')
        node.anchorId = lww(node.nodeId, i === 0 ? anchor : ANCHOR_TEXT_END)
        node.anchorType = lww(node.nodeId, 0)
        node.anchorThreshold = lww(node.nodeId, 0)
        node.anchorOriginX = lww(node.nodeId, 100)
    }
    store.putSnapshot(user, notebook, page, encodeSnapshot(doc.serialize(), overlay))
    return { store, path, initial: head(store), anchor }
}

const head = (store: CloudStore) => store.reconstructDevicePage(user, notebook, page)
const positions = (doc: RmDocument) => rootTextCharPositions(doc.tree().rootText!).filter(position => !position.deleted)
const publish = (store: CloudStore, doc: RmDocument, revision: string) =>
    store.putSnapshotMerged(user, notebook, page, encodeSnapshot(doc.serialize(), overlay), revision)
const native = (store: CloudStore, doc: RmDocument, revision: string) =>
    store.applyDevicePut(user, notebook, page, doc.serialize(), revision)
const rendered = (doc: RmDocument) =>
    linearizeRootText(doc.tree().rootText!).map(p => p.spans.map(s => s.text).join('')).join('\n')

function fork(bytes: Uint8Array, authorUuid: string, value: string) {
    const doc = RmDocument.parse(bytes)
    const start = insertText(doc, positions(doc)[0]!.id, value, { authorUuid })
    return { doc, start }
}

test.each(['web', 'tablet'])('same-gap text survives %s-first delivery and retries', (first) => {
    const { store, initial, anchor } = fixture()
    const browser = fork(initial.bytes, web, '[WEB]')
    const device = fork(initial.bytes, tablet, '[TABLET]')
    if (first === 'web') {
        publish(store, browser.doc, initial.revision)
        expect(native(store, device.doc, initial.revision).merged).toBe(true)
    } else {
        native(store, device.doc, initial.revision)
        expect(publish(store, browser.doc, initial.revision).merged).toBe(true)
    }
    for (const retry of ['none', 'native', 'browser']) {
        if (retry === 'native') native(store, device.doc, initial.revision)
        if (retry === 'browser') publish(store, browser.doc, initial.revision)
        const result = RmDocument.parse(head(store).bytes)
        expect(rendered(result)).toBe('A[TABLET][WEB]🪶Z')
        expect(result.anchoredGroups().map(group => group.anchorId)).toEqual([anchor, ANCHOR_TEXT_END])
        for (const item of result.rootTextBlock!.textItems) {
            expect(item.leftId.part2).toBeLessThan(item.itemId.part2)
        }
    }
    native(store, device.doc, initial.revision)
    const settled = head(store)
    expect(native(store, device.doc, initial.revision)).toMatchObject({
        revision: settled.revision, changed: false,
    })
    expect(head(store)).toEqual(settled)
})

test.each(['web', 'tablet'])('a stale %s deletion follows only its own re-clocked run through compaction and restart', (first) => {
    const { store, path, initial } = fixture()
    const firstAuthor = first === 'web' ? web : tablet
    const old = fork(initial.bytes, firstAuthor, '\nrepeat🪶')
    const secondAuthor = first === 'web' ? tablet : web
    const second = fork(initial.bytes, secondAuthor, '\nrepeat🪶')
    setParagraphStyle(old.doc, old.start, ParagraphStyle.BULLET, { authorUuid: firstAuthor })
    setParagraphStyle(second.doc, second.start, ParagraphStyle.HEADING, { authorUuid: secondAuthor })
    const saveOld = first === 'web' ? publish : native
    const saveOther = first === 'web' ? native : publish
    saveOld(store, old.doc, initial.revision)
    const olderRevision = head(store).revision
    saveOther(store, second.doc, initial.revision)
    store.appendOps(user, notebook, page, [encodeOp({
        op: 'delete-object', id: 'unrelated-shape', version: { ts: 1, actor: web },
    })], web)
    expect(store.compact(user, notebook, page).snapshotSeq).toBeNumber()
    const restarted = new CloudStore(path)
    const merged = RmDocument.parse(head(restarted).bytes)
    expect(rendered(merged).match(/repeat🪶/g)).toHaveLength(2)
    const mergedPositions = positions(merged)
    const relocated = mergedPositions.find(position => position.id.part2 !== old.start.part2
        && merged.authorTable().get(position.id.part1) === firstAuthor && position.offset === -1)!
    expect(relocated).toBeDefined()
    expect(merged.rootTextBlock!.text.styles.get(`${relocated.id.part1}:${relocated.id.part2}`)?.value)
        .toBe(ParagraphStyle.BULLET)
    const ids = positions(old.doc).filter(position => position.id.part1 === old.start.part1
        && position.id.part2 >= old.start.part2
        && position.id.part2 < old.start.part2 + [...'\nrepeat🪶'].length).map(position => position.id)
    deleteText(old.doc, ids)
    saveOld(restarted, old.doc, olderRevision)
    expect(rendered(RmDocument.parse(head(restarted).bytes))).toBe('A\nrepeat🪶🪶Z')
    // Replaying the original concurrent edit cannot resurrect the deletion.
    saveOther(restarted, second.doc, initial.revision)
    expect(rendered(RmDocument.parse(head(restarted).bytes))).toBe('A\nrepeat🪶🪶Z')
})

test.each(['web', 'tablet'])('a concurrently retargeted text anchor survives %s-first delivery', (first) => {
    const { store, initial } = fixture()
    const browser = fork(initial.bytes, web, '[WEB]')
    const device = fork(initial.bytes, tablet, '[TABLET]')
    const node = browser.doc.blocks.find(block => block.type === 'treeNode' && block.anchorId?.value.part1 === 1)
    if (node?.type !== 'treeNode') throw new Error('Expected a character anchor')
    const stamp = crdtId(browser.start.part1, browser.doc.maxClock() + 1)
    node.anchorId = lww(stamp, browser.start)
    node.anchorOriginX = lww(stamp, 200)
    if (first === 'web') {
        publish(store, browser.doc, initial.revision)
        native(store, device.doc, initial.revision)
    } else {
        native(store, device.doc, initial.revision)
        publish(store, browser.doc, initial.revision)
    }
    const merged = RmDocument.parse(head(store).bytes)
    const anchor = merged.anchoredGroups().find(group => group.nodeId.part2 === node.nodeId.part2)!
    expect(merged.authorTable().get(anchor.anchorId.part1)).toBe(web)
    expect(merged.rootTextBlock!.textItems.find(item =>
        item.itemId.part1 === anchor.anchorId.part1 && item.itemId.part2 === anchor.anchorId.part2,
    )?.value).toBe('[WEB]')
    expect(anchor.originX).toBe(200)
})

test('three independently authored equal inserts converge by identity and remain distinct', () => {
    const states = []
    const orders = [
        [tablet, web, peer], [tablet, peer, web], [web, tablet, peer],
        [web, peer, tablet], [peer, tablet, web], [peer, web, tablet],
    ]
    for (const order of orders) {
        const { store, initial } = fixture()
        const branches = order.map(author => fork(initial.bytes, author, 'same').doc)
        for (const [i, author] of order.entries()) {
            const save = i === 1 ? native : publish
            save(store, branches[i]!, initial.revision)
        }
        const settled = head(store)
        for (let i = 0; i < 3; i++) {
            expect(native(store, branches[1]!, initial.revision)).toMatchObject({
                revision: settled.revision, changed: false, merged: true,
            })
        }
        const merged = RmDocument.parse(settled.bytes)
        expect(rendered(merged)).toBe('Asamesamesame🪶Z')
        for (const item of merged.rootTextBlock!.textItems) {
            expect(item.leftId.part2).toBeLessThan(item.itemId.part2)
        }
        const authors = merged.authorTable()
        states.push(positions(merged).slice(1, 13).map(({ id }) => authors.get(id.part1)))
    }
    for (const state of states) expect(state).toEqual(states[0])
})

test('equal runs by the same author remain separate when the operation clocks differ', () => {
    const { store, initial } = fixture()
    const older = fork(initial.bytes, web, 'same')
    const newer = fork(initial.bytes, web, 'same')
    const run = newer.doc.rootTextBlock!.textItems.find(item => item.itemId === newer.start)!
    run.itemId = crdtId(newer.start.part1, newer.start.part2 + 8)
    publish(store, newer.doc, initial.revision)
    publish(store, older.doc, initial.revision)
    publish(store, older.doc, initial.revision)
    expect(rendered(RmDocument.parse(head(store).bytes))).toBe('Asamesame🪶Z')
})

test('an unprovable legacy deletion leaves the current and previous copies recoverable', () => {
    const { store, initial } = fixture()
    const original = fork(initial.bytes, web, 'same')
    publish(store, original.doc, initial.revision)
    const originalRevision = head(store).revision
    const legacy = fork(initial.bytes, web, 'same')
    const run = legacy.doc.rootTextBlock!.textItems.find(item => item.itemId === legacy.start)!
    run.itemId = crdtId(legacy.start.part1, legacy.start.part2 + 12)
    // Simulate a checkpoint produced before relocated identities were retained.
    store.putSnapshot(user, notebook, page, encodeSnapshot(legacy.doc.serialize(), overlay))
    const stored = head(store)
    const oldIds = positions(original.doc).filter(position => position.id.part1 === original.start.part1)
        .map(position => position.id)
    deleteText(original.doc, oldIds)
    expect(() => publish(store, original.doc, originalRevision)).toThrow(RootTextIdentityConflict)
    expect(head(store)).toEqual(stored)
    expect(rendered(RmDocument.parse(stored.bytes))).toBe('Asame🪶Z')
    expect(rendered(original.doc)).toBe('A🪶Z')
})

test('a clone cannot erase a different concurrent character with the same author and clock', () => {
    const { store, initial } = fixture()
    const accepted = fork(initial.bytes, web, 'X')
    const clone = fork(initial.bytes, web, 'Y')
    expect(clone.start).toEqual(accepted.start)
    deleteText(clone.doc, [clone.start])
    publish(store, accepted.doc, initial.revision)
    const stored = head(store)
    expect(() => native(store, clone.doc, initial.revision)).toThrow(RootTextIdentityConflict)
    expect(head(store)).toEqual(stored)
    expect(rendered(RmDocument.parse(stored.bytes))).toBe('AX🪶Z')
})

test('a cloned character with identical text but a different position is a conflict', () => {
    const { store, initial } = fixture()
    const first = fork(initial.bytes, web, 'X')
    const clone = RmDocument.parse(initial.bytes)
    const newId = insertText(clone, positions(clone).at(-1)!.id, 'X', { authorUuid: web })
    expect(newId).toEqual(first.start)
    publish(store, first.doc, initial.revision)
    const stored = head(store)
    expect(() => native(store, clone, initial.revision)).toThrow(RootTextIdentityConflict)
    expect(head(store)).toEqual(stored)
})

test('a page using relocated text IDs rejects uncertain changes without an exact base', () => {
    const { store, initial } = fixture()
    publish(store, fork(initial.bytes, web, 'before').doc, initial.revision)
    native(store, fork(initial.bytes, tablet, 'next').doc, initial.revision)
    const stored = head(store)
    const edited = fork(stored.bytes, peer, 'new')
    expect(() => publish(store, edited.doc, '')).toThrow(RootTextIdentityConflict)
    expect(head(store)).toEqual(stored)
    publish(store, edited.doc, stored.revision)
    expect(rendered(RmDocument.parse(head(store).bytes))).toContain('new')
})

test('successive browser text edits verify the exact published checkpoint without repainting', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, db: ':memory:' })
    const store = relay.store
    const transport = new HttpTransport({
        baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}`,
    })
    let session: OfflineSession | undefined
    try {
        const seed = RmDocument.empty(tablet)
        createRootText(seed)
        insertText(seed, null, 'AZ', { authorUuid: tablet })
        store.putSnapshot(user, notebook, page, encodeSnapshot(seed.serialize(), overlay))
        const initial = head(store)
        publish(store, fork(initial.bytes, web, 'one').doc, initial.revision)
        native(store, fork(initial.bytes, tablet, 'two').doc, initial.revision)
        const bases: (string | undefined)[] = []
        const putSnapshot = transport.putSnapshot.bind(transport)
        transport.putSnapshot = async (...args) => {
            bases.push(args[3])
            return putSnapshot(...args)
        }
        const paints: string[] = []
        session = await OfflineSession.open(new MemoryStorage(), transport, notebook, page, {
            clientId: 'test-browser', authorUuid: peer, retryIntervalMs: 100_000,
            onPatch: patch => paints.push(patch.type),
        })
        await session.reconcile()
        paints.length = 0
        const firstBase = head(store).revision
        await session.apply([{ type: 'edit-root-text', inserts: [{ afterKey: null, text: 'first-' }] }])
        await session.reconcile()
        const secondBase = head(store).revision
        expect(secondBase).not.toBe(firstBase)
        await session.apply([{ type: 'edit-root-text', inserts: [{ afterKey: null, text: 'second-' }] }])
        await session.reconcile()
        expect(bases).toEqual([firstBase, secondBase])
        expect(rendered(RmDocument.parse(head(store).bytes))).toBe('second-first-AtwooneZ')
        expect(paints).not.toContain('document-replaced')
    } finally {
        await session?.dispose()
        transport.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('an opaque competing root text block refuses the write without changing the checkpoint', () => {
    const { store, initial } = fixture()
    const snapshot = RmDocument.parse(initial.bytes)
    snapshot.blocks.push({
        type: 'raw', blockType: BlockType.RootText, version: { min: 99, current: 99 },
        data: Uint8Array.of(9, 7, 4), extraData: new Uint8Array(), parseError: null,
    })
    store.putSnapshot(user, notebook, page, encodeSnapshot(snapshot.serialize(), overlay))
    const stored = head(store)
    const stale = fork(initial.bytes, web, 'independent edit').doc
    expect(() => native(store, stale, initial.revision)).toThrow(RootTextIdentityConflict)
    expect(head(store)).toEqual(stored)
})
