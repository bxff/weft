import { expect, test } from 'bun:test'
import { writeBlocks } from '../src/blocks.js'
import { crdtId, END_MARKER } from '../src/crdt-id.js'
import { RmDocument } from '../src/document.js'
import { mergePairedPage } from '../src/paired-page.js'
import { type Line, Pen, PenColor } from '../src/scene-items.js'
import { ROOT_ID } from '../src/scene-tree.js'

const initial = '38bd167c-6889-463d-ab1a-ea34d927c761'
const tablet = '474d6443-b8eb-4268-a9b5-fe504801ec24'
const browser = '6c1b3dc6-4f42-470c-b105-11ba93e45152'

function line(x: number, tool = Pen.BALLPOINT_2): Line {
    return {
        kind: 'line', color: PenColor.BLACK, tool, thicknessScale: 1, startingLength: 0,
        timestamp: END_MARKER, moveId: null,
        points: [{ x, y: 10, speed: 0, width: 4, direction: 0, pressure: 128 }],
    }
}

function fixture() {
    const page = RmDocument.empty(initial)
    const existing = page.appendLine(line(1), { authorUuid: initial })
    return { base: page.serialize(), existing }
}

function append(bytes: Uint8Array, authorUuid: string, x: number) {
    const doc = RmDocument.parse(bytes)
    const block = doc.appendLine(line(x), { authorUuid })
    return { doc, block }
}

function visibleInk(bytes: Uint8Array) {
    const doc = RmDocument.parse(bytes)
    const authors = doc.authorTable()
    return [...doc.tree().walk()].flatMap(([id, item]) =>
        item.kind === 'line' ? [{ author: authors.get(id.part1), clock: id.part2, x: item.points[0]?.x }] : [])
}

test('keeps exact stock bytes for a native stock-only addition', () => {
    const { base } = fixture()
    const { doc, block } = append(base, tablet, 2)
    block.line!.timestamp = ROOT_ID
    const stock = doc.serialize()
    expect(mergePairedPage(base, stock, base)).toEqual({ status: 'merged', bytes: stock })
})

test('publishes a Weft-only append without changing existing ink', () => {
    const { base, existing } = fixture()
    const { doc, block } = append(base, browser, 3)
    const result = mergePairedPage(base, base, doc.serialize())
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(visibleInk(result.bytes)).toEqual([
        { author: initial, clock: existing.itemId.part2, x: 1 },
        { author: browser, clock: block.itemId.part2, x: 3 },
    ])
})

test('deduplicates an identical stroke from both sides', () => {
    const { base } = fixture()
    const { doc } = append(base, browser, 2)
    const both = doc.serialize()
    expect(mergePairedPage(base, both, both)).toEqual({ status: 'merged', bytes: both })
})

test('merges disjoint proved tails while remapping a colliding local author slot', () => {
    const { base: seed, existing } = fixture()
    const original = RmDocument.parse(seed)
    const other = original.createLayer('Second', { authorUuid: initial })
    const base = original.serialize()
    const stock = append(base, tablet, 2)
    const weft = RmDocument.parse(base)
    const block = weft.appendLine(line(3), { authorUuid: browser, parentId: other })
    const itemId = crdtId(block.itemId.part1, block.itemId.part2 + 1)
    block.itemId = itemId
    block.line!.timestamp = itemId
    expect(stock.block.itemId.part1).toBe(block.itemId.part1)

    const result = mergePairedPage(base, stock.doc.serialize(), weft.serialize())
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(visibleInk(result.bytes)).toEqual([
        { author: initial, clock: existing.itemId.part2, x: 1 },
        { author: tablet, clock: stock.block.itemId.part2, x: 2 },
        { author: browser, clock: itemId.part2, x: 3 },
    ])
})

test('holds non-adjacent same-layer tails and distinct equal-clock inserts', () => {
    const { base } = fixture()
    const stock = append(base, tablet, 2).doc.serialize()
    const weft = append(base, browser, 3)
    expect(mergePairedPage(base, stock, weft.doc.serialize()))
        .toEqual({ status: 'held', reason: 'concurrent-stroke-clock' })
    const id = crdtId(weft.block.itemId.part1, weft.block.itemId.part2 + 1)
    weft.block.itemId = id
    weft.block.line!.timestamp = id
    expect(mergePairedPage(base, stock, weft.doc.serialize()))
        .toEqual({ status: 'held', reason: 'unproven-stroke-placement' })
})

test('holds divergent same-ID additions', () => {
    const { base } = fixture()
    const stock = append(base, tablet, 2).doc.serialize()
    const weft = append(base, tablet, 3).doc.serialize()
    expect(mergePairedPage(base, stock, weft)).toEqual({ status: 'held', reason: 'divergent-stroke-id' })
})

test('holds removed or rewritten existing ink and new erase strokes', () => {
    const { base, existing } = fixture()
    const removed = RmDocument.parse(base)
    removed.blocks.splice(removed.blocks.length - 1, 1)
    expect(mergePairedPage(base, removed.serialize(), base).status).toBe('held')

    const changed = RmDocument.parse(base)
    changed.findLineItem(existing.itemId)!.line!.points[0]!.x = 500
    expect(mergePairedPage(base, base, changed.serialize()).status).toBe('held')

    const erased = RmDocument.parse(base)
    erased.appendLine(line(2, Pen.ERASER), { authorUuid: tablet })
    expect(mergePairedPage(base, erased.serialize(), base).status).toBe('held')
})

test('holds catalogue-structure edits and incomplete or raw pages', () => {
    const { base } = fixture()
    const movedLayer = RmDocument.parse(base)
    movedLayer.createLayer('New layer', { authorUuid: tablet })
    expect(mergePairedPage(base, movedLayer.serialize(), base).status).toBe('held')
    expect(mergePairedPage(base, base.subarray(0, -1), base).status).toBe('held')
    const raw = writeBlocks([
        ...RmDocument.parse(base).blocks,
        { type: 'raw', blockType: 0xff, version: { min: 0, current: 0 },
            extraData: new Uint8Array(), data: new Uint8Array(), parseError: null },
    ])
    expect(mergePairedPage(base, raw, base).status).toBe('held')
})

test('carries an unchanged native tombstone without resurrecting the erased line', () => {
    const doc = RmDocument.empty(initial)
    const erased = doc.appendLine(line(1), { authorUuid: initial })
    erased.line = null
    erased.deletedLength = 1
    const visible = doc.appendLine(line(2), { authorUuid: initial })
    const base = doc.serialize()
    const weft = append(base, browser, 3)
    const result = mergePairedPage(base, base, weft.doc.serialize())
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(RmDocument.parse(result.bytes).findLineItem(erased.itemId)?.deletedLength).toBe(1)
    expect(visibleInk(result.bytes)).toEqual([
        { author: initial, clock: visible.itemId.part2, x: 2 },
        { author: browser, clock: weft.block.itemId.part2, x: 3 },
    ])
})
