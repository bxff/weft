import { beforeAll, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import init, { desktop_can_copy, desktop_edit, desktop_merge, desktop_photos_unchanged, desktop_received } from '../../../device/target/revisions/weft_revisions.js'
import { crdtId, lww, Pen, RmDocument } from '../../../packages/rm-format/src'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { redrawnLabel, scene, stroke } from './mac-scene'

beforeAll(async () => {
    const bytes = await readFile(new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url))
    await init({ module_or_path: bytes })
})

// Opposite to canonical author order. Both concurrent writers will allocate
// their next mark in slot 3 on the page with the already-agreed move.
const id = (n: number) => n.toString(16).padStart(8, '0') + '-1111-4222-8333-444444444444'
const vertices = (x: number) => [x, 0, 0, 0, x + 120, 0, 1, 0, x + 120, 90, 1, 1, x, 90, 0, 1]
function page() {
    const authorUuid = id(4), assetUuid = id(8)
    const doc = RmDocument.empty(authorUuid)
    applyOps(doc, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename: assetUuid + '.png', vertices: vertices(0),
    }], { authorUuid })
    doc.appendLines([stroke(0), stroke(1)], { authorUuid })
    return doc.serialize()
}

function append(bytes: Uint8Array, author: number) {
    const doc = RmDocument.parse(bytes)
    doc.appendLine(stroke(author + 10), { authorUuid: id(author) })
    return doc.serialize()
}

test('an unbased stroke copy cannot introduce erasers or empty live lines', () => {
    const base = page()
    for (const tool of [Pen.ERASER, Pen.ERASER_AREA, Pen.MASKED_ERASER, Pen.CLEAR_PAGE, Pen.SELECTION, null]) {
        const d = RmDocument.parse(base)
        const mark = stroke(5)
        if (tool === null) mark.points = []
        else mark.tool = tool
        d.appendLine(mark, { authorUuid: id(2) })
        expect(desktop_can_copy(base, d.serialize(), new Uint8Array())).toBeFalse()
        d.appendLine(stroke(6), { authorUuid: id(2) })
        expect(desktop_can_copy(base, d.serialize(), new Uint8Array())).toBeFalse()
    }
    expect(desktop_can_copy(base, append(base, 2), new Uint8Array())).toBeTrue()
})

test('a shorter desktop prefix does not turn an undone pen into a draft stroke', () => {
    const { base } = scene(4, 1, false)
    const { next, overlay } = redrawnLabel(base)
    const desktop = RmDocument.parse(base)
    expect(desktop.blocks.pop()?.type).toBe('sceneLineItem')
    expect(desktop_can_copy(desktop.serialize(), next, Buffer.from(overlay, 'base64'))).toBeFalse()
})

test('a label cannot bring an unrelated author back after Undo removed its entire entry', () => {
    const { base } = scene(4, 1, false)
    const prior = append(base, 9)
    const { next, overlay } = redrawnLabel(Buffer.from(prior))
    expect(desktop_can_copy(base, next, Buffer.from(overlay, 'base64'))).toBeFalse()
})

function move(bytes: Uint8Array, photo: boolean, author: number) {
    const doc = RmDocument.parse(bytes)
    const block = doc.blocks.find(b => photo ? b.type === 'sceneImageItem' && b.image : b.type === 'sceneLineItem' && b.line)
    if (block?.type !== 'sceneLineItem' && block?.type !== 'sceneImageItem') throw Error('missing item')
    const ref = { authorUuid: doc.authorTable().get(block.itemId.part1)!, clock: block.itemId.part2 }
    const x = 10 * author
    applyOps(doc, { shapes: [] }, [block.type === 'sceneImageItem' ?
        { type: 'move-image', item: ref, vertices: vertices(x) } :
        { type: 'transform-ink', items: [{ ref, points: block.line!.points, translation: { x, y: 0 } }] },
    ], { authorUuid: id(author) })
    return doc.serialize()
}

// Compare portable identities and complete sample data independently of
// the native merge. Position links use the receiving document's slot table.
function pens(bytes: Uint8Array) {
    const doc = RmDocument.parse(bytes), table = doc.authorTable()
    return new Map([...doc.tree().walk()].flatMap(([key, item]) =>
        item.kind === 'line' ? [[table.get(key.part1) + ':' + key.part2, item.points] as const] : []))
}

test('two writers can draw over an already moved photo without renumbering it', () => {
    const base = move(page(), true, 3)
    const left = append(base, 2), right = append(base, 1)
    const expected = new Map([...pens(left), ...pens(right)])
    expect(expected.size).toBe(4)
    for (const [draft, stock] of [[left, right], [right, left]] as const) {
        expect(desktop_edit(base, draft)).toBeTrue()
        expect(desktop_edit(base, stock)).toBeTrue()
        const result = desktop_merge(base, draft, stock)!
        expect(result).toBeDefined()
        expect(pens(result)).toEqual(expected)
        expect(desktop_photos_unchanged(stock, result)).toBeTrue()
        expect(desktop_edit(stock, result)).toBeTrue()
    }
})

for (const photo of [false, true]) test('erasing a previously moved ' + (photo ? 'photo' : 'pen') + ' requires both tombstones', () => {
    const base = move(page(), photo, 3), left = append(base, 2)
    const doc = RmDocument.parse(base)
    const moved = doc.blocks.find(b => (b.type === 'sceneLineItem' || b.type === 'sceneImageItem') && b.itemId.part1 === 2)
    if (moved?.type !== 'sceneLineItem' && moved?.type !== 'sceneImageItem') throw Error('missing moved item')
    expect(doc.tombstone(moved.itemId)).toBeTrue()
    const erased = doc.serialize()
    expect(desktop_received(base, erased)).toBeTrue()
    expect(desktop_edit(base, erased)).toBe(!photo)
    const joined = desktop_merge(base, left, erased)!
    expect(joined).toBeDefined()
    expect(desktop_photos_unchanged(erased, joined)).toBeTrue()
    expect(desktop_edit(erased, joined)).toBeTrue()
    expect(desktop_received(left, joined)).toBeTrue()
    expect(pens(joined)).toEqual(pens(append(erased, 2)))
    expect(desktop_merge(base, left, joined)).toEqual(joined)
    const tombstones = doc.blocks.filter(b => (b.type === 'sceneLineItem' || b.type === 'sceneImageItem') && b.deletedLength)
    expect(tombstones).toHaveLength(2)
    // A valid move erase must not cover the omission of an unrelated pen.
    const survivor = doc.blocks.filter(b => b.type === 'sceneLineItem').find(b => b.line)!
    for (const omitted of [...tombstones, survivor]) {
        const partial = RmDocument.parse(erased)
        partial.blocks.splice(doc.blocks.indexOf(omitted), 1)
        expect(desktop_received(base, partial.serialize())).toBeFalse()
        expect(desktop_merge(base, left, partial.serialize())).toBeUndefined()
    }
})

test('a changed photo register requires a new stamp and must come from stock', () => {
    const base = page(), draft = append(base, 2)
    const doc = RmDocument.parse(base)
    const entry = doc.blocks.find(b => b.type === 'sceneImageInfo')!.images[0]!
    const stamp = entry.filename.timestamp, replacement = id(9) + '.png'
    entry.filename = lww(stamp, replacement)
    expect(desktop_received(base, doc.serialize())).toBeFalse()
    expect(desktop_merge(base, draft, doc.serialize())).toBeUndefined()
    entry.filename = lww(crdtId(stamp.part1, stamp.part2 + 100), replacement)
    const stock = doc.serialize()
    expect(desktop_received(base, stock)).toBeTrue()
    expect(desktop_edit(base, stock)).toBeFalse()
    expect(desktop_merge(base, stock, draft)).toBeUndefined()
    const joined = desktop_merge(base, draft, stock)!
    expect(joined).toBeDefined()
    expect(desktop_photos_unchanged(stock, joined)).toBeTrue()
    expect(pens(joined)).toEqual(pens(draft))
})

test('competing pen moves beside a photo stay separate for review', () => {
    for (const base of [page(), move(page(), false, 3)]) {
        const left = move(base, false, 2), right = move(base, false, 1)
        expect(desktop_edit(base, left)).toBeTrue()
        expect(desktop_edit(base, right)).toBeTrue()
        expect(desktop_merge(base, left, right)).toBeUndefined()
        expect(desktop_merge(base, right, left)).toBeUndefined()
    }
})

test('an offline erase of the old pen preserves the exact move until its new placement is erased', () => {
    for (const base of [page(), move(page(), false, 3)]) {
        const moved = move(base, false, 2), doc = RmDocument.parse(base)
        const pen = doc.blocks.filter(b => b.type === 'sceneLineItem').find(b => b.line)!
        expect(doc.tombstone(pen.itemId)).toBeTrue()
        const erased = doc.serialize()
        expect(desktop_edit(base, moved)).toBeTrue()
        expect(desktop_edit(base, erased)).toBeTrue()
        for (const [draft, stock] of [[erased, moved], [moved, erased]] as const) {
            const joined = desktop_merge(base, draft, stock)!
            expect(joined).toEqual(moved)
            expect(pens(joined)).toEqual(pens(moved))
            expect(desktop_photos_unchanged(stock, joined)).toBeTrue()
            expect(desktop_edit(stock, joined)).toBeTrue()
        }

        const later = RmDocument.parse(moved)
        const successor = later.blocks.filter(b => b.type === 'sceneLineItem')
            .find(b => b.line && later.authorTable().get(b.itemId.part1) === id(2))!
        expect(later.tombstone(successor.itemId)).toBeTrue()
        const removed = later.serialize()
        expect(pens(removed)).toEqual(pens(erased))
        expect(desktop_merge(moved, removed, moved)).toEqual(removed)
        expect(desktop_merge(moved, moved, removed)).toEqual(removed)
    }
})
