/**
 * textFromNode: TipTap doc -> the plain text the projection renders.
 * Paragraphs join by '\n' (no trailing newline on the last block), and empty
 * paragraphs (TipTap omits `content`) survive as blank lines.
 */

import { expect, test } from 'bun:test'
import {
    RmDocument, createRootText, insertText, deleteText, setParagraphStyle, END_MARKER,
    encodeStyleExtra, parseStyleExtra, linearizeRootText, crdtIdKey,
} from '@weft/rm-format'
import type { LocalOp } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { needsTextPaint } from './ink-over-text'
import { StudioController } from './controller'
import { displayParagraphs } from './text-anchor-layout'
import { buildSvgLines } from './device-text-svg'
import { paragraphsToRichText, richTextToLines, type RichLine } from './device-text-richtext'
import { textFromNode } from './richtext-plain'

const p = (text?: string) => ({
    type: 'paragraph',
    ...(text ? { content: [{ type: 'text', text }] } : {}),
})
const doc = (...content: object[]) => ({ type: 'doc', content })

const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
function convert(page: RmDocument, change: Partial<RichLine>) {
    const text = page.rootTextBlock!.text
    const lines = richTextToLines(paragraphsToRichText(displayParagraphs(text)))
    Object.assign(lines[0]!, change)
    const controller = Object.create(StudioController.prototype)
    const ops: LocalOp[] = []
    controller.stageDeviceFormatting(text, lines, (op: LocalOp) => ops.push(op))
    applyOps(page, { shapes: [] }, ops, { authorUuid })
    return ops
}

test('an empty column uses its stored first style before and after the first keystroke', () => {
    const rows = (doc: RmDocument) => buildSvgLines(paragraphsToRichText(displayParagraphs(doc.rootTextBlock!.text)), 936)
    for (const [style, baseline, x, marker] of [
        [2, 63.1875, 4, undefined], [3, 37.296875, 4, undefined],
        [4, 33.59375, 52, '•'], [6, 33.59375, 52, undefined], [10, 33.59375, 52, '1.'],
    ] as const) {
        const doc = RmDocument.empty(authorUuid)
        createRootText(doc)
        setParagraphStyle(doc, END_MARKER, style, { authorUuid })
        const bytes = doc.serialize()
        expect(doc.rootTextBlock!.textItems).toHaveLength(0)
        const empty = rows(doc)[0]!
        expect([empty.y, empty.source.penEnd, empty.marker?.text, !!empty.checkbox]).toEqual([baseline, x, marker, style === 6])
        expect(convert(doc, {})).toEqual([])
        expect(doc.serialize()).toEqual(bytes)
        insertText(doc, null, 'A', { authorUuid })
        const filled = rows(RmDocument.parse(doc.serialize()))[0]!
        expect([filled.y, filled.runs[0]!.xs[0], filled.marker?.text]).toEqual([baseline, x, marker])
    }
})

test('a checkbox without a label still needs a text layer below the ink', () => {
    for (const [style, size, paints] of [
        [1, undefined, false], [2, undefined, false], [4, undefined, true],
        [6, undefined, true], [7, undefined, true], [8, undefined, true], [9, undefined, true],
        [7, 1, false],
    ] as const) {
        const page = RmDocument.empty(authorUuid)
        createRootText(page)
        setParagraphStyle(page, END_MARKER, style, { authorUuid, extra: encodeStyleExtra({ size }) })
        const document = RmDocument.parse(page.serialize())
        const richText = paragraphsToRichText(displayParagraphs(document.rootTextBlock!.text))
        const shape = { id: 'shape:device-text', type: 'device-text', opacity: 1, props: { richText }, meta: {} }
        const controller = Object.assign(Object.create(StudioController.prototype), {
            session: { document }, inkShapes: new Map(), nativeColors: () => new Map(), isLayerHidden: () => false,
            editor: { getCurrentPageShapesSorted: () => [shape], getRenderingShapes: () => [{ id: shape.id, index: 5 }] },
        })
        expect(needsTextPaint(richText)).toBe(paints)
        expect(controller.paperProInkScene(true)?.textZIndex).toBe(paints ? 5 : undefined)
    }
})

test('a style change can be committed before the first character', () => {
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    expect(convert(doc, { kind: 'ordered' })).toHaveLength(1)
    expect(displayParagraphs(RmDocument.parse(doc.serialize()).rootTextBlock!.text)[0]!.style).toBe(10)
    expect(doc.rootTextBlock!.textItems).toHaveLength(0)
})

test('a depth masks a checkbox until an explicit list or heading conversion clears it', () => {
    for (const indent of [0, 2]) {
        const page = RmDocument.empty(authorUuid)
        createRootText(page, { width: 936 })
        insertText(page, null, 'A', { authorUuid })
        setParagraphStyle(page, END_MARKER, 7, { authorUuid, indent })
        expect(convert(page, {})).toEqual([])
        const para = () => linearizeRootText(RmDocument.parse(page.serialize()).tree().rootText!)[0]!
        expect(para()).toMatchObject({ style: 7, indentLevel: indent })
        convert(page, { kind: 'ordered' })
        expect(para().style).toBe(10)
        expect(para().indentLevel).toBeUndefined()
        convert(page, { kind: 'bullet2', listDepth: 3 })
        expect(para()).toMatchObject({ style: 1, indentLevel: 3 })
        convert(page, { kind: 'heading2' })
        expect(para().sizeCode).toBe(3)
        expect(para().indentLevel).toBeUndefined()
        convert(page, { kind: 'paragraph' })
        expect(para().style).toBe(1)
        expect(para().sizeCode).toBeUndefined()
    }
})

test('a dead opener follows the live bullet depth and loses it on unlisting', () => {
    const page = RmDocument.empty(authorUuid)
    createRootText(page, { width: 936 })
    const id = insertText(page, null, 'AB', { authorUuid })
    setParagraphStyle(page, END_MARKER, 10, { authorUuid, indent: 2 })
    setParagraphStyle(page, id, 1, { authorUuid, extra: encodeStyleExtra({ size: 3 }), indent: 0 })
    deleteText(page, [id])
    const shadow = () => RmDocument.parse(page.serialize()).tree().rootText!.styles.get(crdtIdKey(id))!
    convert(page, {})
    expect(shadow().value).toBe(10)
    expect(parseStyleExtra(shadow().extra)).toEqual(new Map([[3, 2]]))
    expect(convert(page, {})).toEqual([])
    convert(page, { kind: 'paragraph' })
    expect(shadow().value).toBe(1)
    expect(parseStyleExtra(shadow().extra).size).toBe(0)
})

test('only a mounted guest editor exposes its unresolved device text for local copying', () => {
    const notebook = { sharedEditor: true, preview: false, current: () => true }
    const controller = Object.assign(Object.create(StudioController.prototype), { opts: { notebook } })
    expect(controller.guestTextDraft).toBeUndefined()
    controller.deviceTextConflict = { text: 'one\ntwo' }
    expect(controller.guestTextDraft).toBe('one\ntwo')
    notebook.preview = true
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.preview = false
    notebook.sharedEditor = false
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.sharedEditor = true
    notebook.current = () => false
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.current = () => true
    controller.disposed = true
    expect(controller.guestTextDraft).toBeUndefined()
})

test('single paragraph has no trailing newline', () => {
    expect(textFromNode(doc(p('tldraw')))).toBe('tldraw')
})

test('paragraphs join with newline separators', () => {
    expect(textFromNode(doc(p('one'), p('two')))).toBe('one\ntwo')
})

test('empty paragraphs survive as blank lines', () => {
    expect(textFromNode(doc(p('a'), p(), p('b')))).toBe('a\n\nb')
    expect(textFromNode(doc(p('a'), p()))).toBe('a\n')
})

test('headings count as blocks', () => {
    expect(
        textFromNode(doc({ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'title' }] }, p('body'))),
    ).toBe('title\nbody')
})

test('list items flatten to their paragraph lines', () => {
    const list = {
        type: 'bulletList',
        content: [
            { type: 'listItem', content: [p('first')] },
            { type: 'listItem', content: [p('second')] },
        ],
    }
    expect(textFromNode(doc(list))).toBe('first\nsecond')
})

test('marked text and hard breaks stay inline', () => {
    const para = {
        type: 'paragraph',
        content: [
            { type: 'text', text: 'bo', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'ld' },
        ],
    }
    expect(textFromNode(doc(para))).toBe('bold')
})

test('projection preserves marked text, hard breaks and astral characters across leaves', () => {
    const leaves = [
        { type: 'text', text: 'A\uD83D', marks: [{ type: 'bold' }] },
        { type: 'text', text: '\uDD8BD', marks: [{ type: 'italic' }] },
        { type: 'hardBreak' },
        { type: 'text', text: 'é' },
    ]
    expect(textFromNode(doc({ type: 'paragraph', content: leaves }))).toBe('A🖋D\né')
})

test('the first stored selector controls layout without changing the dormant selector', () => {
    const size = encodeStyleExtra({ size: 1 })!
    const indent = encodeStyleExtra({ indent: 1 })!
    for (const indentFirst of [true, false]) {
        const doc = RmDocument.empty(authorUuid)
        createRootText(doc)
        const extra = new Uint8Array(indentFirst ? [...indent, ...size] : [...size, ...indent])
        setParagraphStyle(doc, END_MARKER, 1, { authorUuid, extra })
        for (const filled of [false, true]) {
            if (filled) insertText(doc, null, 'Local first', { authorUuid })
            const bytes = doc.serialize()
            const reopened = RmDocument.parse(bytes)
            const ps = displayParagraphs(reopened.rootTextBlock!.text)
            const line = buildSvgLines(paragraphsToRichText(ps), 444)[0]!
            expect([line.y, line.marker?.text]).toEqual(indentFirst ? [33.59375, '◦'] : [63.1875, undefined])
            if (filled) expect(line.runs[0]!.xs[0]).toBe(indentFirst ? 100 : 4)
            expect(convert(reopened, {})).toEqual([])
            expect(reopened.serialize()).toEqual(bytes)
        }
    }
})

test('a deleted opener keeps both selectors until the paragraph changes', () => {
    const size = encodeStyleExtra({ size: 1 })!
    const depth = encodeStyleExtra({ indent: 1 })!
    for (const indentFirst of [true, false]) {
        const page = RmDocument.empty(authorUuid)
        createRootText(page)
        const id = insertText(page, null, 'AB', { authorUuid })
        const extra = new Uint8Array(indentFirst ? [...depth, ...size] : [...size, ...depth])
        setParagraphStyle(page, END_MARKER, 1, { authorUuid, extra })
        setParagraphStyle(page, id, 1, { authorUuid, extra })
        deleteText(page, [id])
        const bytes = page.serialize()
        expect(convert(page, {})).toEqual([])
        expect(page.serialize()).toEqual(bytes)
        const reversed = new Uint8Array([...extra.slice(7), ...extra.slice(0, 7)])
        setParagraphStyle(page, id, 1, { authorUuid, extra: reversed })
        const shadow = () => page.rootTextBlock!.text.styles.get(crdtIdKey(id))!
        expect(convert(page, {})).toHaveLength(1)
        expect(parseStyleExtra(shadow().extra)).toEqual(new Map([[indentFirst ? 3 : 2, 1]]))
        expect(convert(page, {})).toEqual([])
        expect(convert(page, { kind: 'paragraph' })).toHaveLength(1)
        expect(parseStyleExtra(shadow().extra).size).toBe(0)
    }
})
