import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ANCHOR_TEXT_END, createRootText, crdtId, crdtIdEquals, encodeStyleExtra, END_MARKER, insertText, ParagraphStyle, Pen, PenColor, RmDocument, ROOT_ID, writeBlocks, type CrdtId, type SceneLineItemBlock } from '@weft/rm-format'
import { applyRemoteOps, decodeOp, encodeOp, encodeSnapshot, idToOpRef, lineBlockToAddOp, mergeOverlayDocuments, type OverlayDocument } from '@weft/sync-engine'
import type { NativeInkPublication } from '../src/native-ink-origin-protocol'
import { createNativeInkOrigin, mergeNativeInkOrigin } from '../src/native-ink-origin'
import { startCloud } from '../src/server'

const tablet = '726a3862-c538-4181-a315-0f58fce78ae1'
const web = '618d814a-dfcf-46ef-b0ee-d891ef537978'
const origin = 'a46a75a0-e33e-40a3-b16f-aa7d6c597c18'

function stroke(doc: RmDocument, x: number, author = tablet, parentId?: CrdtId) {
    const block = doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 3, startingLength: 0,
        points: [{ x, y: 45, speed: 0, direction: 0, width: 5, pressure: 100 }],
        timestamp: ROOT_ID, moveId: null,
    }, { authorUuid: author, parentId })
    if (author === tablet) {
        block.version = { min: 2, current: 2 }
        block.line!.timestamp = ROOT_ID
    }
    return block
}

function ink(bytes: Uint8Array) {
    const page = RmDocument.parse(bytes)
    return page.blocks.filter((b): b is SceneLineItemBlock => b.type === 'sceneLineItem' && !!b.line)
        .map(b => [page.authorTable().get(b.itemId.part1), b.line!.points[0]!.x])
        .sort((a, b) => Number(a[1]) - Number(b[1]))
}

test('marker-linked ink preserves either arrival order and requires an unbroken live prefix', () => {
    const initial = RmDocument.empty(tablet)
    const prior = stroke(initial, 10)
    const base = initial.serialize()
    const marked = createNativeInkOrigin(base, origin)!
    expect(marked).toBeTruthy()
    const marker = { author: origin, clock: marked.clock }
    const native = RmDocument.parse(marked.bytes)
    const first = stroke(native, 30)
    const branch = native.serialize()
    const browser = RmDocument.parse(base)
    const remoteStroke = lineBlockToAddOp(browser, stroke(browser, 20, web))

    const noHistory = new Map<string, NativeInkPublication>()
    const merge = (candidate: Uint8Array, head: Uint8Array, published = noHistory) =>
        mergeNativeInkOrigin(marked.bytes, candidate, head, marker, [], published)
    const nativeFirst = merge(branch, base)!
    const combined = RmDocument.parse(nativeFirst.bytes)
    applyRemoteOps(combined, { shapes: [] }, [remoteStroke])
    const relayFirst = merge(branch, browser.serialize())!
    const all = [[tablet, 10], [web, 20], [tablet, 30]]
    expect(ink(combined.serialize())).toEqual(all)
    expect(ink(relayFirst.bytes)).toEqual(all)
    const accepted = relayFirst.published
    expect(merge(branch, relayFirst.bytes, accepted)).toBeNull()
    expect(merge(branch, browser.serialize(), accepted)).toBeNull()

    stroke(native, 40)
    const progressive = merge(native.serialize(), relayFirst.bytes, accepted)!
    expect(ink(progressive.bytes)).toEqual([...all, [tablet, 40]])
    expect(merge(native.serialize(), relayFirst.bytes)).toBeNull()
    expect(merge(branch, progressive.bytes, progressive.published)).toBeNull()

    const deleted = RmDocument.parse(relayFirst.bytes)
    const formerlyLive = deleted.blocks.find((b): b is SceneLineItemBlock =>
        b.type === 'sceneLineItem' && b.line?.points[0]?.x === 30)!
    formerlyLive.line = null
    formerlyLive.deletedLength = 1
    expect(merge(native.serialize(), deleted.serialize(), accepted)).toBeNull()

    const originLink = first.leftId
    first.leftId = prior.itemId
    expect(merge(native.serialize(), browser.serialize())).toBeNull()
    first.leftId = originLink
    native.blocks.splice(native.blocks.findIndex(b => b.type === 'sceneLineItem' && b.line?.points[0]?.x === 10), 1)
    expect(merge(native.serialize(), browser.serialize())).toBeNull()
})

test('undo compares published geometry, and redo requires the durable tombstone and matching geometry', () => {
    const base = RmDocument.empty(tablet).serialize()
    const marked = createNativeInkOrigin(base, origin)!
    const native = RmDocument.parse(marked.bytes)
    const original = stroke(native, 10)
    const marker = { author: origin, clock: marked.clock }
    const pen = native.serialize()
    const first = mergeNativeInkOrigin(marked.bytes, pen, base, marker, [], new Map())!
    const tampered = RmDocument.parse(first.bytes)
    const publishedStroke = tampered.blocks.at(-1) as SceneLineItemBlock
    publishedStroke.line!.points[0]!.x = 44
    original.deletedLength = 1
    original.line = null
    const undo = native.serialize()
    const merge = (candidate: Uint8Array, head = first.bytes, accepted = first.published, proof = first.undo) =>
        mergeNativeInkOrigin(marked.bytes, candidate, head, marker, [], accepted, proof)
    expect(merge(undo, tampered.serialize())).toBeNull()
    const erased = merge(undo)!
    expect(erased.undo).toBeDefined()
    expect(merge(pen, first.bytes, erased.published, erased.undo)).toBeNull()

    const redo = stroke(native, 11)
    redo.line!.moveId = original.itemId
    expect(merge(native.serialize(), erased.bytes, erased.published, erased.undo)).toBeNull()
    redo.line!.points[0]!.x = 10
    const compacted = RmDocument.parse(erased.bytes)
    compacted.blocks.pop()
    expect(merge(native.serialize(), compacted.serialize(), erased.published, erased.undo)).toBeNull()
    expect(merge(native.serialize(), erased.bytes, erased.published)).toBeNull()
    expect(merge(native.serialize(), erased.bytes, erased.published, erased.undo)).not.toBeNull()
})


test('enrollment leaves a forked preimage untouched', () => {
    const base = RmDocument.empty(tablet)
    const root = stroke(base, 1)
    stroke(base, 2)
    stroke(base, 3, web).leftId = root.itemId
    expect(createNativeInkOrigin(base.serialize(), origin)).toBeNull()
})

test('layered ink uses its own marker and preserves concurrent ink in another layer', () => {
    const initial = RmDocument.empty(tablet)
    const lower = initial.defaultLayerId()!
    const upper = initial.createLayer('Annotations', { authorUuid: tablet })
    stroke(initial, 10, tablet, lower)
    stroke(initial, 20, tablet, upper)
    const hidden = initial.createLayer('Hidden group', { authorUuid: tablet })
    const tree = initial.blocks.filter(block => block.type === 'sceneTree').at(-1)!
    const link = initial.blocks.filter(block => block.type === 'sceneGroupItem').at(-1)!
    const node = initial.blocks.filter(block => block.type === 'treeNode').at(-1)!
    tree.parentId = lower
    link.parentId = lower
    // The layer helper placed its group link before line blocks on disk.
    // Keep that physical frontier and make the prior line follow the group.
    link.leftId = END_MARKER
    const firstLine = initial.blocks.find(block => block.type === 'sceneLineItem') as SceneLineItemBlock
    firstLine.leftId = link.itemId
    node.visible.value = false
    stroke(initial, 25, tablet, hidden)
    const base = initial.serialize()
    const marked = createNativeInkOrigin(base, origin)!
    const marker = { author: origin, clock: marked.clock }
    const native = RmDocument.parse(marked.bytes)
    // Xochitl serializes the lower layer's marker before the upper ink.
    const lowerMarker = native.blocks.find(block => block.type === 'sceneLineItem' &&
        block.deletedLength === 1 && crdtIdEquals(block.parentId, lower))!
    const upperInk = native.blocks.find(block => block.type === 'sceneLineItem' && crdtIdEquals(block.parentId, upper))!
    native.blocks.splice(native.blocks.indexOf(lowerMarker), 1)
    native.blocks.splice(native.blocks.indexOf(upperInk), 0, lowerMarker)
    stroke(native, 40, tablet, upper)
    const branch = native.serialize()
    const browser = RmDocument.parse(base)
    stroke(browser, 30, web, lower)

    const merge = (candidate: Uint8Array, head: Uint8Array, published = new Map<string, NativeInkPublication>()) =>
        mergeNativeInkOrigin(marked.bytes, candidate, head, marker, [], published)
    const movedWithinLayer = RmDocument.parse(branch)
    const index = movedWithinLayer.blocks.findIndex(block => block.type === 'sceneLineItem' && block.deletedLength === 1)
    const [tombstone] = movedWithinLayer.blocks.splice(index, 1)
    movedWithinLayer.blocks.unshift(tombstone!)
    expect(merge(movedWithinLayer.serialize(), base)).toBeNull()
    const parallel = merge(branch, browser.serialize())!
    expect(ink(parallel.bytes)).toEqual([[tablet, 10], [tablet, 20], [tablet, 25], [web, 30], [tablet, 40]])
    const merged = RmDocument.parse(parallel.bytes)
    expect(merged.layers()).toEqual(initial.layers())
    expect(merged.blocks.find(block => block.type === 'treeNode' && crdtIdEquals(block.nodeId, hidden))).toEqual(node)
    const published = merge(branch, base)!
    const added = stroke(native, 50, tablet, lower)
    const both = merge(native.serialize(), published.bytes, published.published)!
    expect(ink(both.bytes)).toEqual([[tablet, 10], [tablet, 20], [tablet, 25], [tablet, 40], [tablet, 50]])
    expect(merge(native.serialize(), parallel.bytes, parallel.published)).toBeNull()

    added.leftId = native.appendFrontier(upper)
    expect(merge(native.serialize(), published.bytes, published.published)).toBeNull()
    stroke(browser, 60, web, upper)
    expect(merge(branch, browser.serialize())).toBeNull()
})

test('native ink preserves exact root text and rejects competing typed changes', () => {
    const typist = 'a99a75a0-e33e-40a3-b16f-aa7d6c597c18'
    const initial = RmDocument.empty(tablet)
    stroke(initial, 10)
    createRootText(initial)
    insertText(initial, null, 'root 🪶 text', { authorUuid: typist })
    const styleOrigin = initial.rootTextBlock!.textItems[0]!.itemId
    const style = { timestamp: styleOrigin, value: ParagraphStyle.BASIC, extra: encodeStyleExtra({ size: 2, indent: 1 }) }
    initial.rootTextBlock!.text.styles.set(`${styleOrigin.part1}:600`, style)
    const opaque = RmDocument.parse(initial.serialize())
    const opaqueStyle = { ...style, extra: Uint8Array.of(0x21, 9, 0x34, 0, 0, 0, 0) }
    opaque.rootTextBlock!.text.styles.set(`${styleOrigin.part1}:600`, opaqueStyle)
    expect(createNativeInkOrigin(opaque.serialize(), origin)).toBeNull()
    const base = initial.serialize()
    const marked = createNativeInkOrigin(base, origin)!
    expect(marked.hasRootText).toBe(true)
    expect(marked.clock).toBeGreaterThan(Math.max(600, initial.maxClock()))

    const native = RmDocument.parse(marked.bytes)
    const authored = stroke(native, 30)
    authored.itemId = { part1: authored.itemId.part1, part2: marked.clock + 1 }
    const browser = RmDocument.parse(base)
    stroke(browser, 20, web)
    const expected = writeBlocks([browser.rootTextBlock!])
    const current = browser.serialize()
    const merge = (branch: Uint8Array, head = current) => mergeNativeInkOrigin(
        marked.bytes, branch, head, { author: origin, clock: marked.clock }, [], new Map(),
    )
    const combined = merge(native.serialize())!
    expect(ink(combined.bytes)).toEqual([[tablet, 10], [web, 20], [tablet, 30]])
    expect(writeBlocks([RmDocument.parse(combined.bytes).rootTextBlock!])).toEqual(expected)
    expect(writeBlocks([native.rootTextBlock!])).toEqual(writeBlocks([initial.rootTextBlock!]))

    // Matching wire does not establish unchanged text if its author slot was
    // rebound. This guard intentionally also holds any numeric slot rewiring.
    const rebound = RmDocument.parse(current)
    const slot = rebound.rootTextBlock!.textItems[0]!.itemId.part1
    const table = rebound.blocks.find(block => block.type === 'authorIds' && block.authors.has(slot))!
    if (table.type !== 'authorIds') throw new Error('fixture author table absent')
    table.authors.set(slot, crypto.randomUUID())
    expect(merge(native.serialize(), rebound.serialize())).toBeNull()

    const edited = RmDocument.parse(current)
    insertText(edited, null, 'concurrent', { authorUuid: web })
    expect(merge(native.serialize(), edited.serialize())).toBeNull()
    insertText(native, null, 'different', { authorUuid: tablet })
    expect(merge(native.serialize())).toBeNull()
})

test('a text reanchor preserves cumulative pen saves and the relay redirects late erases', async () => {
    const authority = crypto.randomUUID()
    const dir = mkdtempSync(join(tmpdir(), 'weft-reanchor-test-'))
    const options = { port: 0, db: join(dir, 'relay.db'), experimentalNativeBranch: true, pairedSync: true as const, guardedSaveEpoch: authority }
    let relay = startCloud(options)
    try {
        const original = RmDocument.empty(tablet)
        createRootText(original)
        insertText(original, null, 'A 🪶😀🧭 line of text', { authorUuid: tablet })
        const source = stroke(original, 10, web)
        source.line!.points.push({ ...source.line!.points[0]!, x: 12, y: 48 })
        const account = 'typed-reanchor-fixture'
        const doc = crypto.randomUUID(), page = crypto.randomUUID()
        let { store } = relay
        store.putDocuments(account, JSON.stringify({ documents: [
            { id: doc, type: 'notebook', name: 'Reanchor fixture', parent: '', pages: [{ id: page }] },
        ] }))
        const overlay: OverlayDocument = { shapes: [{
            shapeId: 'rectangle', kind: 'draw-native', props: {}, x: 10, y: 45, rotation: 0,
            rendered: [{ partKey: 'whole', items: [{ authorUuid: web, clock: source.itemId.part2 }], contentHash: 'ink' }],
            renderRevision: 'before-reanchor', state: 'live', version: { ts: 100, actor: web },
        }] }
        store.putSnapshot(account, doc, page, encodeSnapshot(original.serialize(), overlay))
        const base = store.reconstructDevicePage(account, doc, page)
        const token = store.mintDeviceToken(account, 'tablet')
        const requestId = crypto.randomUUID(), journalAnchor = crypto.randomUUID()
        const hash = (value: Uint8Array) => new Bun.CryptoHasher('sha256').update(value).digest('hex')
        const send = (method: string, body: string | Uint8Array, headers = {}) => relay.fetch(new Request(
            `http://localhost/api/documents/${doc}/pages/${page}/native-ink-origin`, {
                method, body: typeof body === 'string' ? body : Buffer.from(body),
                headers: { 'x-device-token': token, 'x-weft-native-ancestry': 'root', ...headers },
            },
        ))
        const issued = await send('POST', JSON.stringify({
            requestId, journalAnchor, authority, baseRevision: base.revision, baseSha256: hash(base.bytes),
        }))
        expect(issued.status).toBe(200)
        const marked = new Uint8Array(await issued.arrayBuffer())
        const saved = RmDocument.parse(marked)
        const markerId = saved.blocks.findLast(block => block.type === 'sceneLineItem')!.itemId
        const marker = { author: saved.authorTable().get(markerId.part1)!, clock: markerId.part2 }
        const text = saved.rootTextBlock!.textItems
        const run = text[0]!
        const value = run.value as string
        const split = 'A 🪶😀🧭'.length
        text.splice(0, 1, { ...run, value: value.slice(0, split) }, {
            ...run, itemId: crdtId(run.itemId.part1, run.itemId.part2 + split),
            leftId: crdtId(run.itemId.part1, run.itemId.part2 + split - 1), value: value.slice(split),
        })
        const old = saved.findLineItem(source.itemId)!
        const oldInk = old.line!
        saved.tombstone(old.itemId)
        let left = saved.blocks.findLast(block => block.type === 'sceneLineItem')!.itemId
        const utf16Tail = run.itemId.part2 + value.length - 1
        expect(utf16Tail).toBeGreaterThan(marker.clock)
        let clock = utf16Tail
        const id = () => crdtId(saved.resolveAuthor(tablet), ++clock)
        const empty = new Uint8Array()
        const addAnchor = (x: number, relocation = false) => {
            const group = id()
            const link = id()
            saved.blocks.push({
                type: 'sceneTree', version: { min: 1, current: 1 }, extraData: empty,
                treeId: group, parentId: old.parentId, nodeId: END_MARKER, isUpdate: true,
            }, {
                type: 'treeNode', version: { min: 1, current: 2 }, extraData: empty, nodeId: group,
                label: { timestamp: END_MARKER, value: '' }, visible: { timestamp: END_MARKER, value: true },
                anchorId: { timestamp: id(), value: ANCHOR_TEXT_END },
                anchorType: { timestamp: id(), value: 2 },
                anchorThreshold: { timestamp: id(), value: 36 },
                anchorOriginX: { timestamp: group, value: -5 },
            }, {
                type: 'sceneGroupItem', version: { min: 1, current: 1 }, extraData: empty, extraValueData: empty,
                nodeId: group, parentId: old.parentId, itemId: link, leftId: left,
                rightId: END_MARKER, deletedLength: 0,
            })
            left = link
            const line = relocation ? {
                ...oldInk, moveId: old.itemId, points: oldInk.points.map(point => ({ ...point, x: point.x + 5 })),
            } : { ...oldInk, timestamp: ROOT_ID, points: [{ ...oldInk.points[0]!, x }] }
            saved.blocks.push({
                ...old, version: { min: relocation ? 0 : 2, current: 2 }, itemId: id(),
                leftId: END_MARKER, rightId: END_MARKER, parentId: group, deletedLength: 0, line,
            })
        }
        addAnchor(30)
        addAnchor(15, true)
        const first = saved.serialize()
        addAnchor(40)
        const second = saved.serialize()
        const erase = { op: 'tombstone' as const, id: idToOpRef(original, source.itemId) }
        const head = RmDocument.parse(base.bytes)
        stroke(head, 20, web)
        const merge = (capture: Uint8Array, bytes: Uint8Array, published = new Map<string, NativeInkPublication>()) =>
            mergeNativeInkOrigin(marked, capture, bytes, marker, [], published)
        const unmarked = RmDocument.parse(first)
        unmarked.blocks = unmarked.blocks.filter(block =>
            block.type !== 'sceneLineItem' || !crdtIdEquals(block.itemId, markerId))
        for (const block of unmarked.blocks) {
            if (block.type === 'authorIds') block.authors.delete(markerId.part1)
            if (block.type === 'sceneGroupItem' && crdtIdEquals(block.leftId, markerId)) block.leftId = source.itemId
        }
        const replayUnmarked = () => mergeNativeInkOrigin(base.bytes, unmarked.serialize(), base.bytes, null, [], new Map())
        expect(replayUnmarked()?.published.size).toBe(2)
        const freshPen = unmarked.blocks.find(block =>
            block.type === 'sceneLineItem' && block.line?.points[0]?.x === 30)
        if (freshPen?.type !== 'sceneLineItem') throw new Error('fixture pen missing')
        freshPen.itemId = crdtId(freshPen.itemId.part1, utf16Tail)
        expect(replayUnmarked()).toBeNull()
        const accepted = merge(first, head.serialize())!
        expect(accepted?.moves?.size).toBe(1)
        const cumulative = merge(second, accepted.bytes, accepted.published)!
        expect(ink(cumulative.bytes)).toEqual([[tablet, 15], [web, 20], [tablet, 30], [tablet, 40]])
        expect(merge(second, head.serialize())?.bytes).toEqual(cumulative.bytes)
        const collapsed = RmDocument.parse(first)
        for (const block of collapsed.blocks) {
            if (block.type === 'sceneLineItem' && block.line?.moveId) {
                for (const point of block.line.points) point.x = Math.fround(1e20)
                const anchor = collapsed.blocks.find(node => node.type === 'treeNode' && crdtIdEquals(node.nodeId, block.parentId))
                if (anchor?.type === 'treeNode') anchor.anchorOriginX!.value = Math.fround(-1e20)
            }
        }
        expect(merge(collapsed.serialize(), head.serialize())).toBeNull()
        const changedText = RmDocument.parse(first)
        changedText.rootTextBlock!.textItems[0]!.value = 'New'
        expect(merge(changedText.serialize(), head.serialize())).toBeNull()
        const inflated = RmDocument.parse(first)
        inflated.rootTextBlock!.textItems[0]!.deletedLength = 100_000_000
        expect(merge(inflated.serialize(), head.serialize())).toBeNull()
        const overlap = RmDocument.parse(first)
        const overlappingRun = overlap.rootTextBlock!.textItems[1]!
        overlappingRun.itemId = crdtId(overlappingRun.itemId.part1, overlappingRun.itemId.part2 - 1)
        expect(merge(overlap.serialize(), head.serialize())).toBeNull()

        const imported = RmDocument.parse(cumulative.bytes)
        applyRemoteOps(imported, { shapes: [] }, [erase])
        expect(ink(imported.serialize())).toEqual(ink(cumulative.bytes))
        applyRemoteOps(head, { shapes: [] }, [erase])
        expect(merge(first, head.serialize())).toBeNull()

        const captureId = crypto.randomUUID(), captureSha256 = hash(second)
        const grant = await send('PATCH', JSON.stringify({ enrollmentId: requestId, journalAnchor, authority,
            captureId, captureSha256, generation: 1, witness: 'editor-current-v1' }))
        expect(grant.status).toBe(200)
        const { grantId } = await grant.json()
        const committed = await send('PUT', second, { 'x-weft-native-enrollment': requestId, 'x-weft-native-grant': grantId,
            'x-weft-stock-capture': captureId, 'x-weft-stock-sha256': captureSha256 })
        expect(committed.status).toBe(200)
        const recovered = store.readRecoveryPage(account, doc, page, null, null, { checkOverlayInk: true })?.body
        expect(recovered?.nativeOverlayRefsVerified).toBe(true)
        const adopted = mergeOverlayDocuments(overlay, recovered!.overlay)
        expect(adopted.shapes[0]?.state).toBe('detached')
        expect(adopted.shapes[0]?.x).toBe(10)
        expect(adopted.shapes[0]?.rendered[0]?.items).toEqual(recovered!.overlay.shapes[0]!.rendered[0]!.items)
        relay.stop()
        store.close()
        relay = startCloud(options)
        store = relay.store
        const cursor = store.latestOpSeq(account, doc, page)
        store.appendOps(account, doc, page, [encodeOp(erase)], web)
        const moved = adopted.shapes[0]!.rendered[0]!.items[0]!
        expect(store.opsSince(account, doc, page, cursor).map(row => decodeOp(row.op)))
            .toEqual([{ op: 'tombstone', id: { author: moved.authorUuid, clock: moved.clock } }])
        expect(ink(store.reconstructDevicePage(account, doc, page).bytes)).toEqual([[tablet, 30], [tablet, 40]])
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(dir, { recursive: true, force: true })
    }
})
