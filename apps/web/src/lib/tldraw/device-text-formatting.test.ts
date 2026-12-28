import { expect, test } from 'bun:test'
import { Editor } from '@tiptap/core'
import { getSchema, type TLRichText } from 'tldraw'
import {
    RmDocument, createRootText, crdtIdKey, deleteText, encodeStyleExtra, insertText, linearizeRootText,
    parseStyleExtra, rootTextCharPositions, setParagraphStyle,
} from '@weft/rm-format'
import { pageText, type LocalOp } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { headingRisk, StudioController } from './controller'
import { restructureDeviceRows, toggleSelectedTasks } from './device-text-commands'
import { richTextConfig } from './device-text-extensions'
import { paragraphsToRichText, richTextToLines } from './device-text-richtext'
import { buildSvgLines } from './device-text-svg'

const options = { authorUuid: 'bb225544-7dbb-4138-b6ad-c83dda455500' }
const schema = getSchema(richTextConfig.extensions)
const root = (doc: RmDocument) => doc.rootTextBlock!.text
const rows = (doc: RmDocument) => linearizeRootText(root(doc))
const ids = (doc: RmDocument) => rootTextCharPositions(root(doc), { includeSurrogateTails: true })
    .filter(c => !c.deleted).map(c => crdtIdKey(c.id))
const reload = (doc: RmDocument) => RmDocument.parse(doc.serialize(), { strictFraming: true })
function source(body: string, styles: number[], size?: number, indent?: number) {
    const doc = RmDocument.empty(options.authorUuid)
    createRootText(doc)
    if (body) insertText(doc, null, body, options)
    rows(doc).forEach(({ startId }, i) => setParagraphStyle(doc, startId, styles[i]!, {
        ...options, ...(size && { extra: encodeStyleExtra({ size }) }), indent: indent ?? null,
    }))
    return reload(doc)
}

function plan(doc: RmDocument, input: TLRichText) {
    const node = schema.nodeFromJSON(input)
    node.check()
    const lines = richTextToLines(node.toJSON())
    const ops: LocalOp[] = []
    function stage(op: LocalOp) {
        ops.push(op)
        applyOps(doc, { shapes: [] }, [op], options)
    }
    const c = StudioController.prototype
    const change = c['planDeviceTextContent'](pageText(doc), lines, true, () =>
        rootTextCharPositions(root(doc)).filter(c => !c.deleted).map(c => crdtIdKey(c.id)))
    if (change) stage({ type: 'edit-root-text', ...change })
    c['stageDeviceFormatting'](root(doc), lines, stage)
    return ops
}

const styles = Array.from({ length: 12 }, (_, i) => i)
test('only size 1 or 2 with a list property needs repair, including explicit zero', () => {
    for (const style of styles) for (const size of [undefined, 1, 2, 3]) for (const indent of [undefined, 0, 0x111]) {
        const doc = source('A', [style], size, indent)
        const original = paragraphsToRichText(rows(doc))
        const draft = paragraphsToRichText(rows(doc), { keepHeadings: true })
        const expected = (size === 1 || size === 2) && indent !== undefined
        expect(headingRisk(root(doc), rows(doc))).toBe(expected ? 1 : 0)
        if (expected) {
            expect(draft).not.toEqual(original) // even for style 2 + size 1 and style 3 + size 2
            expect(richTextToLines(draft)).toEqual([{ ...richTextToLines(original)[0]!, deviceStyle: null }])
        } else expect(draft).toEqual(original)
    }
})

test('a deleted opener with a conflicting style cannot be restored by ordinary paragraph Undo', () => {
    const doc = source('XA', [7], 1, 0)
    const opener = rootTextCharPositions(root(doc))[0]!.id
    setParagraphStyle(doc, opener, 6, { ...options, indent: 2 })
    deleteText(doc, [opener])
    expect(headingRisk(root(doc), rows(doc))).toBe('blocked')
})

test('every known base style and one unknown retain exact bytes with each size and explicit depth', () => {
    for (const style of [...styles, 19]) for (const size of [undefined, 1, 2, 3]) for (const depth of [undefined, 0, 1, 2, 4]) {
        const doc = source('A', [style], size, depth)
        const bytes = doc.serialize()
        const rich = paragraphsToRichText(rows(doc))
        const line = buildSvgLines(rich, 936)[0]!
        if (size) {
            expect(line.emInk).toBe(size === 1 ? 64 : size === 2 ? 36 : 46)
            expect(line.marker ?? line.checkbox ?? line.strike).toBeUndefined()
        } else if (depth !== undefined) {
            expect(line.runs[0]!.xs[0]).toBe(52 + depth * 48)
            expect(line.marker?.x).toBe(24 + depth * 48)
            expect(line.checkbox ?? line.strike).toBeUndefined()
        }
        expect(plan(doc, rich)).toEqual([])
        expect(reload(doc).serialize()).toEqual(bytes)
    }
})

test('all 132 base-to-target style changes preserve character IDs and settle after one save', () => {
    for (const style of styles) for (const target of styles.slice(1)) {
        const doc = source('A', [style])
        const before = ids(doc)
        const rich = paragraphsToRichText(rows(source('A', [target])))
        plan(doc, rich)
        const result = reload(doc)
        expect(rows(result)[0]!.style).toBe(style === 0 && target === 1 ? 0 : target)
        expect(ids(result)).toEqual(before)
        expect(plan(result, rich)).toEqual([])
    }
})

test('mixed list families retain their parent and preserve alternating child order', () => {
    const family = (style: number) => style <= 5 ? 'bulletList' : style >= 10 ? 'orderedList' : 'taskList'
    for (const parent of [4, 6, 7, 10]) for (const child of [5, 8, 9, 11]) {
        const doc = source('Parent\nNested\nSibling', [parent, child, parent])
        const rich = paragraphsToRichText(rows(doc))
        const list = schema.nodeFromJSON(rich)
        expect(list.childCount).toBe(1)
        expect(list.child(0).type.name).toBe(family(parent))
        expect(list.child(0).childCount).toBe(2)
        expect(list.child(0).child(0).child(1).type.name).toBe(family(child))
        expect(plan(doc, rich)).toEqual([])
    }
    const doc = source('P\nA\nB\nC\nD', [4, 5, 11, 5, 8])
    expect(plan(doc, paragraphsToRichText(rows(doc)))).toEqual([])
})

test('a non-numbered paragraph resets both counters, including when a depth overrides a number', () => {
    const codes = [10, 10, 11, 11, 10, 6, 11, 10, 1, 10, 4, 10, 11, 5, 11, 1]
    const paras = rows(source(codes.map(() => 'A').join('\n'), codes))
    const markers = () => buildSvgLines(paragraphsToRichText(paras), 936).map(line =>
        line.marker?.text ?? (line.checkbox ? '☐' : ''))
    expect(markers()).toEqual(['1.', '2.', 'a.', 'b.', '3.', '☐', 'a.', '1.', '', '1.', '•', '1.', 'a.', '◦', 'a.', ''])
    Object.assign(paras[1]!, { indentLevel: 0 })
    expect(markers().slice(0, 5)).toEqual(['1.', '•', 'a.', 'b.', '1.'])
})

const p = (s = '', attrs = {}) => ({ type: 'paragraph', attrs, content: s ? [{ type: 'text', text: s }] : [] })
const task = (checked: boolean, ...content: object[]) => ({ type: 'taskItem', attrs: { checked }, content })
const tasks = (...content: object[]) => ({ type: 'taskList', content })
const rich = (...content: object[]): TLRichText => ({ type: 'doc', content })

test('multiple text blocks, blank rows, unchecked descendants and trailing empty tasks have separate openers', () => {
    const native = source('A\n\nB\nC\n', [1, 1, 1, 1, 1])
    const before = ids(native)
    const input = rich(tasks(task(true, p('A'), p(), p('B'), tasks(task(false, p('C')))), task(true, p())))
    plan(native, input)
    const result = reload(native)
    expect(rows(result).map(p => p.style)).toEqual([7, 7, 7, 8, 7])
    expect(ids(result)).toEqual(before)
    expect(plan(result, input)).toEqual([])
})

test('unwrapping a heading or a list clears the underlying depth, including zero', () => {
    for (const style of styles) for (const size of [undefined, 1, 2, 3]) for (const indent of [0, 1, 3]) {
        const doc = source('A', [style], size, indent)
        plan(doc, rich(p('A', { deviceStyle: style, deviceIndent: indent })))
        const saved = rows(reload(doc))[0]!
        expect([saved.style, saved.sizeCode, saved.indentLevel]).toEqual([1, undefined, undefined])
    }
})

test('the packed list property round trips every list family, level and check state', () => {
    for (const style of styles) for (const bits of [0, 0x10, 0x110, 0x20]) for (let depth = 0; depth <= 15; depth++) {
        const doc = source('A', [style], undefined, bits + depth)
        const bytes = doc.serialize()
        const content = paragraphsToRichText(rows(doc))
        const line = richTextToLines(content)[0]!
        const kind = bits === 0 ? 'bullet' : bits === 16 ? 'task' : bits === 32 ? 'ordered' : 'checked'
        expect(line.kind).toBe(depth ? `${kind}2` as const : kind)
        expect(line.listDepth).toBe(depth)
        const painted = buildSvgLines(content, 936)[0]!
        expect(painted.runs[0]!.xs[0]).toBe(52 + depth * 48)
        if (bits === 16 || bits === 272) {
            expect(painted.checkbox).toEqual({ checked: bits === 272, x: 10.666667 + 48 * depth })
            expect(Boolean(painted.strike)).toBe(bits === 272)
        } else if (bits === 32) expect(painted.marker?.text).toBe(['1.', 'a.', 'i.'][depth % 3])
        else expect(painted.marker?.text).toBe(depth === 1 ? '◦' : depth === 2 ? '-' : '•')
        expect(plan(doc, content)).toEqual([])
        expect(doc.serialize()).toEqual(bytes)
    }
})

test('write the marker and depth together for nested rows and keep high bits when checking a task', () => {
    const number = (text: string, nested?: object) => ({
        type: 'orderedList', content: [{ type: 'listItem', content: [p(text), ...(nested ? [nested] : [])] }],
    })
    const cases = [
        [number('A', number('B', number('C'))), [10, 11, 11], 0x22],
        [tasks(task(true, p('A'), tasks(task(false, p('B'), tasks(task(true, p('C'))))))), [7, 8, 9], 0x112],
    ] as const
    for (const [list, codes, property] of cases) {
        const doc = source('A\nB\nC', [1, 1, 1])
        const draft = rich(list)
        plan(doc, draft)
        const result = reload(doc)
        expect(rows(result).map(row => row.style)).toEqual([...codes])
        expect(rows(result).map(row => row.indentLevel)).toEqual([undefined, undefined, property])
        expect(plan(result, draft)).toEqual([])
    }
    const flagged = source('A', [8], undefined, 0x212)
    const change = paragraphsToRichText(rows(source('A', [9], undefined, 0x112)))
    plan(flagged, change)
    expect(rows(reload(flagged))[0]).toMatchObject({ style: 9, indentLevel: 0x312 })
})

test('a seventeenth level or a checkbox without an opener fails before formatting is staged', () => {
    for (const type of ['orderedList', 'taskList', 'bulletList']) {
        const list = { type, content: [{
            type: type === 'taskList' ? 'taskItem' : 'listItem',
            attrs: { deviceListDepthOffset: 16 }, content: [p('A')],
        }] }
        const doc = source('A', [1])
        const before = doc.serialize()
        expect(() => plan(doc, rich(list))).toThrow('at most sixteen')
        expect(doc.serialize()).toEqual(before)
    }
    expect(() => plan(source('', []), rich(tasks(task(false, p()))))).toThrow('first list item')
})

test('all inline mark pairs survive around an astral character and across a native newline', () => {
    for (let n = 0; n < 64; n++) {
        const masks = [n & 3, (n >> 2) & 3, (n >> 4) & 3]
        const doc = source('A🦉\nΩ', [7, 8])
        const before = ids(doc)
        const nodes = ['A', '🦉', 'Ω'].map((text, i) => ({
            type: 'text', text, marks: ['bold', 'italic'].flatMap((type, bit) => masks[i]! & (1 << bit) ? [{ type }] : []),
        }))
        const input = rich(tasks(task(true, { type: 'paragraph', content: nodes.slice(0, 2) },
            tasks(task(false, { type: 'paragraph', content: nodes.slice(2) })))))
        plan(doc, input)
        const saved = reload(doc)
        expect(rows(saved).flatMap(row => row.spans.flatMap(s => [...s.text].map(() => +s.bold + 2 * +s.italic)))).toEqual(masks)
        expect(ids(saved)).toEqual(before)
        expect(rows(saved).map(row => row.style)).toEqual([7, 8])
        expect(plan(saved, input)).toEqual([])
    }
})

test('deleted paragraph openers inherit size and indent from the live anchor without losing opaque data', () => {
    for (const first of [true, false]) for (const indent of [undefined, 0, 3]) for (const size of [undefined, 3]) {
        const doc = source(first ? 'XA' : 'A\n\nB', first ? [1] : [1, 1, 1])
        const deleted = rootTextCharPositions(root(doc))[first ? 0 : 1]!.id
        setParagraphStyle(doc, deleted, 6, { ...options, indent: 2 })
        const key = crdtIdKey(deleted)
        const shadow = root(doc).styles.get(key)!
        const tail = [0x74, 9, 8, 7, 6]
        shadow.extra = Uint8Array.from([...shadow.extra!, ...tail])
        deleteText(doc, [deleted])
        const anchor = rows(doc)[first ? 0 : 1]!.startId
        setParagraphStyle(doc, anchor, 7, { ...options, extra: size ? encodeStyleExtra({ size }) : undefined, indent: indent ?? null })
        const current = reload(doc)
        const content = paragraphsToRichText(rows(current))
        plan(current, content)
        const saved = reload(current)
        const repaired = root(saved).styles.get(key)!
        expect(repaired.value).toBe(7)
        expect(parseStyleExtra(repaired.extra).get(2)).toBe(size)
        expect(parseStyleExtra(repaired.extra).get(3)).toBe(indent)
        expect([...repaired.extra!.slice(-tail.length)]).toEqual(tail)
        expect(plan(saved, content)).toEqual([])
    }
})

test('all pending bold and italic combinations persist through row and check commands', () => {
    for (const command of ['taskList', 'bulletList', 'orderedList', 1, 2, 3, 'indent', 'toggle'] as const) {
        const task = command === 'toggle' || command === 'indent'
        for (let initial = 0; initial < 4; initial++) for (let target = 0; target < 4; target++) {
            const content = paragraphsToRichText([{
                startId: { part1: 0, part2: 0 }, style: task ? 6 : 1,
                spans: [{ text: 'A', bold: !!(initial & 1), italic: !!(initial & 2) }],
            }])
            const e = new Editor({
                element: null, content: schema.nodeFromJSON(content).toJSON(), extensions: richTextConfig.extensions,
                enableCoreExtensions: { textDirection: false },
            })
            try {
                e.commands.setTextSelection(task ? 4 : 2)
                if ((initial ^ target) & 1) e.commands.toggleMark('bold')
                if ((initial ^ target) & 2) e.commands.toggleMark('italic')
                if (command === 'toggle') expect(toggleSelectedTasks(e.view)).toBe(true)
                else expect(e.commands.command(({ tr }) => restructureDeviceRows(tr, command))).toBe(true)
                e.view.dispatch(e.state.tr.insertText('B'))
                const row = richTextToLines(e.getJSON())[0]!
                expect(row.text).toBe('AB')
                expect(row.segments.at(-1)).toMatchObject({ bold: !!(target & 1), italic: !!(target & 2) })
            } finally {
                e.destroy()
            }
        }
    }
})
