import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    ANCHOR_TEXT_END, BlockType, ParagraphStyle, Pen, PenColor, RmDocument, RootTextIdentityConflict, crdtId,
    createRootText, deleteText, insertText, linearizeRootText, lww, rootTextCharPositions,
    setParagraphStyle,
} from '@weft/rm-format'
import { decodeSnapshot, encodeOp, encodeSnapshot, encodeSnapshotBatch, EngineFailure, HttpTransport, MemoryStorage, nativeTextPlanBasis, OfflineSession, SNAPSHOT_BATCH_CONTENT_TYPE } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { CloudStore, UnsupportedEraseFold } from '../src/store'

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
    const store = new CloudStore(path, { nativeTextConvergence: true })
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

test.each(['web', 'tablet', 'browser after editor checkpoint'])('a stale deletion follows only its own re-clocked run through compaction and restart (%s)', (scenario) => {
    const first = scenario === 'tablet' ? 'tablet' : 'web'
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
    const suffix = scenario === 'browser after editor checkpoint' ? '!' : ''
    if (suffix) {
        const basis = head(store)
        const updated = RmDocument.parse(basis.bytes)
        insertText(updated, positions(updated).at(-1)!.id, suffix, { authorUuid: peer })
        const bytes = updated.serialize()
        const sha = (value: Uint8Array) => new Bun.CryptoHasher('sha256').update(value).digest('hex')
        const result = store.applyDevicePut(user, notebook, page, bytes, basis.revision, 'editor', undefined, true, {
            baseSha256: sha(basis.bytes), historyToken: store.mintDeviceToken(user, 'editor'), captureId: sha(bytes),
            editorResult: { input: bytes, inputAssets: [], outputAssets: [], inputAssetBytes: new Map(),
                directSave: true, basisRevision: basis.revision, basisSha256: sha(basis.bytes), admit: () => null },
        })
        expect(result.nativeSha256).toBe(sha(bytes))
        const aliases = store.guardedTextAliases(user, notebook, page, Number(basis.revision.split('+')[1]))
        expect(Object.keys(aliases!)).not.toHaveLength(0)
        expect(store.guardedTextAliases(user, notebook, page, Number(result.revision.split('+')[1]))).toEqual(aliases)
    }
    store.appendOps(user, notebook, page, [encodeOp({
        op: 'delete-object', id: 'unrelated-shape', version: { ts: 1, actor: web },
    })], web)
    expect(store.compact(user, notebook, page).snapshotSeq).toBeNumber()
    const restarted = new CloudStore(path, { nativeTextConvergence: true })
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
    expect(rendered(RmDocument.parse(head(restarted).bytes))).toBe('A\nrepeat🪶🪶Z' + suffix)
    // Replaying the original concurrent edit cannot resurrect the deletion.
    saveOther(restarted, second.doc, initial.revision)
    expect(rendered(RmDocument.parse(head(restarted).bytes))).toBe('A\nrepeat🪶🪶Z' + suffix)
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

test.each(['web', 'tablet'])('an explicit %s deletion can edit a protected text value on the verified base', (writer) => {
    const { store } = fixture()
    const doc = RmDocument.empty(tablet)
    createRootText(doc)
    const initialId = insertText(doc, null, '\uFEFFNotebook', { authorUuid: tablet })
    store.putSnapshot(user, notebook, page, encodeSnapshot(doc.serialize(), overlay))
    const initial = head(store)
    const branch = RmDocument.parse(initial.bytes)
    expect(branch.rootTextBlock!.textItems[0]!.valueWire).toBeDefined()
    deleteText(branch, [initialId])
    const save = writer === 'web' ? publish : native
    save(store, branch, initial.revision)
    const stored = RmDocument.parse(head(store).bytes)
    expect(rendered(stored)).toBe('otebook')
    expect(stored.rootTextBlock!.textItems.some(item => item.valueWire)).toBe(false)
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

test.each(['legacy', 'guarded', 'recoverable'] as const)('an unprovable deletion leaves both copies recoverable (%s)', mode => {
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
    const submit = () => {
        if (mode === 'legacy') return publish(store, original.doc, originalRevision)
        const batch = { snapshot: encodeSnapshot(original.doc.serialize(), overlay), deltas: [], author: web }
        return store.publishSnapshot(user, notebook, page, encodeSnapshotBatch(batch), {
            id: crypto.randomUUID(), baseSeq: Number(originalRevision.split('+')[1]),
            nativeTextRequired: true, ...(mode === 'recoverable' && { ordinaryBase: originalRevision }),
        }, () => null, batch)
    }
    expect(submit).toThrow(RootTextIdentityConflict)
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

test('a guarded snapshot proves tracked text ancestry without certifying its ink tail', async () => {
    const { store, path, initial } = fixture()
    publish(store, fork(initial.bytes, web, '[web]').doc, initial.revision)
    native(store, fork(initial.bytes, tablet, '[tablet]').doc, initial.revision)
    const lineageHead = head(store)
    const inked = RmDocument.parse(lineageHead.bytes)
    const item = inked.appendLine({
        kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
        startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
        points: [{ x: 10, y: 20, width: 8, speed: 0, direction: 0, pressure: 127 }],
    }, { authorUuid: tablet })
    native(store, inked, lineageHead.revision)
    const baseSeq = store.compact(user, notebook, page).snapshotSeq
    const base = head(store)
    const incoming = fork(base.bytes, peer, '[guarded]').doc
    const line = incoming.blocks.find(block => block.type === 'sceneLineItem')
    if (line?.type !== 'sceneLineItem' || !line.line) throw new Error('Missing synthetic stroke')
    line.line.points[0]!.x = 91
    store.appendOps(user, notebook, page, [encodeOp({
        op: 'tombstone', id: { author: tablet, clock: item.itemId.part2 },
    })], web)
    expect(store.latestSnapshotSeq(user, notebook, page)).toBe(baseSeq)
    const erasedHead = head(store)
    // The stored snapshot is a valid text ancestor, but falsely treating it
    // as the observed ink base would reject this mixed snapshot publication.
    expect(() => publish(store, incoming, base.revision)).toThrow('A removed stroke ID was reused for different ink')
    expect(head(store)).toEqual(erasedHead)

    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const epoch = '1c1692a8-5f30-4caf-8386-2b7ac53897ef'
    const nextEpoch = 'ebd576a9-04b1-4f78-b305-eae6b6d924ac'
    let relay = startCloud({ port: 0, nativeTextConvergence: true, db: path, guardedSaveEpoch: epoch })
    try {
        const packet = encodeSnapshotBatch({ snapshot: encodeSnapshot(incoming.serialize(), overlay), deltas: [], author: peer })
        const headers = {
            authorization: `Bearer dev:${user}`, 'content-type': SNAPSHOT_BATCH_CONTENT_TYPE,
            'x-weft-save-epoch': epoch, 'x-snapshot-publication-id': crypto.randomUUID(),
            'x-snapshot-base-seq': String(baseSeq), connection: 'close',
        }
        const submit = () => fetch(`http://127.0.0.1:${relay.port}/api/documents/${notebook}/pages/${page}/snapshot-batch`, {
            method: 'POST', headers, body: packet as unknown as BodyInit,
        })
        const saved = await submit()
        expect(saved.status, await saved.clone().text()).toBe(200)
        const receipt = await saved.json()
        const landed = RmDocument.parse(head(store).bytes)
        expect(rendered(landed).match(/\[guarded\]/g)).toHaveLength(1)
        expect(rendered(landed)).toContain('[tablet]')
        expect(rendered(landed)).toContain('[web]')
        expect(landed.blocks.filter(block => block.type === 'sceneLineItem' && block.deletedLength === 0)).toEqual([])
        store.compact(user, notebook, page)
        const beforeRestart = head(store)
        const feed = store.changesSince(user, 0)
        relay.stop()
        relay = startCloud({ port: 0, nativeTextConvergence: true, db: path, guardedSaveEpoch: nextEpoch })
        const retried = await submit()
        expect(retried.status).toBe(200)
        expect(retried.headers.get('x-weft-snapshot-authority')).toBe(nextEpoch)
        expect(await retried.json()).toEqual(receipt)
        expect(head(relay.store)).toEqual(beforeRestart)
        expect(relay.store.changesSince(user, 0)).toEqual(feed)
        const history = relay.store.getSnapshotBytes(user, notebook, page, baseSeq, true)!
        expect(rendered(RmDocument.parse(decodeSnapshot(history).rm))).toBe(rendered(RmDocument.parse(base.bytes)))
        const continued = fork(beforeRestart.bytes, peer, '[after restart]')
        expect(() => publish(relay.store, continued.doc, '')).toThrow(RootTextIdentityConflict)
        publish(relay.store, continued.doc, beforeRestart.revision)
        expect(rendered(RmDocument.parse(head(relay.store).bytes))).toContain('[after restart]')
    } finally {
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('an older guarded snapshot can merge only root text without replacing current ink or overlay', async () => {
    const { store, path, initial } = fixture()
    const inked = RmDocument.parse(initial.bytes)
    const addLine = (doc: RmDocument, x: number) => doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
        startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
        points: [{ x, y: 20, width: 8, speed: 0, direction: 0, pressure: 127 }],
    }, { authorUuid: tablet })
    const removed = addLine(inked, 10)
    native(store, inked, initial.revision)
    const baseSeq = store.compact(user, notebook, page).snapshotSeq
    const base = head(store)
    const baseSnapshot = decodeSnapshot(store.getSnapshotBytes(user, notebook, page, baseSeq, true)!)
    const browser = fork(base.bytes, web, '[guarded]').doc
    const newer = fork(base.bytes, tablet, '[tablet]').doc
    addLine(newer, 30)
    native(store, newer, base.revision)
    const newerSeq = store.latestSnapshotSeq(user, notebook, page)
    const overlayEdit = encodeOp({ op: 'delete-object', id: 'shape:remote', version: { ts: 1, actor: tablet } })
    store.appendOps(user, notebook, page, [
        encodeOp({ op: 'tombstone', id: { author: tablet, clock: removed.itemId.part2 } }),
        overlayEdit,
    ], tablet)
    const before = head(store)
    const beforeOverlay = store.overlayAtHead(user, notebook, page)
    const beforeFeed = store.changesSince(user, 0)
    const visibleLinePoints = (doc: RmDocument) => doc.blocks.flatMap(block =>
        block.type === 'sceneLineItem' && block.deletedLength === 0 && block.line
            ? block.line.points.map(point => point.x) : [])
    expect(newerSeq).toBeGreaterThan(baseSeq)
    expect(visibleLinePoints(browser)).toEqual([10])
    expect(visibleLinePoints(RmDocument.parse(before.bytes))).toEqual([30])
    expect(beforeOverlay).not.toEqual(baseSnapshot.overlay)

    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const epoch = '6556869c-ae81-4074-86a2-d5b9db2d0443'
    const startRelay = (guardedSaveEpoch: string) => startCloud({ port: 0, nativeTextConvergence: true, db: path, guardedSaveEpoch })
    let relay = startRelay(epoch)
    try {
        const submit = (packet: Uint8Array, id = crypto.randomUUID(), authority = epoch) => fetch(
            `http://127.0.0.1:${relay.port}/api/documents/${notebook}/pages/${page}/snapshot-batch`, {
                method: 'POST', body: packet as unknown as BodyInit,
                headers: {
                    authorization: `Bearer dev:${user}`, 'content-type': SNAPSHOT_BATCH_CONTENT_TYPE,
                    'x-weft-save-epoch': authority, 'x-snapshot-publication-id': id,
                    'x-snapshot-base-seq': String(baseSeq), connection: 'close',
                },
            },
        )
        const packet = (rm = browser.serialize(), overlay = baseSnapshot.overlay, deltas: Uint8Array[] = []) =>
            encodeSnapshotBatch({ snapshot: encodeSnapshot(rm, overlay), deltas, author: web })
        const mixed = RmDocument.parse(browser.serialize())
        addLine(mixed, 91)
        const mixedOverlay = { ...baseSnapshot.overlay, tombstones: { 'shape:left': { ts: 2, actor: web } } }
        for (const body of [packet(mixed.serialize()), packet(undefined, mixedOverlay), packet(undefined, undefined, [overlayEdit])]) {
            const refused = await submit(body)
            expect(refused.status, await refused.clone().text()).toBe(409)
            expect(await refused.json()).toMatchObject({ reason: 'snapshot-base', currentSeq: newerSeq })
        }
        expect(head(store)).toEqual(before)
        expect(store.overlayAtHead(user, notebook, page)).toEqual(beforeOverlay)
        expect(store.changesSince(user, 0)).toEqual(beforeFeed)

        const body = packet()
        const id = crypto.randomUUID()
        relay.stop()
        relay = startRelay('')
        const checkpoint = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${notebook}/pages/${page}/snapshot`, {
            headers: { authorization: `Bearer dev:${user}`, connection: 'close' },
        })
        expect(checkpoint.ok).toBe(true)
        expect(checkpoint.headers.get('x-weft-guarded-save')).toBeNull()
        const pausedAuthority = checkpoint.headers.get('x-weft-snapshot-authority')!
        expect(pausedAuthority).not.toBe(epoch)
        await checkpoint.arrayBuffer()
        expect((await submit(body, id, pausedAuthority)).status).toBe(404)
        expect(head(store)).toEqual(before)
        expect(store.changesSince(user, 0)).toEqual(beforeFeed)
        relay.stop()
        relay = startRelay(epoch)
        const saved = await submit(body, id)
        expect(saved.status, await saved.clone().text()).toBe(200)
        const receipt = await saved.json()
        const landed = RmDocument.parse(head(store).bytes)
        expect(rendered(landed)).toBe('A[tablet][guarded]🪶Z')
        expect(visibleLinePoints(landed)).toEqual([30])
        expect(store.overlayAtHead(user, notebook, page)).toEqual(beforeOverlay)

        store.revertTo(user, notebook, page, 0)
        const afterRevert = head(store)
        const feedAfterRevert = store.changesSince(user, 0)
        const refused = await submit(body)
        expect(refused.status, await refused.clone().text()).toBe(409)
        expect(await refused.json()).toMatchObject({ reason: 'snapshot-base' })
        relay.stop()
        relay = startRelay('')
        const retried = await submit(body, id)
        expect(retried.status).toBe(200)
        expect(await retried.json()).toEqual(receipt)
        expect(head(store)).toEqual(afterRevert)
        expect(store.changesSince(user, 0)).toEqual(feedAfterRevert)
    } finally {
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('a stale guarded text merge keeps an unknown operation outside the checkpoint', () => {
    const { store, initial } = fixture()
    const baseSeq = store.latestSnapshotSeq(user, notebook, page)
    const branch = fork(initial.bytes, web, '[guarded]').doc
    native(store, fork(initial.bytes, tablet, '[tablet]').doc, initial.revision)
    expect(store.latestSnapshotSeq(user, notebook, page)).toBeGreaterThan(baseSeq)
    const opaque = new TextEncoder().encode(JSON.stringify({ op: 'future-text-change' }))
    store.appendOps(user, notebook, page, [opaque], peer)
    const before = head(store)
    const batch = { snapshot: encodeSnapshot(branch.serialize(), overlay), deltas: [], author: web }

    expect(() => store.publishSnapshot(user, notebook, page, encodeSnapshotBatch(batch),
        { id: crypto.randomUUID(), baseSeq }, () => null, batch)).toThrow(UnsupportedEraseFold)
    expect(head(store)).toEqual(before)
    expect(store.opsSince(user, notebook, page, 0).map(row => row.op)).toContainEqual(opaque)
})

test.each(['duplicate', 'opaque'] as const)('a stale text-only snapshot refuses an extra root text block (%s)', extra => {
    const { store, initial } = fixture()
    const old = RmDocument.parse(initial.bytes)
    old.resolveAuthor(web)
    old.blocks.push(extra === 'duplicate' ? old.rootTextBlock! : {
        type: 'raw', blockType: BlockType.RootText, version: { min: 99, current: 99 },
        data: Uint8Array.of(9, 7, 4), extraData: new Uint8Array(), parseError: null,
    })
    const oldBytes = old.serialize()
    const baseSeq = store.putSnapshot(user, notebook, page, encodeSnapshot(oldBytes, overlay))
    const branch = fork(oldBytes, web, '[guarded]').doc
    const current = fork(initial.bytes, tablet, '[tablet]').doc
    current.resolveAuthor(web)
    const currentSeq = store.putSnapshot(user, notebook, page, encodeSnapshot(current.serialize(), overlay))
    const before = head(store)
    const batch = { snapshot: encodeSnapshot(branch.serialize(), overlay), deltas: [], author: web }
    const refused = store.publishSnapshot(user, notebook, page, encodeSnapshotBatch(batch),
        { id: crypto.randomUUID(), baseSeq }, () => null, batch)
    expect(refused).toEqual({ kind: 'stale', currentSeq })
    expect(head(store)).toEqual(before)
})

test('the native upload refusal identifies the unchanged relay head', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, nativeTextConvergence: true, db: ':memory:' })
    try {
        const seed = RmDocument.empty(tablet)
        createRootText(seed)
        insertText(seed, null, 'AZ', { authorUuid: tablet })
        relay.store.putSnapshot(user, notebook, page, encodeSnapshot(seed.serialize(), overlay))
        const initial = head(relay.store)
        const accepted = fork(initial.bytes, tablet, 'X')
        const rival = fork(initial.bytes, tablet, 'Y')
        deleteText(rival.doc, [rival.start])
        publish(relay.store, accepted.doc, initial.revision)
        const stored = head(relay.store)
        const result = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${notebook}/pages/${page}/rm`, {
            method: 'PUT', body: new Uint8Array(rival.doc.serialize()),
            headers: { authorization: `Bearer dev:${user}`, 'x-base-revision': initial.revision, connection: 'close' },
        })
        expect(result.status).toBe(422)
        expect(await result.json()).toEqual({
            error: 'unresolved-text-identity', reason: 'unresolved-text-identity', currentRevision: stored.revision,
        })
        expect(head(relay.store)).toEqual(stored)
    } finally {
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each(['browser', 'native'])('default %s writes keep the existing merge and receipt behavior', async writer => {
    const oldDevUser = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const epoch = crypto.randomUUID()
    const relay = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: epoch })
    try {
        const seed = RmDocument.empty(tablet)
        createRootText(seed)
        insertText(seed, null, 'AZ', { authorUuid: tablet })
        const baseSeq = relay.store.putSnapshot(user, notebook, page, encodeSnapshot(seed.serialize(), overlay))
        const initial = head(relay.store)
        const accepted = fork(initial.bytes, tablet, 'X')
        const rival = fork(initial.bytes, tablet, 'Y')
        deleteText(rival.doc, [rival.start])
        const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${notebook}/pages/${page}`
        const auth = { authorization: `Bearer dev:${user}`, connection: 'close' }
        const published = await fetch(endpoint + '/snapshot', {
            method: 'PUT', headers: { ...auth, 'x-base-revision': initial.revision },
            body: new Uint8Array(encodeSnapshot(accepted.doc.serialize(), overlay)),
        })
        expect(published.status).toBe(200)
        await published.json()
        const before = head(relay.store)
        const stale = await fetch(endpoint + '/snapshot-batch', {
            method: 'POST',
            headers: { ...auth, 'x-weft-save-epoch': epoch, 'x-snapshot-publication-id': crypto.randomUUID(),
                'x-snapshot-base-seq': String(baseSeq), 'content-type': SNAPSHOT_BATCH_CONTENT_TYPE },
            body: new Uint8Array(encodeSnapshotBatch({ snapshot: encodeSnapshot(rival.doc.serialize(), overlay), deltas: [], author: tablet })),
        })
        expect(stale.status).toBe(409)
        expect(await stale.json()).toMatchObject({ reason: 'snapshot-base' })
        expect(head(relay.store)).toEqual(before)
        const result = await fetch(endpoint + (writer === 'native' ? '/rm' : '/snapshot'), {
            method: 'PUT',
            body: new Uint8Array(writer === 'native' ? rival.doc.serialize() : encodeSnapshot(rival.doc.serialize(), overlay)),
            headers: { ...auth, ...(writer === 'native' ? {
                'x-device-token': relay.store.mintDeviceToken(user, 'legacy tablet'),
            } : {}), 'x-base-revision': initial.revision },
        })
        expect(result.status).toBe(200)
        await result.json()
        expect(rendered(RmDocument.parse(head(relay.store).bytes))).toBe('AZ')
        const seq = relay.store.latestSnapshotSeq(user, notebook, page)
        const transport = new HttpTransport({
            baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}`,
        })
        try {
            expect(await transport.guardedTextAliases(notebook, page, seq, epoch)).toBeUndefined()
        } finally { transport.close() }
    } finally {
        relay.stop()
        if (oldDevUser === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = oldDevUser
    }
})

test('a store with projected text identity cannot reopen for legacy writes', () => {
    const { store, path, initial } = fixture()
    publish(store, fork(initial.bytes, web, 'one').doc, initial.revision)
    native(store, fork(initial.bytes, tablet, 'two').doc, initial.revision)
    expect(() => new CloudStore(path)).toThrow('requires the experimental native text option')
    const reopened = new CloudStore(path, { nativeTextConvergence: true })
    expect(head(reopened)).toEqual(head(store))
})

test('opaque snapshots retain the legacy fallback on untracked pages only', () => {
    const opaque = Uint8Array.of(7, 0, 255)
    const legacy = new CloudStore()
    const seed = RmDocument.empty(tablet)
    createRootText(seed)
    insertText(seed, null, 'AZ', { authorUuid: tablet })
    legacy.putSnapshot(user, notebook, page, encodeSnapshot(seed.serialize(), overlay))
    const previous = head(legacy)
    publish(legacy, fork(previous.bytes, web, 'before').doc, previous.revision)
    const { seq } = legacy.putSnapshotMerged(user, notebook, page, opaque, previous.revision)
    expect(legacy.getSnapshotBytes(user, notebook, page, seq)).toEqual(opaque)

    const { store, initial } = fixture()
    publish(store, fork(initial.bytes, web, 'one').doc, initial.revision)
    native(store, fork(initial.bytes, tablet, 'two').doc, initial.revision)
    const tracked = head(store)
    expect(() => store.putSnapshotMerged(user, notebook, page, opaque, tracked.revision)).toThrow(RootTextIdentityConflict)
    expect(head(store)).toEqual(tracked)
})

test.each(['native first', 'browser first'] as const)('guarded browser and native text survive %s delivery', async order => {
    const { store, path, initial } = fixture()
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, nativeTextConvergence: true, db: path, guardedSaveEpoch: '1c1692a8-5f30-4caf-8386-2b7ac53897ef' })
    const origin = `http://127.0.0.1:${relay.port}`
    const transport = new HttpTransport({ baseUrl: origin, getAuthToken: () => `dev:${user}` })
    transport.subscribe = () => () => {}
    const original = transport.publishBrowserSave.bind(transport)
    const cache = new MemoryStorage()
    const attempts: { id: string; payload: string }[] = []
    let nativeCommitted = false
    let allowReply = order === 'native first'
    let session: OfflineSession | undefined
    const sendNative = async () => {
        const response = await fetch(`${origin}/api/documents/${notebook}/pages/${page}/rm`, {
            method: 'PUT', body: new Uint8Array(fork(initial.bytes, tablet, '[tablet]').doc.serialize()),
            headers: {
                'x-device-token': relay.store.mintDeviceToken(user, 'fixture tablet'),
                'x-base-revision': initial.revision, connection: 'close',
            },
        })
        expect(response.status, await response.clone().text()).toBe(200)
        nativeCommitted = true
    }
    transport.publishBrowserSave = async (doc, pageId, packet) => {
        attempts.push({ id: packet.id, payload: packet.payload })
        if (!nativeCommitted && order === 'native first') await sendNative()
        const receipt = await original(doc, pageId, packet)
        if (!nativeCommitted) await sendNative()
        if (!allowReply) throw new Error('Dropped the response after relay acceptance')
        return receipt
    }
    try {
        session = await OfflineSession.open(cache, transport, notebook, page, {
            clientId: 'guarded-text-workspace', authorUuid: web, guardedSaves: true, onPatch() {},
            retryIntervalMs: 120_000,
        })
        await session.reconcile()
        const anchor = positions(session.document)[0]!.id
        await session.apply([{
            type: 'edit-root-text', inserts: [{ afterKey: `${anchor.part1}:${anchor.part2}`, text: '[guarded]' }],
        }])
        await session.reconcile()
        if (order === 'browser first') {
            expect(session.pendingCount).toBe(1)
            expect(rendered(RmDocument.parse(head(store).bytes))).toContain('[guarded]')
            allowReply = true
        }
        const settleBy = Date.now() + 4_000
        while (session.pendingCount && Date.now() < settleBy) {
            await session.reconcile()
            if (session.pendingCount) await Bun.sleep(15)
        }
        expect(session.pendingCount).toBe(0)
        const visible = rendered(session.document)
        expect(visible).toBe(rendered(RmDocument.parse(head(store).bytes)))
        expect(visible).toBe('A[tablet][guarded]🪶Z')
        expect(attempts.length).toBeGreaterThanOrEqual(order === 'browser first' ? 2 : 1)
        expect(attempts.every(attempt => attempt.id === attempts[0]!.id &&
            attempt.payload === attempts[0]!.payload)).toBe(true)
        expect(await cache.get(`page/${notebook}/${page}/pending/${web}`)).toBeNull()
    } finally {
        await session?.dispose()
        transport.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each([false, true])('an exact guarded retry resolves a dependent delete (paused: %s)', async (pause) => {
    const { store, path, initial } = fixture()
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    let relay = startCloud({ port: 0, nativeTextConvergence: true, db: path, guardedSaveEpoch: 'c91eb041-dd06-4b31-b1da-554c8181bd24' })
    const port = relay.port
    const origin = `http://127.0.0.1:${port}`
    const transport = new HttpTransport({ baseUrl: origin, getAuthToken: () => `dev:${user}` })
    transport.subscribe = () => () => {}
    const send = transport.publishBrowserSave.bind(transport)
    const readAliases = transport.guardedTextAliases.bind(transport)
    const cache = new MemoryStorage()
    const same = '[same]'
    const attempts: { id: string; payload: string }[] = []
    let nativeCommitted = false
    let deliverReceipt = false
    let deliverAliases = false
    let aliasReads = 0
    let session: OfflineSession | undefined
    let replacement: HttpTransport | undefined
    const open = (source: HttpTransport) => OfflineSession.open(cache, source, notebook, page, {
        clientId: 'dependent-text-receipt', authorUuid: web, guardedSaves: true, onPatch() {},
        retryIntervalMs: 120_000,
    })
    transport.guardedTextAliases = async (doc, pageId, seq, authority) => {
        aliasReads++
        return readAliases(doc, pageId, seq, deliverAliases ? authority : '46b24472-72bb-4494-b710-1ac29014b633')
    }
    transport.publishBrowserSave = async (doc, pageId, packet) => {
        attempts.push({ id: packet.id, payload: packet.payload })
        const receipt = await send(doc, pageId, packet)
        if (!nativeCommitted) {
            const written = await fetch(`${origin}/api/documents/${notebook}/pages/${page}/rm`, {
                method: 'PUT', body: new Uint8Array(fork(initial.bytes, tablet, same).doc.serialize()),
                headers: {
                    'x-device-token': relay.store.mintDeviceToken(user, 'fixture tablet'),
                    'x-base-revision': initial.revision, connection: 'close',
                },
            })
            expect(written.status, await written.clone().text()).toBe(200)
            nativeCommitted = true
        }
        if (!deliverReceipt) throw new Error('Dropped an accepted text receipt')
        return receipt
    }
    try {
        session = await open(transport)
        await session.reconcile()
        const anchor = positions(session.document)[0]!.id
        await session.apply([{
            type: 'edit-root-text', inserts: [{ afterKey: `${anchor.part1}:${anchor.part2}`, text: same }],
        }])
        await session.reconcile()
        expect(session.pendingCount).toBe(1)
        expect(rendered(RmDocument.parse(head(store).bytes))).toBe(`A${same}${same}🪶Z`)
        const currentSeq = store.latestSnapshotSeq(user, notebook, page)
        const aliases = store.guardedTextAliases(user, notebook, page, currentSeq)
        expect(Object.entries(aliases ?? {}).some(([wire, logical]) => wire.startsWith(web) && wire !== logical)).toBe(true)

        const optimistic = session.document
        const start = rendered(optimistic).indexOf(same)
        expect(start).toBeGreaterThanOrEqual(1)
        const own = positions(optimistic).slice(start, start + same.length)
        expect(own.every(({ id }) => optimistic.authorTable().get(id.part1) === web)).toBe(true)
        await session.apply([{ type: 'edit-root-text', deleteKeys: own.map(({ id }) => `${id.part1}:${id.part2}`) }])

        const pending = `page/${notebook}/${page}/pending/${web}`
        const before = await cache.get(pending)
        deliverReceipt = true
        await session.reconcile()
        expect(aliasReads).toBeGreaterThan(0)
        expect(await cache.get(pending)).toEqual(before)
        expect(session.pendingCount).toBe(2)
        expect(rendered(RmDocument.parse(head(store).bytes))).toBe(`A${same}${same}🪶Z`)

        if (pause) {
            const accepted = head(store)
            const changes = store.changesSince(user, 0)
            session.dispose()
            transport.close()
            relay.stop()
            relay = startCloud({ port, nativeTextConvergence: true, db: path, guardedSaveEpoch: '' })
            replacement = new HttpTransport({ baseUrl: origin, getAuthToken: () => `dev:${user}` })
            replacement.subscribe = () => () => {}
            const paused = await fetch(`${origin}/api/documents/${notebook}/pages/${page}/snapshot?guarded-text-aliases=${currentSeq}`, {
                headers: { authorization: `Bearer dev:${user}` },
            })
            expect(paused.headers.get('x-weft-guarded-save')).toBeNull()
            session = await open(replacement)
            await session.reconcile()

            // The original request is confirmed; only the later delete is held.
            expect(session.pendingCount).toBe(1)
            const draft = JSON.parse(new TextDecoder().decode((await cache.get(pending))!))
            expect(draft.ops).toEqual([expect.objectContaining({ type: 'edit-root-text' })])
            expect(draft).not.toHaveProperty('publication')
            expect(await paused.json()).toEqual({ seq: currentSeq, aliases })
            const visible = session.document
            expect(rendered(visible)).toBe(`A${same}🪶Z`)
            expect(positions(visible).slice(1, 1 + same.length).every(({ id }) => visible.authorTable().get(id.part1) === tablet)).toBe(true)
            expect(head(relay.store)).toEqual(accepted)
            expect(relay.store.changesSince(user, 0)).toEqual(changes)
            return
        }

        deliverAliases = true
        const settleBy = Date.now() + 4_000
        while (session.pendingCount && Date.now() < settleBy) {
            await session.reconcile()
            if (session.pendingCount) await Bun.sleep(15)
        }
        expect(session.pendingCount).toBe(0)
        expect(await cache.get(pending)).toBeNull()
        const visible = session.document
        expect(rendered(visible)).toBe(`A${same}🪶Z`)
        const remaining = positions(visible).slice(1, 1 + same.length)
        expect(remaining.every(({ id }) => visible.authorTable().get(id.part1) === tablet)).toBe(true)
        expect(rendered(RmDocument.parse(head(store).bytes))).toBe(rendered(visible))
        expect(attempts.filter(attempt => attempt.id === attempts[0]!.id).every(attempt =>
            attempt.payload === attempts[0]!.payload)).toBe(true)
        expect(attempts.at(-1)!.id).not.toBe(attempts[0]!.id)
    } finally {
        await session?.dispose()
        transport.close()
        replacement?.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each([false, true])('successive browser text edits verify the exact published checkpoint without repainting (recoverable: %s)', async recoverable => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, nativeTextConvergence: true, db: ':memory:' })
    const store = relay.store
    const scope = () => 'ordinary-browser:test-account'
    const transport = new HttpTransport({
        baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}`,
        ...(recoverable && { scopeForBearer: scope }),
    })
    // Drive each HTTP reconciliation explicitly; this test is about the base
    // used for consecutive writes, independent of websocket notification time.
    transport.subscribe = () => () => {}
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
        const publishBrowserSave = transport.publishBrowserSave.bind(transport)
        transport.publishBrowserSave = (...args) => {
            bases.push(args[2].recoverableSnapshot?.baseRevision)
            return publishBrowserSave(...args)
        }
        const paints: string[] = []
        session = await OfflineSession.open(new MemoryStorage(), transport, notebook, page, {
            clientId: 'test-browser', authorUuid: peer, retryIntervalMs: 100_000,
            ...(recoverable && { ordinarySnapshotScope: scope }),
            onPatch: patch => paints.push(patch.type),
        })
        await session.reconcile()
        paints.length = 0
        const firstBase = head(store).revision
        await session.applyStableLocalBatch(stage =>
            stage({ type: 'edit-root-text', inserts: [{ afterKey: null, text: 'first-' }] }),
        )
        await session.reconcile()
        const secondBase = head(store).revision
        expect(secondBase).not.toBe(firstBase)
        await session.applyStableLocalBatch(stage =>
            stage({ type: 'edit-root-text', inserts: [{ afterKey: null, text: 'second-' }] }),
        )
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

test.each(['mixed', 'default-mixed', 'native-layer', 'native-ink'] as const)('recoverable ordinary snapshot batches survive a relay restart (%s)', async mode => {
    const mixed = mode === 'mixed' || mode === 'default-mixed'
    const strict = mode !== 'default-mixed'
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const { path, initial } = fixture()
    const startRelay = () => startCloud({ port: 0, db: path, nativeTextConvergence: strict, guardedSaveEpoch: '' })
    let relay = startRelay()
    try {
        const endpoint = (suffix: string) => `http://127.0.0.1:${relay.port}/api/documents/${notebook}/pages/${page}/${suffix}`
        const authorization = `Bearer dev:${user}`
        const available = await fetch(endpoint('snapshot'), { headers: { authorization, connection: 'close' } })
        const authority = available.headers.get('x-weft-snapshot-authority')!
        expect(available.headers.get('x-weft-guarded-save')).toBeNull()
        expect(available.headers.get('x-weft-recoverable-snapshot')).toBe('1')
        await available.arrayBuffer()
        const baseSeq = relay.store.latestSnapshotSeq(user, notebook, page)
        const authored = fork(initial.bytes, web, '[WEB]').doc
        const delta = encodeOp({ op: 'delete-object', id: 'browser-erase', version: { ts: 1, actor: web } })
        const snapshot = encodeSnapshot(authored.serialize(), overlay)
        const body = (deltas: Uint8Array[]) => encodeSnapshotBatch({ snapshot, deltas, author: web })
        const packet = body(mixed ? [delta] : [])
        const id = crypto.randomUUID()
        const submit = (bytes = packet, publication = id, revision = initial.revision, epoch = authority) =>
            fetch(endpoint('snapshot-batch'), {
                method: 'POST', body: bytes as unknown as BodyInit,
                headers: {
                    authorization, connection: 'close', 'content-type': SNAPSHOT_BATCH_CONTENT_TYPE,
                    'x-weft-native-text-convergence': 'recoverable', 'x-weft-save-epoch': epoch,
                    'x-snapshot-publication-id': publication, 'x-snapshot-base-seq': revision.split('+')[1]!,
                    'x-base-revision': revision,
                },
            })
        if (!mixed) {
            const device = mode === 'native-layer' ? fork(initial.bytes, tablet, '[NATIVE]').doc : RmDocument.parse(initial.bytes)
            if (mode === 'native-layer') device.createLayer('Native layer', { authorUuid: tablet })
            else device.appendLine({
                kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
                startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
                points: [{ x: 10, y: 20, width: 8, speed: 0, direction: 0, pressure: 127 }],
            }, { authorUuid: tablet })
            native(relay.store, device, initial.revision)
            if (mode === 'native-ink') expect(relay.store.latestSnapshotSeq(user, notebook, page)).toBe(baseSeq)
            const before = head(relay.store)
            const refused = await submit(body([delta]), crypto.randomUUID())
            expect(refused.status).toBe(409)
            expect(await refused.json()).toMatchObject({ reason: 'snapshot-basis' })
            expect(head(relay.store)).toEqual(before)
            expect(relay.store.opsSince(user, notebook, page, 0).map(row => row.op)).not.toContainEqual(delta)
        }
        const accepted = await submit()
        expect(accepted.status, await accepted.clone().text()).toBe(200)
        const receipt = await accepted.json()
        const landed = RmDocument.parse(head(relay.store).bytes)
        expect(rendered(landed)).toBe(mode === 'native-layer' ? 'A[NATIVE][WEB]🪶Z' : 'A[WEB]🪶Z')
        expect(landed.layers().some(layer => layer.label === 'Native layer')).toBe(mode === 'native-layer')
        expect(landed.blocks.filter(block => block.type === 'sceneLineItem' && block.deletedLength === 0))
            .toHaveLength(mode === 'native-ink' ? 1 : 0)
        if (!strict) {
            const previousBasis = head(relay.store)
            const previousSeq = relay.store.latestSnapshotSeq(user, notebook, page)
            const device = RmDocument.parse(previousBasis.bytes)
            device.appendLine({
                kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
                startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
                points: [{ x: 10, y: 20, width: 8, speed: 0, direction: 0, pressure: 127 }],
            }, { authorUuid: tablet })
            native(relay.store, device, previousBasis.revision)
            const later = head(relay.store)
            expect(relay.store.latestSnapshotSeq(user, notebook, page)).toBe(previousSeq)
            expect(later.revision).not.toBe(previousBasis.revision)
            const refused = await submit(packet, crypto.randomUUID(), previousBasis.revision)
            expect(refused.status).toBe(409)
            expect(await refused.json()).toMatchObject({ reason: 'snapshot-basis' })
            expect(head(relay.store)).toEqual(later)
        }
        const ops = relay.store.opsSince(user, notebook, page, 0)
        expect(ops.filter(row => Buffer.compare(row.op, delta) === 0)).toHaveLength(Number(mixed))
        const beforeRestart = head(relay.store)
        const changes = relay.store.changesSince(user, 0)
        relay.stop()
        relay = startRelay()
        const retried = await submit()
        expect(retried.status).toBe(200)
        expect(retried.headers.get('x-weft-snapshot-authority')).not.toBe(authority)
        expect(await retried.json()).toEqual(receipt)
        expect(relay.store.opsSince(user, notebook, page, 0)).toEqual(ops)
        expect(relay.store.changesSince(user, 0)).toEqual(changes)
        expect(head(relay.store)).toEqual(beforeRestart)
        const differentBasis = await submit(packet, id, `ops:999+${baseSeq}`)
        expect(differentBasis.status).toBe(409)
        expect(await differentBasis.json()).toMatchObject({ reason: 'publication-id-reused' })
        const unknown = await submit(packet, crypto.randomUUID())
        expect(unknown.status).toBe(409)
        expect(await unknown.json()).toMatchObject({ reason: 'save-epoch' })
        expect(head(relay.store)).toEqual(beforeRestart)
    } finally {
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each([false, true])('an ordinary browser confirms a lost exact receipt after reopening (mixed: %s)', async mixed => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const { path } = fixture()
    const startRelay = () => startCloud({ port: 0, db: path, nativeTextConvergence: true, guardedSaveEpoch: '' })
    let relay = startRelay()
    const scope = 'ordinary-browser:test-account'
    const makeTransport = () => {
        const client = new HttpTransport({
            baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}`,
            scopeForBearer: () => scope,
        })
        client.subscribe = () => () => {}
        return client
    }
    let transport = makeTransport()
    const storage = new MemoryStorage()
    const key = `page/${notebook}/${page}/pending/v2/${web}`
    const open = () => OfflineSession.open(storage, transport, notebook, page, {
        clientId: 'ordinary-browser', authorUuid: web, retryIntervalMs: 100_000,
        ordinarySnapshotScope: () => scope, onPatch() {},
        adoptOrphanAuthor: async (_author, adopt) => { await adopt(); return true },
    })
    let session: OfflineSession | undefined
    try {
        session = await open()
        await session.reconcile()
        const publish = transport.publishBrowserSave.bind(transport)
        let first: Parameters<HttpTransport['publishBrowserSave']>[2] | undefined
        let sealed: Uint8Array | null = null
        transport.publishBrowserSave = async (...args) => {
            first = args[2]
            sealed = await storage.get(key)
            expect(await storage.get(`page/${notebook}/${page}/pending/${web}`)).toBeNull()
            await publish(...args)
            throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Lost committed receipt' })
        }
        await session.applyStableLocalBatch(stage => {
            stage({ type: 'edit-root-text', inserts: [{ afterKey: null, text: '[BROWSER]' }] })
            if (mixed) stage({
                type: 'upsert-shape', parts: [],
                shape: {
                    shapeId: 'shape:browser-edit', kind: 'geo', props: {},
                    x: 0, y: 0, rotation: 0, renderRevision: 'browser-edit',
                    version: { ts: 1, actor: web },
                },
            })
        })
        await session.reconcile()
        expect(first).toBeDefined()
        expect(sealed).not.toBeNull()
        expect(JSON.parse(new TextDecoder().decode(sealed!)).version).toBe(2)
        const accepted = head(relay.store)
        expect(rendered(RmDocument.parse(accepted.bytes))).toBe('[BROWSER]A🪶Z')
        expect(relay.store.opsSince(user, notebook, page, 0)).toHaveLength(Number(mixed))
        session.dispose()
        transport.close()
        relay.stop()
        relay = startRelay()
        transport = makeTransport()
        const saved = transport.publishBrowserSave.bind(transport)
        const attempts: Parameters<HttpTransport['publishBrowserSave']>[2][] = []
        transport.publishBrowserSave = (...args) => {
            attempts.push(args[2])
            return saved(...args)
        }
        const live = head(relay.store)
        native(relay.store, fork(live.bytes, tablet, '[AFTER]').doc, live.revision)
        const final = head(relay.store)
        const changes = relay.store.changesSince(user, 0)
        const ops = relay.store.opsSince(user, notebook, page, 0)
        const oldOrphan = `page/${notebook}/${page}/pending/${peer}`
        const unscoped = new TextEncoder().encode(JSON.stringify([
            { type: 'edit-root-text', inserts: [{ afterKey: null, text: '[UNSCOPED]' }] },
        ]))
        await storage.set(oldOrphan, unscoped)
        session = await open()
        await session.reconcile()
        expect(attempts).toEqual([first!])
        expect(await storage.get(key)).toBeNull()
        expect(await storage.get(oldOrphan)).toEqual(unscoped)
        expect(session.pendingCount).toBe(0)
        expect(rendered(session.document)).toBe(rendered(RmDocument.parse(final.bytes)))
        expect(session.currentOverlay.shapes.some(shape => shape.shapeId === 'shape:browser-edit')).toBe(mixed)
        expect(head(relay.store)).toEqual(final)
        expect(relay.store.changesSince(user, 0)).toEqual(changes)
        expect(relay.store.opsSince(user, notebook, page, 0)).toEqual(ops)
    } finally {
        session?.dispose()
        transport.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each([
    ['the relay prunes its basis', 'refused'],
    ['the relay commits but the response is lost', 'lost'],
    ['the relay commits but the response is invalid', 'invalid'],
    ['native text arrives before the browser save', 'merged'],
    ['the relay instance changes after a merge', 'relay-replacement'],
    ['a later edit is queued on a legacy relay', 'dependent-draft'],
] as const)('an ordinary browser preserves native text when %s', async (_label, outcome) => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, db: ':memory:', nativeTextConvergence: true })
    let scope = 'test-relay:test-account'
    const owner = scope
    const transport = new HttpTransport({
        baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}`,
        scopeForBearer: () => scope,
    })
    transport.subscribe = () => () => {}
    const getSnapshot = transport.getSnapshot.bind(transport)
    transport.getSnapshot = (doc, sheet, seq, observe) => getSnapshot(doc, sheet, seq,
        observe && ((authority, readScope, guarded, checkpoint) => {
            // An older relay can read a checkpoint under the right account
            // but does not advertise the exact ordinary snapshot protocol.
            const { recoverableSnapshot: _recoverable, ...legacy } = checkpoint ?? {}
            observe(authority, readScope, guarded, checkpoint && legacy as typeof checkpoint)
        }))
    const storage = new MemoryStorage()
    const key = `page/${notebook}/${page}/pending/v2/${peer}`
    const options = { clientId: 'ordinary-browser', authorUuid: peer, retryIntervalMs: 100_000,
        ordinarySnapshotScope: () => scope, onPatch() {} }
    let session: Awaited<ReturnType<typeof OfflineSession.open>> | undefined
    let reopened: OfflineSession | undefined
    let alternate: ReturnType<typeof startCloud> | undefined
    let alternateTransport: HttpTransport | undefined
    try {
        const seed = RmDocument.empty(tablet)
        createRootText(seed)
        insertText(seed, null, 'AZ', { authorUuid: tablet })
        relay.store.putSnapshot(user, notebook, page, encodeSnapshot(seed.serialize(), overlay))
        const initial = head(relay.store)
        publish(relay.store, fork(initial.bytes, web, '[WEB]').doc, initial.revision)
        native(relay.store, fork(initial.bytes, tablet, '[NATIVE]').doc, initial.revision)
        session = await OfflineSession.open(storage, transport, notebook, page, options)
        await session.reconcile()
        const basis = head(relay.store).revision
        const put = transport.putSnapshot.bind(transport)
        let attempts = 0
        let merged = false
        let refusal: string | undefined
        let sent: Uint8Array | undefined
        let queuedWhenSent: Uint8Array | null = null
        transport.putSnapshot = async (doc, sheet, bytes, revision, canSend) => {
            attempts++
            expect(revision).toBe(basis)
            if (outcome === 'refused') {
                for (let i = 0; i < 16; i++) {
                    const live = head(relay.store)
                    relay.store.putSnapshotMerged(user, notebook, page, encodeSnapshot(live.bytes, overlay), live.revision)
                }
                expect(relay.store.getSnapshotBytes(user, notebook, page, Number(basis.split('+')[1]))).toBeNull()
            } else if (outcome === 'merged' || outcome === 'relay-replacement') {
                const current = head(relay.store)
                native(relay.store, fork(current.bytes, tablet, '[TABLET-NEXT]').doc, current.revision)
            }
            queuedWhenSent = await storage.get(key)
            sent = bytes
            const reply = await put(doc, sheet, bytes, revision, canSend).catch(error => {
                if (error instanceof EngineFailure && error.error._tag === 'DeviceUnreachable') refusal = error.error.cause
                throw error
            })
            if (outcome === 'dependent-draft') {
                await session!.applyStableLocalBatch(stage => stage({
                    type: 'create-layer', label: 'Retain this layer draft',
                }))
            }
            merged = reply.merged === true
            if (outcome === 'relay-replacement') {
                alternate = startCloud({ port: 0, db: ':memory:', nativeTextConvergence: true })
                alternateTransport = new HttpTransport({
                    baseUrl: `http://127.0.0.1:${alternate.port}`, getAuthToken: () => `dev:${user}`,
                    scopeForBearer: () => scope,
                })
                const replacement = RmDocument.empty(tablet)
                createRootText(replacement)
                insertText(replacement, null, 'UNRELATED', { authorUuid: tablet })
                for (let i = 0; i <= reply.seq; i++) {
                    alternate.store.putSnapshot(user, notebook, page, encodeSnapshot(replacement.serialize(), overlay))
                }
                // The browser still uses the same URL and bearer scope after
                // a relay restart behind a reverse proxy.
                transport.getSnapshot = alternateTransport.getSnapshot.bind(alternateTransport)
                transport.opsSince = alternateTransport.opsSince.bind(alternateTransport)
            }
            if (outcome === 'lost') throw new Error('Response lost after relay commit')
            return outcome === 'invalid' ? { seq: 0 } : reply
        }
        await session.applyStableLocalBatch(stage => stage({
            type: 'edit-root-text', inserts: [{ afterKey: null, text: 'LOCAL-' }],
        }))
        await session.reconcile()
        const after = head(relay.store)
        const accepted = rendered(RmDocument.parse(after.bytes))
        if (outcome === 'refused') expect(refusal).toBe('PUT snapshot 422')
        if (outcome === 'dependent-draft') {
            const saved = await storage.get(key)
            expect(saved).not.toBeNull()
            expect(await storage.get(`page/${notebook}/${page}/pending/${peer}`)).toBeNull()
            expect(JSON.parse(new TextDecoder().decode(saved!)).ops).toHaveLength(2)
            expect(accepted).toBe('LOCAL-A[NATIVE][WEB]Z')
            session.dispose()
            scope = 'test-relay:another-account'
            session = await OfflineSession.open(storage, transport, notebook, page, options)
            await session.reconcile()
            expect(await session.readGuardedOutbox()).toBeNull()
            expect(await storage.get(key)).toEqual(saved)
            expect(head(relay.store)).toEqual(after)
            return
        }
        if (outcome === 'merged') {
            expect(merged).toBe(true)
            expect(accepted).toContain('LOCAL-')
            expect(accepted).toContain('[TABLET-NEXT]')
            expect(rendered(session.document)).toBe(accepted)
            expect(await storage.get(key)).toBeNull()
            expect(session.pendingCount).toBe(0)
            expect(attempts).toBe(1)
            return
        }
        if (outcome === 'relay-replacement') {
            expect(merged).toBe(true)
            expect(accepted).toContain('LOCAL-')
            expect(accepted).toContain('[TABLET-NEXT]')
            expect(session.pendingCount).toBe(1)
            expect(await storage.get(key)).toEqual(queuedWhenSent!)
            const [id] = await session.localSnapshotDraftIds()
            expect(await session.readLocalSnapshotDraft(id!)).toEqual(sent!)
            expect(attempts).toBe(1)
            return
        }
        expect(accepted).toBe(outcome === 'refused' ? 'A[NATIVE][WEB]Z' :
            rendered(RmDocument.parse(decodeSnapshot(sent!).rm)))
        expect(queuedWhenSent).not.toBeNull()
        expect(await storage.get(key)).not.toBeNull()
        expect(session.pendingCount).toBe(1)
        expect(attempts).toBe(1)
        const [id] = await session.localSnapshotDraftIds()
        expect(id).toBeDefined()
        expect(await session.readLocalSnapshotDraft(id!)).toEqual(sent!)
        session.dispose()
        reopened = await OfflineSession.open(storage, transport, notebook, page, {
            ...options, authorUuid: web, adoptOrphanAuthor: async (_author, adopt) => { await adopt(); return true },
        })
        await reopened.reconcile()
        expect(reopened.pendingCount).toBe(0)
        expect(await reopened.localSnapshotDraftIds()).toEqual([id!])
        expect(await reopened.readLocalSnapshotDraft(id!)).toEqual(sent!)
        expect(await reopened.readLocalSnapshotDraftQueue(id!)).toEqual(queuedWhenSent!)
        expect(attempts).toBe(1)
        expect(head(relay.store)).toEqual(after)
        reopened.dispose()
        session = await OfflineSession.open(storage, transport, notebook, page, options)
        await session.reconcile()
        expect(rendered(session.document)).toBe(accepted)
        session.dispose()
        scope = 'test-relay:another-account'
        session = await OfflineSession.open(storage, transport, notebook, page, options)
        await session.reconcile()
        expect(await session.localSnapshotDraftIds()).toEqual([])
        expect(await session.readGuardedOutbox()).toBeNull()
        expect(await session.readLocalSnapshotDraft(id!)).toBeNull()
        expect(await session.readLocalSnapshotDraftQueue(id!)).toBeNull()
        await expect(session.applyStableLocalBatch(stage => stage({
            type: 'edit-root-text', inserts: [{ afterKey: null, text: 'OTHER-' }],
        }))).rejects.toThrow()
        expect(attempts).toBe(1)
        scope = owner
        expect(await session.readGuardedOutbox()).toEqual(queuedWhenSent!)
    } finally {
        session?.dispose()
        reopened?.dispose()
        alternateTransport?.close()
        alternate?.stop()
        transport.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each(['none', 'text', 'shape', 'reopen', 'lost-first-reply', 'promote', 'restore-and-promote', 'native-merge'] as const)('a secondary browser preserves queued saves through cache changes (%s)', async followup => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const { path } = fixture()
    const relay = startCloud({ port: 0, db: path, nativeTextConvergence: true, guardedSaveEpoch: '' })
    const storage = new MemoryStorage()
    const scope = () => 'ordinary-browser:test-account'
    const transport = new HttpTransport({
        baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}`, scopeForBearer: scope,
    })
    transport.subscribe = () => () => {}
    const paints: string[] = []
    const open = (authorUuid: string, cachePrimary: boolean) => OfflineSession.open(storage, transport, notebook, page, {
        clientId: authorUuid, authorUuid, cachePrimary, retryIntervalMs: 100_000,
        ordinarySnapshotScope: scope, onPatch: patch => {
            if (!cachePrimary && patch.type === 'document-replaced' && secondary) paints.push(rendered(secondary.document))
        },
    })
    const stageText = (session: OfflineSession, text: string) => session.applyStableLocalBatch(stage =>
        stage({ type: 'edit-root-text', inserts: [{ afterKey: null, text }] }))
    let primary: OfflineSession | undefined
    let secondary: OfflineSession | undefined
    try {
        primary = await open(web, true)
        await primary.reconcile()
        secondary = await open(peer, false)
        await secondary.reconcile()
        await stageText(primary, '[FIRST]')
        await primary.reconcile()
        await secondary.reconcile()
        const stateKey = `page/${notebook}/${page}/state`
        const pendingKey = `page/${notebook}/${page}/pending/v2/${peer}`
        const shared = await storage.get(stateKey)
        const promote = followup === 'promote' || followup === 'restore-and-promote'
        if (followup === 'restore-and-promote') {
            secondary.dispose()
            const beforeRestore = JSON.parse(new TextDecoder().decode(shared!))
            await storage.set(stateKey, new TextEncoder().encode(JSON.stringify({
                ...beforeRestore, lastSnapshotSeq: 99, observedSnapshotSeq: 99,
            })))
            secondary = await open(peer, false)
            await secondary.reconcile()
        }
        const publish = transport.publishBrowserSave.bind(transport)
        let firstId: string | undefined
        let interruptedId: string | undefined
        let reopened = false
        const textSuffix = followup === 'text' || followup === 'reopen' ||
            followup === 'lost-first-reply' || followup === 'native-merge'
        transport.publishBrowserSave = async (...args) => {
            const packet = args[2]
            if (firstId && packet.id !== firstId && followup === 'reopen' && !reopened) {
                interruptedId = packet.id
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Offline before the next save' })
            }
            if (followup === 'native-merge' && !firstId) {
                const before = head(relay.store)
                native(relay.store, fork(before.bytes, tablet, '[NATIVE]').doc, before.revision)
            }
            const reply = await publish(...args)
            if (!firstId) {
                firstId = packet.id
                if (promote) {
                    primary!.dispose()
                    await secondary!.promoteToCachePrimary()
                }
                if (textSuffix) {
                    const visible = secondary!.document
                    const { id } = positions(visible)[0]!
                    await secondary!.applyStableLocalBatch(stage => stage({
                        type: 'edit-root-text', expectedTextBasis: nativeTextPlanBasis(visible),
                        inserts: [{ afterKey: `${id.part1}:${id.part2}`, text: '!' }],
                    }))
                } else if (followup === 'shape') {
                    await secondary!.applyStableLocalBatch(stage => stage({
                        type: 'upsert-shape', parts: [],
                        shape: {
                            shapeId: 'shape:followup', kind: 'geo', props: {},
                            x: 0, y: 0, rotation: 0, renderRevision: 'followup',
                            version: { ts: 1, actor: peer },
                        },
                    }))
                }
            }
            if (followup === 'lost-first-reply' && !reopened) {
                interruptedId = packet.id
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Lost the confirmed first save' })
            }
            if (reopened && followup === 'reopen') expect(packet.id).toBe(interruptedId)
            return reply
        }
        await stageText(secondary, '[SECOND]')
        await secondary.reconcile()
        await secondary.reconcile()
        if (followup === 'native-merge') {
            const published = rendered(RmDocument.parse(head(relay.store).bytes))
            expect(published).toContain('[SECOND]')
            expect(published).toContain('[NATIVE]')
            expect(published).not.toContain('!')
            expect(secondary.pendingCount).toBe(2)
            const saved = await secondary.readGuardedOutbox()
            expect(saved).not.toBeNull()
            expect(JSON.parse(new TextDecoder().decode(saved!)).publication.id).toBe(firstId)
            expect(await storage.get(stateKey)).toEqual(shared)
            return
        }
        if (followup === 'reopen' || followup === 'lost-first-reply') {
            expect(interruptedId).toBeDefined()
            expect(await storage.get(pendingKey)).not.toBeNull()
            secondary.dispose()
            reopened = true
            secondary = await open(peer, false)
            await secondary.reconcile()
            await secondary.reconcile()
        }
        const expected = `${textSuffix ? '[!SECOND]' : '[SECOND]'}[FIRST]A🪶Z`
        expect(rendered(RmDocument.parse(head(relay.store).bytes))).toBe(expected)
        if (followup === 'reopen' || followup === 'lost-first-reply') expect(paints).toContain(expected)
        expect(secondary.currentOverlay.shapes.some(shape => shape.shapeId === 'shape:followup')).toBe(followup === 'shape')
        expect(secondary.pendingCount).toBe(0)
        expect(await storage.get(pendingKey)).toBeNull()
        const finalCache = await storage.get(stateKey)
        if (promote) {
            expect(JSON.parse(new TextDecoder().decode(finalCache!)).lastSnapshotSeq)
                .toBe(relay.store.latestSnapshotSeq(user, notebook, page))
        } else expect(finalCache).toEqual(shared)
    } finally {
        primary?.dispose()
        secondary?.dispose()
        transport.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each([false, true])('an exact follow-up keeps its account when the cache primary closes (older draft: %s)', async olderDraft => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const { path } = fixture()
    const relay = startCloud({ port: 0, db: path, nativeTextConvergence: true, guardedSaveEpoch: '' })
    const storage = new MemoryStorage()
    let account = user
    const transport = new HttpTransport({
        baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${account}`,
        scopeForBearer: bearer => bearer,
    })
    transport.subscribe = () => () => {}
    const open = (authorUuid = peer) => OfflineSession.open(storage, transport, notebook, page, {
        clientId: 'browser', authorUuid, retryIntervalMs: 100_000,
        ordinarySnapshotScope: () => `dev:${account}`, onPatch() {},
        adoptOrphanAuthor: async (_author, adopt) => { await adopt(); return true },
    })
    const queueKey = `page/${notebook}/${page}/pending/v2/${peer}`
    const legacyKey = `page/${notebook}/${page}/pending/${peer}`
    let session: OfflineSession | undefined
    try {
        session = await open()
        await session.reconcile()
        const original = transport.publishBrowserSave.bind(transport)
        let first: string | undefined
        let posted = 0
        transport.publishBrowserSave = async (...args) => {
            posted++
            const reply = await original(...args)
            if (!first) {
                first = args[2].id
                await session!.applyStableLocalBatch(stage => stage({
                    type: 'upsert-shape', parts: [],
                    shape: {
                        shapeId: 'shape:account-only', kind: 'geo', props: {},
                        x: 0, y: 0, rotation: 0, renderRevision: 'account-only',
                        version: { ts: 1, actor: peer },
                    },
                }))
            }
            return reply
        }
        const commitSave = storage.commitSave.bind(storage)
        storage.commitSave = async commit => {
            const result = await commitSave(commit)
            if (result === 'committed' && commit.queue?.key === queueKey && first) session!.dispose()
            return result
        }
        await session.applyStableLocalBatch(stage =>
            stage({ type: 'edit-root-text', inserts: [{ afterKey: null, text: '[ACCOUNT]' }] }))
        await session.reconcile()
        storage.commitSave = commitSave
        const sealed = await storage.get(queueKey)
        expect(sealed).not.toBeNull()
        expect(await storage.get(legacyKey)).toBeNull()
        expect(posted).toBe(1)
        const older = new TextEncoder().encode(JSON.stringify([
            { type: 'edit-root-text', inserts: [{ afterKey: null, text: '[OLDER]' }] },
        ]))
        if (olderDraft) await storage.set(legacyKey, older)
        account = 'other-account'
        session = await open()
        await session.reconcile()
        expect(await session.readGuardedOutbox()).toBeNull()
        expect(await storage.get(queueKey)).toEqual(sealed)
        expect((await transport.getOverlay(notebook, page)).shapes).toEqual([])
        expect(posted).toBe(1)

        session.dispose()
        account = user
        if (olderDraft) {
            session = await open(web)
            await session.reconcile()
            expect(await storage.get(queueKey)).toEqual(sealed)
            expect(await storage.get(legacyKey)).toEqual(older)
            expect(posted).toBe(1)
            session.dispose()
        }
        session = await open()
        await session.reconcile()
        const settled = await storage.get(queueKey)
        if (olderDraft) expect(JSON.parse(new TextDecoder().decode(settled!))).toEqual({ version: 2, legacyDraft: true })
        else expect(settled).toBeNull()
        expect((await transport.getOverlay(notebook, page)).shapes.map(shape => shape.shapeId)).toEqual(['shape:account-only'])
        expect(posted).toBe(2)
        expect(await storage.get(legacyKey)).toEqual(olderDraft ? older : null)
        if (olderDraft) {
            await expect(session.apply([{ type: 'create-layer', label: 'A new edit' }])).rejects.toThrow()
            expect(await storage.get(legacyKey)).toEqual(older)
            session.dispose()
            account = 'other-account'
            session = await open(web)
            await session.reconcile()
            expect(await storage.get(legacyKey)).toEqual(older)
            expect(posted).toBe(2)
            await storage.delete(legacyKey)
            session.dispose()
            session = await open(web)
            await session.reconcile()
            expect(await storage.get(queueKey)).toBeNull()
        }
    } finally {
        session?.dispose()
        transport.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('a default relay rolls back an exact batch that retains more data than its quota', () => {
    const store = new CloudStore(':memory:')
    try {
        const seed = RmDocument.empty(tablet)
        createRootText(seed)
        insertText(seed, null, 'Base', { authorUuid: tablet })
        const initial = store.putSnapshot(user, notebook, page, encodeSnapshot(seed.serialize(), {
            shapes: [{
                shapeId: 'shape:retained', kind: 'geo', props: { value: 'a'.repeat(24_000) },
                x: 0, y: 0, rotation: 0, renderRevision: 'large', state: 'live', rendered: [],
                version: { ts: 1, actor: tablet },
            }],
        }))
        const before = head(store)
        const bytesUsed = store.usageBytes(user, 'created')
        const acceptedChanges = store.changesSince(user, 0)
        const changed = fork(before.bytes, web, '[WEB]').doc
        const batch = {
            snapshot: encodeSnapshot(changed.serialize(), overlay),
            deltas: [encodeOp({ op: 'delete-object', id: 'different-shape', version: { ts: 1, actor: web } })],
            author: web,
        }
        const wire = encodeSnapshotBatch(batch)
        const publication = { id: crypto.randomUUID(), baseSeq: initial, ordinaryBase: before.revision }
        const limit = bytesUsed + wire.length + 512
        expect(() => store.publishSnapshot(user, notebook, page, wire, publication, () => null, batch, '',
            (_before, after) => { if (after > limit) throw new Error('Quota limit') })).toThrow('Quota limit')
        expect(head(store)).toEqual(before)
        expect(store.changesSince(user, 0)).toEqual(acceptedChanges)
        expect(store.opsSince(user, notebook, page, 0)).toEqual([])
        expect(store.usageBytes(user, 'created')).toBe(bytesUsed)
        expect(store.publishSnapshot(user, notebook, page, wire, publication, () => null, batch))
            .toMatchObject({ kind: 'accepted', duplicate: false })
    } finally {
        store.close()
    }
})

test('a legacy text-only snapshot preserves a newer native layer on a strict relay', () => {
    const { store, initial } = fixture()
    const browser = fork(initial.bytes, web, '[BROWSER]').doc
    const device = fork(initial.bytes, tablet, '[TABLET]').doc
    device.createLayer('New native layer', { authorUuid: tablet })
    native(store, device, initial.revision)

    const saved = publish(store, browser, initial.revision)
    const accepted = RmDocument.parse(head(store).bytes)
    expect(rendered(accepted)).toBe('A[TABLET][BROWSER]🪶Z')
    expect(accepted.layers().some(layer => layer.label === 'New native layer')).toBe(true)
    expect(saved.merged).toBe(true)
})
