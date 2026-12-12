import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mergeNativeEdits } from '../src/native-page-merge'
import {
    createRootText, crdtId, deleteText, insertFormatCode, insertText, linearizeRootText, lww, mergeNativePages, Pen, PenColor, RmDocument, rootTextCharPositions,
    setParagraphStyle, ParagraphStyle, uuidToBytesLE, type Line, type SceneLineItemBlock,
} from '../src/index'

const tablet = 'a0000000-0000-4000-a000-000000000001'
const relay = 'b0000000-0000-4000-a000-000000000002'
const owner = 'c0000000-0000-4000-a000-000000000003'

const line = (x: number): Line => ({
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0), moveId: null,
    thicknessScale: 2, startingLength: 0, points: [{ x, y: 0, speed: 0, width: 20, direction: 0, pressure: 128 }],
})

const live = (doc: RmDocument) => doc.blocks.filter((block): block is SceneLineItemBlock =>
    block.type === 'sceneLineItem' && block.deletedLength === 0)

function merge(base: Uint8Array, local: RmDocument, head: RmDocument) {
    const result = mergeNativePages(base, local.serialize(), head.serialize())
    if (!result.ok) throw new Error(result.reason)
    return RmDocument.parse(result.bytes)
}

test('portable authors preserve simultaneous ink and repeat without changing bytes', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const remoteLine = head.appendLine(line(20), { authorUuid: relay })
    const tabletLine = local.appendLine(line(30), { authorUuid: tablet })
    expect(tabletLine.itemId).toEqual(remoteLine.itemId)

    const merged = merge(base, local, head)
    expect(live(merged).map(block => [merged.authorTable().get(block.itemId.part1), block.line!.points[0]!.x]))
        .toEqual([[relay, 20], [tablet, 30]])
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('a stale omission never erases relay ink and a stale copy cannot resurrect a head tombstone', () => {
    const initial = RmDocument.empty(owner)
    const erased = initial.appendLine(line(10), { authorUuid: owner })
    const omitted = initial.appendLine(line(11), { authorUuid: owner })
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    local.blocks.splice(local.blocks.findIndex(block => 'itemId' in block && block.itemId.part2 === omitted.itemId.part2), 1)
    local.appendLine(line(30), { authorUuid: tablet })
    head.tombstone(erased.itemId)
    head.appendLine(line(20), { authorUuid: relay })

    const merged = merge(base, local, head)
    expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([11, 20, 30])
    expect(merged.findLineItem(erased.itemId)?.deletedLength).toBe(1)
})

test('a missing layer declaration cannot prove a physical undo', () => {
    const draft = RmDocument.empty(owner)
    const live = RmDocument.parse(draft.serialize())
    live.appendLine(line(10), { authorUuid: owner })
    const base = live.serialize()
    live.appendLine(line(20), { authorUuid: relay })
    draft.blocks.splice(draft.blocks.findIndex(b => b.type === 'sceneTree'), 1)
    expect(mergeNativeEdits(base, draft.serialize(), live.serialize()).ok).toBe(false)
})

test('explicit scene erase preserves the original placement and a concurrent head addition', () => {
    const initial = RmDocument.empty(owner)
    const prior = initial.appendLine(line(10), { authorUuid: owner })
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const index = local.blocks.findIndex(block => block.type === 'sceneLineItem')
    local.blocks[index] = {
        type: 'sceneTombstoneItem', version: { min: 0, current: 1 }, parentId: prior.parentId, itemId: prior.itemId,
        leftId: crdtId(0, 0), rightId: crdtId(0, 0), deletedLength: 1,
        extraData: new Uint8Array(), extraValueData: new Uint8Array(),
    }
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([20])
    const tombstone = merged.blocks.find(block => block.type === 'sceneTombstoneItem')
    expect(tombstone?.leftId).toEqual(prior.leftId)
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('new layers and independent visible registers retain their native author and group structure', () => {
    const initial = RmDocument.empty(owner)
    const layer = initial.defaultLayerId()!
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const newLayer = local.createLayer('Tablet notes', { authorUuid: tablet })
    local.appendLine(line(30), { authorUuid: tablet, parentId: newLayer })
    head.setLayerVisible(layer, false, { authorUuid: relay })
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(merged.layers().map(({ label, visible }) => [label, visible]))
        .toEqual([['Layer 1', false], ['Tablet notes', true]])
    expect([...merged.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(2)
})

test('concurrent root text additions retain the original clocks and implicit character history', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    const anchor = insertText(initial, null, 'base', { authorUuid: owner })
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const a = insertText(local, crdtId(anchor.part1, anchor.part2 + 3), ' tablet', { authorUuid: tablet })
    const b = insertText(head, crdtId(anchor.part1, anchor.part2 + 3), ' relay', { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(merged.rootTextBlock!.textItems.map(item => [merged.authorTable().get(item.itemId.part1), item.itemId.part2]))
        .toEqual([[owner, anchor.part2], [tablet, a.part2], [relay, b.part2]])
    const text = linearizeRootText(merged.rootTextBlock!.text)[0]!.spans.map(span => span.text).join('')
    expect(text).toStartWith('base')
    expect(text).toContain('tablet')
    expect(text).toContain('relay')
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('editing one of two concurrent text runs keeps the other in place after reopening', () => {
    const doc = RmDocument.empty(owner)
    createRootText(doc)
    const anchor = insertText(doc, null, 'B', { authorUuid: owner })
    const base = doc.serialize()
    const x = RmDocument.parse(base)
    const a = RmDocument.parse(base)
    insertText(x, anchor, 'XY', { authorUuid: relay })
    insertText(a, anchor, 'ab', { authorUuid: tablet })
    const merged = merge(base, x, a)
    const text = (page: RmDocument) => linearizeRootText(page.rootTextBlock!.text)[0]!.spans.map(span => span.text).join('')
    expect(text(merged)).toBe('BXYab')
    const ids = rootTextCharPositions(merged.rootTextBlock!.text).map(c => c.id)
    const bold = RmDocument.parse(merged.serialize())
    insertFormatCode(bold, null, 1, { authorUuid: relay })
    insertFormatCode(bold, ids[4]!, 2, { authorUuid: relay })
    expect(linearizeRootText(RmDocument.parse(bold.serialize()).rootTextBlock!.text)[0]!.spans)
        .toEqual([{ text: 'BXYab', bold: true, italic: false }])

    const front = RmDocument.parse(merged.serialize())
    const trimmed = RmDocument.parse(merged.serialize())
    deleteText(trimmed, [ids[4]!])
    expect(text(RmDocument.parse(trimmed.serialize()))).toBe('BXYa')
    insertText(merged, ids[1]!, '+', { authorUuid: tablet })
    expect(text(merged)).toBe('BX+Yab')
    expect(text(RmDocument.parse(merged.serialize()))).toBe('BX+Yab')
    const prefix = insertText(front, null, 'QR', { authorUuid: tablet })
    deleteText(front, [crdtId(prefix.part1, prefix.part2 + 1)])
    expect(text(RmDocument.parse(front.serialize()))).toBe('QBXYab')
})

test('a real tablet page retains opaque metadata and old tombstone ranges under concurrent adds', () => {
    const base = new Uint8Array(readFileSync(new URL('../../../fixtures/ferrari-bridge-real-page.rm', import.meta.url)))
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const oldBlocks = head.blocks.length
    local.appendLine(line(30), { authorUuid: tablet })
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(merged.blocks.filter(block => block.type !== 'authorIds').slice(0, oldBlocks - 1))
        .toEqual(head.blocks.filter(block => block.type !== 'authorIds').slice(0, oldBlocks - 1))
    expect(live(merged).slice(-2).map(block => block.line!.points[0]!.x)).toEqual([20, 30])
})

test('reused operation IDs, changed opaque bytes, and truncated pages fail closed', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    local.appendLine(line(10), { authorUuid: tablet })
    head.appendLine(line(20), { authorUuid: tablet })
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toMatchObject({ ok: false })
    expect(mergeNativePages(base, local.serialize().subarray(0, -1), head.serialize())).toMatchObject({ ok: false })
    local.blocks.splice(-1, 1, {
        type: 'raw', blockType: 255, version: { min: 1, current: 1 },
        extraData: new Uint8Array(), data: Uint8Array.of(42), parseError: null,
    })
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toMatchObject({ ok: false })
})

test('a carried-through checkpoint tombstone does not erase a later head restoration', () => {
    const initial = RmDocument.empty(owner)
    const stroke = initial.appendLine(line(10), { authorUuid: owner })
    const head = RmDocument.parse(initial.serialize())
    initial.tombstone(stroke.itemId)
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    local.appendLine(line(30), { authorUuid: tablet })
    expect(live(merge(base, local, head)).map(block => block.line!.points[0]!.x)).toEqual([10, 30])
})

test('an unmatched tablet erase cannot delete a live head-only identity', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const tabletLine = local.appendLine(line(10), { authorUuid: owner })
    local.tombstone(tabletLine.itemId)
    head.appendLine(line(20), { authorUuid: owner })
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toMatchObject({ ok: false })
})

test('an explicit native erase range deletes the matched base strokes and keeps each origin', () => {
    const initial = RmDocument.empty(owner)
    const first = initial.appendLine(line(10), { authorUuid: owner })
    const second = initial.appendLine(line(11), { authorUuid: owner })
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    local.tombstone(first.itemId)
    local.findLineItem(first.itemId)!.deletedLength = 2
    local.blocks.pop()
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([20])
    expect(merged.findLineItem(first.itemId)?.deletedLength).toBe(1)
    expect(merged.findLineItem(second.itemId)?.leftId).toEqual(first.itemId)
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('simultaneous ink and text cannot claim the same author clock', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    createRootText(local)
    const typed = insertText(local, null, 'New typing', { authorUuid: owner })
    const stroke = head.appendLine(line(20), { authorUuid: owner })
    expect(typed).toEqual(stroke.itemId)
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toMatchObject({ ok: false })
})

for (const nested of [false, true]) {
    test(`erasing a layer cannot hide concurrent ${nested ? 'nested' : 'direct'} ink`, () => {
        const initial = RmDocument.empty(owner)
        const layer = initial.defaultLayerId()!
        let parent = layer
        if (nested) {
            parent = initial.createLayer('Nested', { authorUuid: owner })
            const group = initial.blocks.find(block => block.type === 'sceneGroupItem'
                && block.nodeId?.part2 === parent.part2)
            if (group?.type !== 'sceneGroupItem') throw new Error('missing nested group')
            group.parentId = layer
            group.leftId = crdtId(0, 0)
        }
        const old = initial.appendLine(line(10), { authorUuid: owner, parentId: parent })
        const base = initial.serialize()
        const local = RmDocument.parse(base)
        local.tombstone(old.itemId)
        const head = RmDocument.parse(base)
        const erased = local.blocks.find(block => block.type === 'sceneGroupItem'
            && block.nodeId?.part2 === layer.part2)
        if (erased?.type !== 'sceneGroupItem') throw new Error('missing erased layer')
        erased.deletedLength = 1
        erased.nodeId = null
        head.appendLine(line(20), { authorUuid: relay, parentId: parent })
        if (nested) head.setLayerVisible(layer, false, { authorUuid: relay })
        for (const reconcile of [mergeNativePages, mergeNativeEdits]) {
            for (const [draft, live] of [[local, head], [head, local]] as const) {
                const result = reconcile(base, draft.serialize(), live.serialize())
                if (!result.ok) throw Error(result.reason)
                const doc = RmDocument.parse(result.bytes)
                expect(doc.layers().map(l => [l.nodeId, l.visible])).toEqual([[layer, !nested]])
                expect([...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])).toEqual([20])
                expect(reconcile(base, draft.serialize(), result.bytes)).toEqual(result)
                const later = RmDocument.parse(result.bytes)
                const membership = later.blocks.find(b => b.type === 'sceneGroupItem' && b.nodeId?.part2 === layer.part2)
                if (membership?.type !== 'sceneGroupItem') throw Error('Missing membership')
                membership.deletedLength = 1
                membership.nodeId = null
                const deletion = reconcile(result.bytes, later.serialize(), result.bytes)
                if (!deletion.ok) throw Error(deletion.reason)
                expect(RmDocument.parse(deletion.bytes).layers()).toHaveLength(0)
            }
        }
    })
}

test('ink follows a moved group without restoring its deleted parent', () => {
    const moved = RmDocument.empty(owner)
    const outer = moved.blocks.find(b => b.type === 'sceneGroupItem')!
    const inner = moved.createLayer('Moved', { authorUuid: owner })
    const link = moved.blocks.findLast(b => b.type === 'sceneGroupItem')!
    link.parentId = outer.nodeId!
    link.leftId = crdtId(0, 0)
    const base = moved.serialize()
    const peer = RmDocument.parse(base)
    peer.appendLine(line(30), { authorUuid: tablet, parentId: inner })
    const id = crdtId(link.itemId.part1, 999)
    moved.blocks.push({ ...link, itemId: id, parentId: outer.parentId, leftId: outer.itemId })
    for (const item of [outer, link]) {
        item.deletedLength = 1
        item.nodeId = null
    }
    for (const doc of [merge(base, moved, peer), merge(base, peer, moved)]) {
        expect(doc.layers().map(l => l.nodeId)).toEqual([inner])
        expect([...doc.tree().walk()].map(([, item]) => item.kind)).toEqual(['group', 'line'])
    }
})

for (const hasRootText of [false, true]) {
    test(`cyclic text cannot be imported into a page ${hasRootText ? 'with' : 'without'} existing text`, () => {
        const initial = RmDocument.empty(owner)
        if (hasRootText) createRootText(initial)
        const base = initial.serialize()
        const local = RmDocument.parse(base)
        const head = RmDocument.parse(base)
        if (!hasRootText) createRootText(local)
        const id = insertText(local, null, 'Cyclic', { authorUuid: tablet })
        local.rootTextBlock!.textItems[0]!.leftId = id
        head.appendLine(line(20), { authorUuid: relay })
        expect(mergeNativePages(base, local.serialize(), head.serialize())).toEqual({
            ok: false, reason: 'Native sequence origins would form a cycle',
        })
    })
}

const localImage = 'de000000-0000-4000-a000-000000000001'
const headImage = 'de000000-0000-4000-a000-000000000002'

function addImage(doc: RmDocument, author: string, uuid: string, register = true, ext = 'png') {
    const slot = doc.resolveAuthor(author)
    const timestamp = crdtId(slot, doc.maxClock() + 1)
    if (register) doc.blocks.push({
        type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: new Uint8Array(),
        images: [{ uuid, filename: lww(timestamp, `${uuid}.${ext}`), flags: lww(timestamp, Uint8Array.of(17, 0)) }],
    })
    return doc.appendImage({
        kind: 'image', uuid: lww(timestamp, uuidToBytesLE(uuid)), timestamp, filename: null,
        vertices: [0, 300, 0, 0, 200, 300, 1, 0, 200, 600, 1, 1, 0, 600, 0, 1],
        indices: [0, 1, 2, 2, 3, 0],
    }, { authorUuid: author })
}

test('independently verified new native image retains both branches and is repeatable', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    addImage(local, tablet, localImage)
    addImage(head, relay, headImage)
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toEqual({
        ok: false, reason: 'Native image asset bytes are unverified',
    })
    const options = { verifiedImageAssets: new Set([`${localImage}.png`]) }
    const result = mergeNativePages(base, local.serialize(), head.serialize(), options)
    if (!result.ok) throw new Error(result.reason)
    const merged = RmDocument.parse(result.bytes)
    expect([...merged.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item.filename] : []).sort())
        .toEqual([`${localImage}.png`, `${headImage}.png`].sort())
    expect(mergeNativePages(base, local.serialize(), result.bytes, options)).toEqual(result)
})

for (const removed of [false, true]) {
    test(`native image registration cannot replace an asset ${removed ? 'removed after the checkpoint' : 'already at head'}`, () => {
        const initial = RmDocument.empty(owner)
        addImage(initial, owner, localImage)
        const base = initial.serialize()
        const local = RmDocument.parse(base)
        const head = RmDocument.parse(base)
        const registry = local.blocks.find(block => block.type === 'sceneImageInfo')
        if (!registry) throw new Error('missing image registry')
        registry.images[0]!.filename = lww(crdtId(1, 900), `${localImage}.jpg`)
        if (removed) {
            head.blocks.splice(head.blocks.findIndex(block => block.type === 'sceneImageItem'), 1)
            head.blocks.splice(head.blocks.findIndex(block => block.type === 'sceneImageInfo'), 1)
        } else {
            head.appendLine(line(20), { authorUuid: relay })
        }
        expect(mergeNativePages(base, local.serialize(), head.serialize(), {
            verifiedImageAssets: new Set([`${localImage}.jpg`]),
        })).toEqual({ ok: false, reason: 'Native image registration would overwrite an earlier asset' })
    })
}

test('an image placement cannot acquire its registration from another branch', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    addImage(local, tablet, localImage, false)
    addImage(head, relay, localImage)
    expect(mergeNativePages(base, local.serialize(), head.serialize(), {
        verifiedImageAssets: new Set([`${localImage}.png`]),
    })).toEqual({ ok: false, reason: 'Native image requires its own new registration and placement' })
})

test('an image registration alone cannot be grafted onto a head placement', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    addImage(local, tablet, localImage)
    local.blocks.pop()
    addImage(head, relay, localImage, false)
    expect(mergeNativePages(base, local.serialize(), head.serialize(), {
        verifiedImageAssets: new Set([`${localImage}.png`]),
    })).toEqual({ ok: false, reason: 'Native image registry addition has no placement' })
})

test('native glyph changes defer without PDF source identity', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const slot = local.resolveAuthor(tablet)
    local.blocks.push({
        type: 'sceneGlyphItem', version: { min: 1, current: 1 },
        parentId: local.defaultLayerId()!, itemId: crdtId(slot, 100), leftId: crdtId(0, 0), rightId: crdtId(0, 0),
        deletedLength: 0, extraData: new Uint8Array(), extraValueData: new Uint8Array(),
        glyph: {
            kind: 'glyphRange', start: 5, length: 3, text: 'pdf',
            color: PenColor.YELLOW, rectangles: [{ x: 1, y: 2, w: 15, h: 10 }],
        },
    })
    head.appendLine(line(10), { authorUuid: relay })
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toEqual({
        ok: false, reason: 'Opaque native records changed',
    })
})

test('an update to a layer whose membership disappeared at head is deferred', () => {
    const initial = RmDocument.empty(owner)
    const layer = initial.defaultLayerId()!
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    local.setLayerVisible(layer, false, { authorUuid: tablet })
    head.blocks.splice(head.blocks.findIndex(block => block.type === 'sceneGroupItem'), 1)
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toEqual({
        ok: false, reason: 'Native edit refers to an unreachable or ambiguous layer',
    })
})

test('a paragraph style update cannot silently target text erased at head', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    const anchor = insertText(initial, null, '\nSecond paragraph', { authorUuid: owner })
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    setParagraphStyle(local, anchor, ParagraphStyle.HEADING, { authorUuid: tablet })
    deleteText(head, [anchor])
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toEqual({
        ok: false, reason: 'Native paragraph style lost its text anchor',
    })
})

test('a new item colliding with a head-only tombstone defers instead of silently dropping the addition', () => {
    const base = RmDocument.empty(owner).serialize()
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    local.appendLine(line(10), { authorUuid: tablet })
    const erased = head.appendLine(line(20), { authorUuid: tablet })
    head.tombstone(erased.itemId)
    expect(mergeNativePages(base, local.serialize(), head.serialize())).toEqual({
        ok: false, reason: 'Concurrent native items reused an identity',
    })
})
