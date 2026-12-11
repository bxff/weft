import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
    createRootText, crdtId, insertText, linearizeRootText, mergeNativePages, Pen, PenColor, RmDocument,
    type Line, type SceneLineItemBlock,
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
