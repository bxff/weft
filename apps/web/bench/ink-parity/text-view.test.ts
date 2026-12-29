import { expect, spyOn, test } from 'bun:test'
import { StudioController } from '../../src/lib/tldraw/controller'
import { getSchema } from '@tiptap/core'
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { asciiEditClick, asciiEditVerticalMove, caretLine } from '../../src/lib/tldraw/device-text-ascii-edit'
import { richTextConfig } from '../../src/lib/tldraw/device-text-extensions'
import { notesTextOrigin } from '../../src/lib/tldraw/native-notes-text'
import { RM_SCALE } from '@weft/rm-ink/pure'
import {
    ANCHOR_TEXT_END, END_MARKER, Pen, PenColor, RmDocument, createRootText,
    crdtId, deleteText, insertText, lww, type Line,
} from '@weft/rm-format'
import { placeNativeLine, rasterizePaperProInk, type NativeStroke } from '@weft/rm-ink/paper-pro'
import { view } from './text-view'
import { strokesFor } from './strokes'
import { canTranslateInk } from '@weft/sync-engine'
import { addInkGroup } from '../../../../fixtures/text-group'

const author = { authorUuid: '88d9ec19-979a-4d44-8056-bfd889d42f93' }

test('both sides of a soft wrap share the same insertion position', () => {
    const schema = getSchema(richTextConfig.extensions)
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('WW')])])
    const lines = [0, 1].map(i => ({
        from: i + 1, to: i + 2, top: i * 46, bottom: (i + 1) * 46,
        baseline: i * 46 + 34, em: 32, xs: [4, 34],
    }))
    let state = EditorState.create({ doc })
    const editor = {
        get state() { return state },
        dom: { getBoundingClientRect: () => ({ width: 64, left: 0, top: 0 }) },
        dispatch: (tr: Transaction) => { state = state.apply(tr) },
    } as unknown as EditorView
    for (const [x, y, row] of [[58, 10, 0], [2, 56, 1]] as const) {
        expect(asciiEditClick(editor, { lines }, { clientX: x, clientY: y } as MouseEvent, 64)).toBe(true)
        expect(caretLine(lines, state.selection)).toBe(lines[row])
        expect(state.selection.head).toBe(2)
        expect(state.tr.insertText('i').doc.textContent).toBe('WiW')
    }
    state = state.apply(state.tr.setSelection(TextSelection.create(doc, 3)))
    expect(asciiEditVerticalMove(editor, { lines }, { key: 'ArrowUp' } as KeyboardEvent)).toBe(true)
    expect(state.selection.head).toBe(2)
    expect(caretLine(lines, state.selection)).toBe(lines[0])
    expect(asciiEditVerticalMove(editor, { lines }, { key: 'ArrowDown', shiftKey: true } as KeyboardEvent)).toBe(true)
    expect([state.selection.anchor, state.selection.head]).toEqual([2, 3])
    expect(caretLine(lines, state.selection)).toBe(lines[1])
})

// Two native 3.29.1.0 crossings. The group is physically stored before
// its left origin. Switching the raw UUIDs changes which ink is on top.
test('a nested pen and its parent use the saved display order without changing edit order', () => {
    const low = '01010101-0000-4000-a000-000000000001'
    const high = '03030303-0000-4000-a000-000000000001'
    const line = (vertical: boolean): Line => ({
        kind: 'line', tool: Pen.FINELINER_2, color: vertical ? PenColor.RED : PenColor.BLACK,
        thicknessScale: 1, startingLength: 0, timestamp: END_MARKER, moveId: null,
        points: [-20, 20].map(offset => ({
            x: vertical ? 0 : offset, y: vertical ? offset : 0, width: 112, speed: 30, pressure: 220, direction: 0,
        })),
    })
    for (const [pen, group, red] of [[high, low, 0], [low, high, 255]] as const) {
        const doc = RmDocument.empty(pen)
        const original = doc.appendLine(line(false), { authorUuid: pen })
        const node = addInkGroup(doc, group)
        doc.appendLine(line(true), { authorUuid: group, parentId: node.nodeId })
        doc.normalizeLayout()
        const bytes = doc.serialize()
        const reopened = RmDocument.parse(bytes)
        const edited = reopened.originsAt(original.parentId, 1)
        const pixels = rasterizePaperProInk(strokesFor(reopened), { width: 48, height: 48, x: 24, y: 24, scale: 1 })
        expect([...pixels.slice(4 * (24 * 48 + 24), 4 * (24 * 48 + 25))]).toEqual([red, 0, 0, 255])
        expect(reopened.originsAt(original.parentId, 1)).toEqual(edited)
        expect(edited.leftId).toEqual(original.itemId)
        expect(reopened.serialize()).toEqual(bytes)
    }
})

function anchored(tool: Pen, width: number, x: number, y: number, dx: number, dy: number) {
    const doc = RmDocument.empty(author.authorUuid)
    createRootText(doc)
    insertText(doc, null, 'alpha\n', author)
    const group = addInkGroup(doc, author.authorUuid)
    const ts = crdtId(1, 1000)
    group.anchorId = lww(ts, ANCHOR_TEXT_END)
    group.anchorType = lww(ts, 2)
    group.anchorOriginX = lww(ts, -464)
    group.anchorThreshold = lww(ts, 35.7)
    doc.appendLine({
        kind: 'line', tool, color: PenColor.BLACK, thicknessScale: 1, startingLength: 0,
        timestamp: END_MARKER, moveId: null,
        points: [0, 1].map(i => ({ x: x + dx * i, y: y + dy * i, speed: 60, direction: 0, width, pressure: 120 })),
    }, { ...author, parentId: group.nodeId })
    return RmDocument.parse(doc.serialize())
}

function expected(doc: RmDocument, dy: number) {
    const line = Array.from(doc.tree().walk(), ([, item]) => item).find((item): item is Line => item.kind === 'line')!
    return placeNativeLine(line, -464, dy)
}

function pixels(stroke: NativeStroke, y: number) {
    return rasterizePaperProInk([stroke], { width: 40, height: 40, x: 10, y, scale: 1 })
}

test('the glyph worker keeps both native coordinates until the editor moves an axis', () => {
    const doc = anchored(Pen.FINELINER_2, 8, 464, 0, 10, 0)
    const text = doc.rootTextBlock!.text
    text.posX = -125
    text.posY = 125 + 1 / 3
    const live = view(RmDocument.parse(doc.serialize()), author)
    live.refresh()
    const shape = live.column()
    expect(notesTextOrigin(shape)).toEqual({ x: text.posX, y: text.posY })
    expect(notesTextOrigin({ ...shape, x: 26 * RM_SCALE })).toEqual({ x: 26, y: text.posY })
})

test('an insert/delete cycle leaves anchored ink identical to a fresh import', () => {
    const doc = anchored(Pen.CALLIGRAPHY, 40, 464.59375, -276.59375, 5, 5)
    const live = view(doc, author)
    const before = live.refresh()
    const first = insertText(doc, null, '\n'.repeat(15), author)
    expect(live.refresh().line.points[0]!.y).toBe(-9 + 15 * 69.546875)
    deleteText(doc, Array.from({ length: 15 }, (_, i) => crdtId(first.part1, first.part2 + i)))
    const after = live.refresh()
    const reopened = view(RmDocument.parse(doc.serialize()), author).refresh()
    expect(pixels(after, 19)).toEqual(pixels(before, 19))
    expect(after.line).toEqual(reopened.line)
    expect(after.line).toEqual(expected(doc, 267.59375))
})

for (const via of ['paste-ink', 'duplicate'] as const) {
    for (const [tool, startingLength, width] of [[Pen.PAINTBRUSH_2, 23.25, 40], [Pen.FINELINER_2, 0, 0]] as const) {
        test(`${via} keeps ${Pen[tool]} pixels after reopening a copied stroke`, () => {
            const source = anchored(tool, 40, 464, 0, 10, 5)
            const line = source.blocks.find(b => b.type === 'sceneLineItem')!.line!
            line.startingLength = startingLength
            line.points[0]!.width = width
            const doc = RmDocument.parse(source.serialize())
            const live = view(doc, author)
            const original = live.refresh()
            live.replace(via, 0, 0).accept()
            const saved = strokesFor(RmDocument.parse(doc.serialize()))[0]!
            // Both renders see exactly the same tile phase. Neither brush
            // uses the group-local paper texture of an anchored pencil.
            const camera = { width: 61, height: 53, scale: 2, rasterScale: 2, x: 21, y: -517 }
            const expected = rasterizePaperProInk([original], camera)
            expect(expected.some(v => v !== 255)).toBe(true)
            for (const stroke of [live.paint(), saved]) {
                expect(stroke.line.points.map(p => [p.x, p.y])).toEqual(original.line.points.map(p => [p.x, p.y]))
                const pixels = rasterizePaperProInk([stroke], camera)
                expect(pixels.findIndex((v, i) => v !== expected[i])).toBe(-1)
                expect(stroke.line.startingLength).toBe(startingLength)
                expect(stroke.line.points).toEqual(original.line.points)
            }
        })
    }
}

function fractionalCopy(min: 0 | 1, opaque = false) {
    const initial = anchored(Pen.FINELINER_2, 15.875, 464, 0, 7.078125, 5.1328125)
    const row = initial.blocks.find(b => b.type === 'sceneLineItem')!
    row.version = { min, current: 1 }
    row.line!.startingLength = 23.25
    for (const p of row.line!.points) Object.assign(p, { speed: 70.375, direction: 10.125, pressure: 80.875, width: 15.875 })
    if (opaque) row.extraValueData = Uint8Array.of(0x84)
    return RmDocument.parse(initial.serialize())
}

test('clipboard and duplicate retain v1 samples after a second independent copy and reopen', () => {
    for (const min of [0, 1] as const) for (const first of ['paste-ink', 'duplicate'] as const) {
        let doc = fractionalCopy(min)
        const source = strokesFor(doc)[0]!.line
        const camera = { width: 121, height: 82, scale: 5, rasterScale: 5, x: 24, y: -1316 }
        const expected = rasterizePaperProInk([{ line: source }], camera)
        expect(expected.some(v => v !== 255)).toBe(true)
        for (const via of [first, first === 'paste-ink' ? 'duplicate' : 'paste-ink'] as const) {
            const live = view(doc, author)
            live.refresh()
            // A new journal revision can replace the document behind an unchanged selection.
            doc.blocks.splice(0, doc.blocks.length, ...RmDocument.parse(doc.serialize()).blocks)
            live.replace(via, 0, 0).accept()
            expect(live.paint().line.points).toEqual(source.points)
            doc = RmDocument.parse(doc.serialize())
            const saved = doc.blocks.find(b => b.type === 'sceneLineItem' && !b.deletedLength)
            expect(saved?.version).toEqual({ min, current: 1 })
            const line = strokesFor(doc)[0]!.line
            expect(line.points).toEqual(source.points)
            expect(line.startingLength).toBe(source.startingLength)
            expect(rasterizePaperProInk([{ line }], camera)).toEqual(expected)
        }
    }
})

test('opaque or stale clipboard samples cannot opt in to v1', () => {
    const original = StudioController.prototype.withInkPositions
    const copy = spyOn(StudioController.prototype, 'withInkPositions')
    try {
        for (const edit of ['opaque', 'min', 'missing', 'changed', 'before', 'after']) {
            copy.mockImplementation(function (this: StudioController, c) {
                const shape = c.shapes[0]!
                const other = { ...shape, meta: { ...shape.meta, rmPointData: String(shape.meta.rmPointData) + ' ' } }
                if (edit === 'before') return original.call(this, { ...c, shapes: [other] })
                const content = original.call(this, c)
                const meta = content.shapes[0]!.meta
                if (edit === 'after') meta.rmPointData = other.meta.rmPointData
                if (edit === 'opaque' || edit === 'after') return content
                const data = meta.weftPositions as { v1: { min: number; directionPressure: number[] } }
                expect(data.v1).toBeDefined()
                if (edit === 'min') data.v1.min = 2
                if (edit === 'missing') data.v1.directionPressure.pop()
                if (edit === 'changed') data.v1.directionPressure[1] = 200
                return content
            })
            const doc = fractionalCopy(0, edit === 'opaque')
            const live = view(doc, author)
            live.refresh()
            live.replace('paste-ink', 0, 0).accept()
            const page = RmDocument.parse(doc.serialize())
            expect(page.blocks.find(b => b.type === 'sceneLineItem' && !b.deletedLength)?.version.current).toBe(2)
        }
    } finally {
        copy.mockRestore()
    }
})

test('a saved fractional drag uses the exact wire samples through later reflow', () => {
    const doc = anchored(Pen.FINELINER_2, 8, 464 - 1 / 3, 0, 10, 0)
    const live = view(doc, author)
    live.refresh()
    const { accept } = live.move(1 / 3)
    accept()
    expect(live.paint().line).toEqual(expected(doc, 267.59375))
    insertText(doc, null, '\n', author)
    const after = live.refresh()
    const reopened = view(RmDocument.parse(doc.serialize()), author).refresh()
    expect(pixels(after, -327)).toEqual(pixels(reopened, -327))
    expect(after.line).toEqual(expected(doc, 337.140625))
})

test('accepting a drag keeps the exact paint already sent to the worker', () => {
    for (const withText of [true, false]) {
        const doc = anchored(Pen.PENCIL_2, 24, 464, 0, 10, 0)
        if (!withText) {
            for (const group of doc.blocks) if (group.type === 'treeNode') {
                group.anchorId = group.anchorType = group.anchorThreshold = group.anchorOriginX = null
            }
        }
        const live = view(doc, author)
        live.refresh()
        for (const delta of [1 / 3, 56 / RM_SCALE]) {
            const { accept } = live.move(delta)
            const preview = live.paint().line
            accept()
            const saved = live.paint().line
            const reopened = view(RmDocument.parse(doc.serialize()), author).refresh().line
            expect(preview.points).toEqual(reopened.points)
            expect(preview.grainOrigin).toEqual(reopened.grainOrigin)
            expect(saved).toBe(preview)
        }
    }
})

test('native translation requires a known complete sample format and colour tag', () => {
    const doc = anchored(Pen.PENCIL_2, 8, 464, 0, 10, 0)
    const row = doc.blocks.find(b => b.type === 'sceneLineItem')!
    expect(canTranslateInk(row)).toBe(true)
    expect(canTranslateInk({ ...row, version: { min: 0, current: 3 } })).toBe(false)
    expect(canTranslateInk({ ...row, headerExtension: Uint8Array.of(1) })).toBe(false)
    expect(canTranslateInk({ ...row, extraData: Uint8Array.of(1) })).toBe(false)
    for (const tail of [[0x84], [0x84, 1, 0], [0x94, 1, 1, 2, 3, 4], [0x84, 1, 1, 2, 3, 4, 5]]) {
        expect(canTranslateInk({ ...row, extraValueData: Uint8Array.from(tail) })).toBe(false)
    }
    expect(canTranslateInk({ ...row, extraValueData: Uint8Array.of(0x84, 1, 1, 2, 3, 4) })).toBe(true)
})

test('Undo retains fractional native samples when a drag accompanies the restore', () => {
    const initial = anchored(Pen.FINELINER_2, 15.875, 464, 0, 7.078125, 5.1328125)
    const row = initial.blocks.find(b => b.type === 'sceneLineItem')!
    row.version = { min: 0, current: 1 }
    for (const p of row.line!.points) Object.assign(p, { speed: 70.375, direction: 10.125, pressure: 80.875, width: 15.875 })
    const doc = RmDocument.parse(initial.serialize())
    const source = doc.blocks.find(b => b.type === 'sceneLineItem')!.line!
    const live = view(doc, author)
    live.refresh()
    const move = live.replace('restore-ink', 2, 0)
    move.accept()
    const saved = RmDocument.parse(doc.serialize()).blocks.find(b => b.type === 'sceneLineItem' && b.line)
    expect(saved?.type === 'sceneLineItem' && saved.line?.points).toEqual(source.points.map(p => ({ ...p, x: p.x + 2 })))
    live.move(2, 0).accept()
    const again = RmDocument.parse(doc.serialize()).blocks.find(b => b.type === 'sceneLineItem' && b.line)
    expect(again?.type === 'sceneLineItem' && again.line?.points).toEqual(source.points.map(p => ({ ...p, x: p.x + 4 })))
})

test('a drag while Undo is restoring a line survives the journal acknowledgement', () => {
    const doc = anchored(Pen.FINELINER_2, 8, 464, 0, 10, 0)
    const live = view(doc, author)
    live.refresh()
    const { accept } = live.replace('restore-ink', 0, 0)
    live.drag(2)
    accept()
    expect(live.paint().line.points[0]!.x).toBe(2)
})

test('a new drag during save preserves the unsaved delta and the native pencil grain origin', () => {
    const doc = anchored(Pen.PENCIL_2, 24, 464, 0, 10, 0)
    const live = view(doc, author)
    expect(live.refresh().line).toEqual(expected(doc, 267.59375))
    const { accept } = live.move(1 / 3)
    live.drag(2)
    accept()
    const saved = expected(doc, 267.59375)
    const moved = live.paint().line
    expect(moved.grainOrigin).toEqual({ dx: -464, dy: 267.59375 })
    expect(moved.points).toEqual(saved.points.map(p => ({ ...p, x: p.x + 2 })))
    expect(live.paint().line).toBe(moved)
})
