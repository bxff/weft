/**
 * Root-text mutations: web-authored typed text must roundtrip through the
 * real serializer, tombstone (never remove) on delete, keep implicit ids
 * stable across run splits, and merge with tablet-authored edits.
 */
import { describe, expect, test } from 'bun:test'
import { flowSeeds } from '../../../scripts/flow-seeds'
import { typedPageFlow } from './typed-page-flow'
import {
    RmDocument,
    createRootText,
    insertText,
    deleteText,
    setParagraphStyle,
    linearizeRootText,
    rootTextCharPositions,
    crdtId,
    crdtIdKey,
    lww,
    ParagraphStyle,
    encodeStyleExtra,
} from '../src/index'

const WEB = 'c8050a7c-9999-4999-a999-000000000001'
const TABLET = 'aaaa0000-0000-4000-a000-000000000001'

function textOf(doc: RmDocument): string {
    const rt = doc.tree().rootText
    if (!rt) return ''
    return linearizeRootText(rt)
        .map((p) => p.spans.map((s) => s.text).join(''))
        .join('\n')
}

function roundtrip(doc: RmDocument): RmDocument {
    return RmDocument.parse(doc.serialize())
}

test('create + insert + roundtrip: a page grows a text column from nothing', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    insertText(doc, null, 'Hello device\nSecond line', { authorUuid: WEB })
    const back = roundtrip(doc)
    expect(textOf(back)).toBe('Hello device\nSecond line')
    const rt = back.tree().rootText!
    expect(rt.posX).toBe(-468)
    expect(rt.width).toBe(936)
})

test('insert after a specific char lands mid-text and survives roundtrip', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, 'AB', { authorUuid: WEB })
    // after 'A' (first id) insert 'X' -> AXB
    insertText(doc, first, 'X', { authorUuid: WEB })
    expect(textOf(roundtrip(doc))).toBe('AXB')
})

test('deleting the start of a mid-run insertion leaves the suffix between its neighbors', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const a = insertText(doc, null, 'AB', { authorUuid: WEB })
    const x = insertText(doc, a, 'XY', { authorUuid: TABLET })
    const copy = roundtrip(doc)
    expect(textOf(copy)).toBe('AXYB')
    deleteText(copy, [x])
    expect(textOf(copy)).toBe('AYB')
    const reopened = roundtrip(copy)
    expect(textOf(reopened)).toBe('AYB')
    expect(rootTextCharPositions(reopened.tree().rootText!).map(p => p.id)).toEqual([
        a, x, crdtId(x.part1, x.part2 + 1), crdtId(a.part1, a.part2 + 1),
    ])
})

function independentRuns() {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, 'AB', { authorUuid: WEB })
    const second = insertText(doc, null, 'CD', { authorUuid: TABLET })
    const block = doc.rootTextBlock!
    block.textItems[1]!.leftId = crdtId(0, 0)
    block.textItems[1]!.rightId = crdtId(0, 0)
    return { doc, first, second }
}

test('chronological independent runs compare the mapped native UUID bytes', () => {
    const { doc, first } = independentRuns()
    const copy = roundtrip(doc)
    // The tablet UUID starts with 00 on the wire, the web UUID with 7c.
    expect(!!copy.rootTextBlock?.storedTextOrder).toBe(false)
    expect(textOf(copy)).toBe('CDAB')
    deleteText(copy, [first])
    expect(textOf(roundtrip(copy))).toBe('CDB')
})

// These v6 rows reproduce three sets of Paper Pro 3.29 export controls.
test('chronological text omits a run with a future origin but preserves its bytes and clocks', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const zero = crdtId(0, 0), a = crdtId(1, 100), b = crdtId(1, 101)
    doc.rootTextBlock!.textItems.push(
        { itemId: a, leftId: zero, rightId: b, deletedLength: 0, value: 'A' },
        { itemId: b, leftId: a, rightId: crdtId(1, 300), deletedLength: 0, value: 'BC' },
        { itemId: crdtId(1, 103), leftId: crdtId(1, 102), rightId: zero, deletedLength: 0, value: 'D' },
    )
    const bytes = doc.serialize()
    const copy = RmDocument.parse(bytes)
    expect(textOf(copy)).toBe('D')
    expect(copy.serialize()).toEqual(bytes)
    expect(rootTextCharPositions(copy.tree().rootText!).map(p => p.id)).toEqual([crdtId(1, 103)])
    const id = insertText(copy, null, 'X', { authorUuid: TABLET })
    expect(id.part2).toBeGreaterThan(300)
    expect(textOf(copy)).toBe('XD')
    expect(textOf(roundtrip(copy))).toBe('XD')
    deleteText(copy, [id])
    expect(textOf(roundtrip(copy))).toBe('D')
    expect(copy.rootTextBlock!.textItems.slice(0, 3)).toEqual(doc.rootTextBlock!.textItems)

    // An inversion identifies a stored snapshot, where physical order wins.
    doc.rootTextBlock!.textItems.unshift({
        itemId: crdtId(1, 400), leftId: zero, rightId: zero, deletedLength: 0, value: 'S',
    })
    expect(textOf(roundtrip(doc))).toBe('SABCD')
})

test('a same-clock predecessor from another author cannot supply a chronological character', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const zero = crdtId(0, 0), a = crdtId(1, 100), b = crdtId(1, 101)
    const writer = doc.resolveAuthor(TABLET)
    const foreign = doc.resolveAuthor('ffffffff-ffff-4fff-8fff-ffffffffffff')
    doc.rootTextBlock!.textItems.push(
        { itemId: a, leftId: zero, rightId: zero, value: 'A', deletedLength: 0 },
        { itemId: crdtId(foreign, 100), leftId: a, rightId: zero, value: 'E', deletedLength: 0 },
        { itemId: b, leftId: a, rightId: zero, value: 'B', deletedLength: 0 },
        { itemId: crdtId(1, 102), leftId: b, rightId: zero, value: 'C', deletedLength: 0 },
        { itemId: crdtId(writer, 302), leftId: a, rightId: crdtId(1, 234), value: 'X', deletedLength: 0 },
    )
    const bytes = doc.serialize()
    const copy = RmDocument.parse(bytes)
    expect(textOf(copy)).toBe('ABCX')
    expect(() => deleteText(copy, [a])).toThrow(/would move or restyle/)
    expect(copy.serialize()).toEqual(bytes)
})

test('a deleted row pointing forward cannot move the opening style past the suffix', () => {
    const zero = crdtId(0, 0), a = crdtId(1, 100), b = crdtId(1, 101)
    for (const code of [1, 3]) for (const reverse of [false, true]) {
        const doc = RmDocument.empty(reverse ? TABLET : WEB)
        createRootText(doc)
        const writer = doc.resolveAuthor(reverse ? WEB : TABLET)
        doc.rootTextBlock!.textItems.push(
            { itemId: a, leftId: zero, rightId: b, deletedLength: 1, value: null },
            { itemId: b, leftId: a, rightId: zero, deletedLength: 0, value: 'BC' },
            { itemId: crdtId(writer, 300), leftId: a, rightId: crdtId(1, 109), deletedLength: 0, value: code },
            { itemId: crdtId(writer, 301), leftId: b, rightId: zero, deletedLength: 0, value: code + 1 },
        )
        const copy = roundtrip(doc)
        expect(linearizeRootText(copy.tree().rootText!)[0]!.spans).toEqual([
            { text: 'BC', bold: !reverse && code === 1, italic: !reverse && code === 3 },
        ])
        expect(copy.serialize()).toEqual(doc.serialize())
    }
})

test('snapshot detection uses all clock bits and reads missing authors as the system UUID', () => {
    const { doc } = independentRuns()
    const [a, b] = doc.rootTextBlock!.textItems
    const high = 2 ** 40
    for (const [first, second, stored] of [
        [crdtId(1, high), crdtId(0xffff, high), true],
        [crdtId(0xffff, high), crdtId(1, high), false],
        [crdtId(0xffff, high), crdtId(0xfffe, high), false],
        [crdtId(1, high), crdtId(2, high - 1), true],
    ] as const) {
        a!.itemId = first
        b!.itemId = second
        const bytes = doc.serialize()
        const copy = RmDocument.parse(bytes)
        expect(!!copy.rootTextBlock?.storedTextOrder).toBe(stored)
        expect(copy.serialize()).toEqual(bytes)
    }
})

test('editing a materialized snapshot preserves its physical text order', () => {
    const { doc, first, second: original } = independentRuns()
    // With equal clocks, the later run's smaller UUID identifies an inversion.
    const second = crdtId(original.part1, first.part2)
    doc.rootTextBlock!.textItems[1]!.itemId = second
    const bytes = doc.serialize()
    const copied = RmDocument.parse(bytes)
    expect(copied.rootTextBlock?.storedTextOrder).toBe(true)
    expect(copied.serialize()).toEqual(bytes)
    expect(textOf(copied)).toBe('ABCD')
    insertText(copied, crdtId(first.part1, first.part2 + 1), 'X', { authorUuid: WEB })
    expect(textOf(roundtrip(copied))).toBe('ABXCD')
    deleteText(copied, [second])
    expect(textOf(roundtrip(copied))).toBe('ABXD')

    const deletedFirstRoot = RmDocument.parse(bytes)
    deleteText(deletedFirstRoot, [first])
    expect(textOf(roundtrip(deletedFirstRoot))).toBe('BCD')
})

test('astral text uses two native clocks and one editor position per scalar', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, 'A🌱B', { authorUuid: WEB })
    const id = (offset: number) => crdtId(first.part1, first.part2 + offset)
    const text = roundtrip(doc).tree().rootText!
    const positions = rootTextCharPositions(text)
    expect(positions.map(p => [p.id, p.offset])).toEqual([[id(0), 0], [id(1), 1], [id(3), 3]])
    expect(rootTextCharPositions(text, { includeSurrogateTails: true }).map(p => p.id))
        .toEqual([id(0), id(1), id(2), id(3)])
    const after = insertText(doc, id(1), '!', { authorUuid: WEB })
    expect(after).toEqual(id(4))
    expect(doc.rootTextBlock!.textItems.at(-1)).toMatchObject({ leftId: id(2), rightId: id(3) })
    expect(textOf(roundtrip(doc))).toBe('A🌱!B')
    for (const clock of [1, 2]) {
        const copy = roundtrip(doc)
        deleteText(copy, [id(clock)])
        expect(textOf(roundtrip(copy))).toBe('A!B')
        expect(copy.rootTextBlock!.textItems.find(item => item.deletedLength))
            .toMatchObject({ itemId: id(1), deletedLength: 2, value: null })
    }
})

test('overlapping IDs from a scalar-counting writer remain readable without destructive edits', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, '🌱', { authorUuid: WEB })
    insertText(doc, first, 'a', { authorUuid: WEB })
    const last = doc.rootTextBlock!.textItems[1]!
    last.leftId = first
    last.itemId = crdtId(first.part1, first.part2 + 1)
    const bytes = doc.serialize()
    const copy = RmDocument.parse(bytes)
    expect(textOf(copy)).toBe('🌱a')
    expect(() => insertText(copy, first, '!', { authorUuid: TABLET })).toThrow(/overlapping native text/i)
    expect(() => deleteText(copy, [first])).toThrow(/overlapping native text/i)
    expect(() => setParagraphStyle(copy, crdtId(0, 0), ParagraphStyle.PLAIN, { authorUuid: TABLET }))
        .toThrow(/overlapping native text/i)
    expect(copy.serialize()).toEqual(bytes)
})

test('delete tombstones (ids preserved for anchors), splits runs correctly', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, 'ABCDE', { authorUuid: WEB })
    // delete C and D (implicit ids first+2, first+3)
    deleteText(doc, [crdtId(first.part1, first.part2 + 2), crdtId(first.part1, first.part2 + 3)])
    const back = roundtrip(doc)
    expect(textOf(back)).toBe('ABE')
    // the tombstoned ids still exist in the sequence (anchor targets)
    const pos = rootTextCharPositions(back.tree().rootText!)
    const key = crdtIdKey(crdtId(first.part1, first.part2 + 2))
    const tomb = pos.find((p) => crdtIdKey(p.id) === key)
    expect(tomb?.deleted).toBe(true)
})

test('paragraph style set by the web wins as LWW and roundtrips', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, 'Title\nBody', { authorUuid: WEB })
    // the '\n' anchor is the char after 'Title' (implicit id first+5)
    const nl = crdtId(first.part1, first.part2 + 5)
    setParagraphStyle(doc, nl, ParagraphStyle.HEADING, { authorUuid: WEB })
    const paras = linearizeRootText(roundtrip(doc).tree().rootText!)
    expect(paras[1]!.style).toBe(ParagraphStyle.HEADING)
})

test('web and tablet edits merge: concurrent inserts both survive', () => {
    // tablet writes first
    const doc = RmDocument.empty(TABLET)
    createRootText(doc)
    insertText(doc, null, 'tablet text', { authorUuid: TABLET })
    // web edits the SAME doc under its own author id
    const bytes = doc.serialize()
    const web = RmDocument.parse(bytes)
    const ids = rootTextCharPositions(web.tree().rootText!)
    const last = ids[ids.length - 1]!.id
    insertText(web, last, ' plus web', { authorUuid: WEB })
    const back = roundtrip(web)
    expect(textOf(back)).toBe('tablet text plus web')
    // two distinct author slots exist
    expect(new Set(back.authorTable().values()).size).toBeGreaterThanOrEqual(2)
})

test('deleting across a format code keeps the code as its own tombstone', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const a = insertText(doc, null, 'ab', { authorUuid: WEB })
    // bold-on code after 'ab', then more text
    const boldId = crdtId(a.part1, a.part2 + 2)
    const block = doc.blocks.find((b) => b.type === 'rootText')! as never as {
        textItems: { itemId: unknown; leftId: unknown; rightId: unknown; deletedLength: number; value: unknown }[]
    }
    block.textItems.push({
        itemId: boldId,
        leftId: crdtId(a.part1, a.part2 + 1),
        rightId: crdtId(0, 0),
        deletedLength: 0,
        value: 1,
    })
    insertText(doc, boldId, 'cd', { authorUuid: WEB })
    expect(textOf(roundtrip(doc))).toBe('abcd')
    // delete 'b' and 'c' (spanning the code): text shrinks, code survives
    deleteText(doc, [
        crdtId(a.part1, a.part2 + 1),
        crdtId(a.part1, a.part2 + 3),
    ])
    const back = roundtrip(doc)
    expect(textOf(back)).toBe('ad')
})

describe('inline format codes (bold/italic)', () => {
    // pull in the new API without touching the header import block
    const {
        insertFormatCode,
        planFormatEdits,
    } = require('../src/index') as typeof import('../src/index')

    function spansOf(doc: RmDocument) {
        const rt = doc.tree().rootText!
        return linearizeRootText(rt).map((p) =>
            p.spans.map((s) => ({ text: s.text, bold: s.bold, italic: s.italic })),
        )
    }

    test('a terminal format pair can outlive the left clock of its closer', () => {
        // Synthetic reduction of native range controls. The closer names
        // another author's earlier, absent clock. It has no right neighbour.
        const zero = crdtId(0, 0)
        const plain = { bold: false, italic: false }
        for (const code of [1, 3]) for (const left of [15, 16, 299, 300, 301, 302]) for (const reversed of [true, false]) {
            // With the opposite author priority a disconnected closer sorts
            // before its opener. Never promote it to a terminal marker.
            const initial = RmDocument.empty(reversed ? WEB : TABLET)
            createRootText(initial)
            const writer = initial.resolveAuthor(reversed ? TABLET : WEB)
            initial.rootTextBlock!.textItems.push(
                { itemId: crdtId(1, 14), leftId: zero, rightId: zero, value: 'AB', deletedLength: 0 },
                { itemId: crdtId(writer, 300), leftId: crdtId(1, 14), rightId: crdtId(1, 15), value: code, deletedLength: 0 },
                { itemId: crdtId(writer, 301), leftId: crdtId(1, left), rightId: zero, value: code + 1, deletedLength: 0 },
            )
            const active = left === 15 || (!reversed && left < 301)
            const marked = { bold: code === 1, italic: code === 3 }
            const doc = roundtrip(initial)
            const expected = active ? [{ text: 'A', ...plain }, { text: 'B', ...marked }] : [{ text: 'AB', ...plain }]
            expect(spansOf(doc)).toEqual([expected])
            expect(planFormatEdits(doc.rootTextBlock!.text, [plain, active ? marked : plain]))
                .toEqual({ deleteIds: [], inserts: [] })
            expect(doc.serialize()).toEqual(initial.serialize())
            const id = insertText(doc, crdtId(1, 14), 'X', { authorUuid: WEB })
            const edited = roundtrip(doc)
            // Moving the disconnected closer behind the text materialises
            // a snapshot. Paper Pro 3.29.1.0 uses the stored pair there,
            // even if the original link referred to a later clock.
            const snapshot = !reversed && left >= 301
            expect(!!edited.rootTextBlock!.storedTextOrder).toBe(snapshot)
            deleteText(edited, [id])
            const after = snapshot ? [{ text: 'A', ...plain }, { text: 'B', ...marked }] : expected
            expect(spansOf(roundtrip(edited))).toEqual([after])
        }
    })

    test('later characters cannot supply either origin of a chronological marker', () => {
        const zero = crdtId(0, 0), a = crdtId(1, 100), b = crdtId(1, 101), c = crdtId(1, 102)
        for (const code of [1, 3]) for (const side of [0, 1, 2, 3]) for (const deleted of [false, true]) {
            const doc = RmDocument.empty(WEB)
            createRootText(doc)
            const writer = doc.resolveAuthor(TABLET)
            const d = crdtId(1, 410)
            const edge = (i: number, id: typeof a) => i === side ? d : id
            doc.rootTextBlock!.textItems.push(
                { itemId: a, leftId: zero, rightId: zero, value: 'ABC', deletedLength: 0 },
                { itemId: crdtId(writer, 300), leftId: edge(0, a), rightId: edge(1, b), value: code, deletedLength: 0 },
                { itemId: crdtId(writer, 301), leftId: edge(2, b), rightId: edge(3, c), value: code + 1, deletedLength: 0 },
                { itemId: d, leftId: c, rightId: zero, value: deleted ? null : 'D', deletedLength: +deleted },
            )
            const copy = roundtrip(doc)
            expect(spansOf(copy)).toEqual([[{ text: deleted ? 'ABC' : 'ABCD', bold: false, italic: false }]])
            expect(copy.serialize()).toEqual(doc.serialize())
        }
    })

    test('Paper Pro joins consecutive letters before resolving an interior insertion', () => {
        // The same X was exported on a Paper Pro running 3.29.1.0.
        const zero = crdtId(0, 0), a = crdtId(1, 100)
        for (const kind of ['joined', 'gap', 'author', 'bounded', 'deleted']) {
            const doc = RmDocument.empty(WEB)
            createRootText(doc)
            const writer = doc.resolveAuthor(TABLET)
            const other = doc.resolveAuthor('ffffffff-ffff-4fff-8fff-ffffffffffff')
            const b = crdtId(kind === 'author' ? other : 1, kind === 'gap' ? 102 : 101)
            const deleted = kind === 'deleted'
            doc.rootTextBlock!.textItems.push(
                { itemId: a, leftId: zero, rightId: zero, value: deleted ? null : 'A', deletedLength: +deleted },
                { itemId: b, leftId: a, rightId: zero, value: 'B', deletedLength: 0 },
                { itemId: crdtId(writer, 300), leftId: a, rightId: kind === 'bounded' ? b : zero, value: 'X', deletedLength: 0 },
            )
            const copy = roundtrip(doc)
            const expected = kind === 'joined' ? 'ABX' : deleted ? 'XB' : 'AXB'
            expect(textOf(copy)).toBe(expected)
            expect(copy.serialize()).toEqual(doc.serialize())
            const x = insertText(copy, b, 'Z', { authorUuid: WEB })
            deleteText(copy, [x])
            expect(textOf(roundtrip(copy))).toBe(expected)
        }
    })

    test('deleting a prefix cannot move a concurrent insertion to the front of the word', () => {
        const zero = crdtId(0, 0), a = crdtId(1, 100), b = crdtId(1, 101)
        for (const split of [true, false]) for (const letter of ['X', 'B']) {
            const doc = RmDocument.empty(WEB)
            createRootText(doc)
            const writer = doc.resolveAuthor(TABLET)
            const rows = doc.rootTextBlock!.textItems
            rows.push({ itemId: a, leftId: zero, rightId: zero, value: split ? 'A' : 'ABB', deletedLength: 0 })
            if (split) rows.push({ itemId: b, leftId: a, rightId: zero, value: 'BB', deletedLength: 0 })
            const inserted = crdtId(writer, 300)
            rows.push({ itemId: inserted, leftId: a, rightId: zero, value: letter, deletedLength: 0 })
            const copy = roundtrip(doc)
            const bytes = copy.serialize()
            expect(textOf(copy)).toBe('ABB' + letter)
            expect(() => deleteText(copy, [a])).toThrow(/would move or restyle/)
            expect(copy.serialize()).toEqual(bytes)
            expect(textOf(copy)).toBe('ABB' + letter)
            deleteText(copy, [inserted])
            expect(textOf(roundtrip(copy))).toBe('ABB')
        }
    })

    test('splitting a run never extends an empty formatting range over the suffix', () => {
        const zero = crdtId(0, 0), a = crdtId(1, 100), b = crdtId(1, 101)
        for (const code of [1, 3]) for (const low of [true, false]) for (const split of [false, true]) {
            const doc = RmDocument.empty(low ? WEB : TABLET)
            createRootText(doc)
            const writer = doc.resolveAuthor(low ? TABLET : WEB)
            doc.rootTextBlock!.textItems.push(
                { itemId: a, leftId: zero, rightId: zero, value: split ? 'A' : 'ABC', deletedLength: 0 },
                ...(split ? [{ itemId: b, leftId: a, rightId: zero, value: 'BC', deletedLength: 0 }] : []),
                { itemId: crdtId(writer, 300), leftId: a, rightId: crdtId(1, 109), value: code, deletedLength: 0 },
                { itemId: crdtId(writer, 301), leftId: b, rightId: zero, value: code + 1, deletedLength: 0 },
            )
            const copy = roundtrip(doc)
            const plain = { bold: false, italic: false }
            expect(spansOf(copy)).toEqual([[{ text: 'ABC', ...plain }]])
            deleteText(copy, [a])
            const reopened = roundtrip(copy)
            expect(spansOf(reopened)).toEqual([[{ text: 'BC', ...plain }]])
            const rows = reopened.rootTextBlock!.textItems
            expect(rows.slice(-2).map(r => r.deletedLength)).toEqual(low ? [1, 1] : [0, 0])
            expect(rows.slice(-2).map(r => [r.itemId, r.leftId, r.rightId]))
                .toEqual(doc.rootTextBlock!.textItems.slice(-2).map(r => [r.itemId, r.leftId, r.rightId]))
            expect(planFormatEdits(reopened.rootTextBlock!.text, [plain, plain])).toEqual({ deleteIds: [], inserts: [] })
        }
    })

    test('Paper Pro keeps the style between paired markers in a stored text snapshot', () => {
        // The same A, open, B, close, C order was exported on Paper Pro
        // with missing neighbours. Display order supplies the links.
        const zero = crdtId(0, 0)
        const a = crdtId(1, 100), b = crdtId(1, 101), c = crdtId(1, 102)
        for (const code of [1, 3]) for (const gap of [109, 500]) for (const side of [0, 1, 2, 3]) {
            const doc = RmDocument.empty(TABLET)
            createRootText(doc)
            const writer = doc.resolveAuthor(WEB)
            const edge = (i: number, boundary: typeof a) => i === side ? crdtId(1, gap) : boundary
            const row = (itemId: typeof a, leftId: typeof a, rightId: typeof a, value: string | number) =>
                ({ itemId, leftId, rightId, value, deletedLength: 0 })
            doc.rootTextBlock!.textItems.push(
                row(a, zero, b, 'A'),
                row(crdtId(writer, 300), edge(0, a), edge(1, b), code),
                row(b, a, c, 'B'),
                row(crdtId(writer, 301), edge(2, b), edge(3, c), code + 1),
                row(c, b, zero, 'C'),
            )
            const copy = roundtrip(doc)
            const plain = { bold: false, italic: false }
            const target = [plain, { bold: code === 1, italic: code === 3 }, plain]
            const expected = Array.from('ABC', (text, i) => ({ text, ...target[i] }))
            expect(copy.rootTextBlock!.storedTextOrder).toBe(true)
            expect(spansOf(copy)).toEqual([expected])
            expect(planFormatEdits(copy.rootTextBlock!.text, target)).toEqual({ deleteIds: [], inserts: [] })
            expect(copy.serialize()).toEqual(doc.serialize())
        }
    })

    function applyPlan(doc: RmDocument, target: { bold: boolean; italic: boolean }[]) {
        const plan = planFormatEdits(doc.tree().rootText!, target)!
        expect(plan).not.toBeNull()
        if (plan.deleteIds.length) deleteText(doc, plan.deleteIds)
        for (const ins of plan.inserts) {
            let after = ins.afterId
            for (const code of ins.codes) {
                after = insertFormatCode(doc, after, code, { authorUuid: WEB })
            }
        }
    }

    const T = (s: string, marks: string) =>
        [...s].map((_, i) => ({ bold: marks[i] === 'b' || marks[i] === 'x', italic: marks[i] === 'i' || marks[i] === 'x' }))

    test('paired formatting codes surround both clocks of an astral character', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'a🌱b', { authorUuid: WEB })
        applyPlan(doc, T('a🌱b', '.b.'))
        expect(spansOf(roundtrip(doc))).toEqual([[
            { text: 'a', bold: false, italic: false },
            { text: '🌱', bold: true, italic: false },
            { text: 'b', bold: false, italic: false },
        ]])
    })

    test('bolding a word writes 1/2 toggles that linearize as a bold span', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'hello world', { authorUuid: WEB })
        //                     hello_WORLD
        applyPlan(doc, T('hello world', '......bbbbb'))
        const back = roundtrip(doc)
        expect(spansOf(back)).toEqual([
            [
                { text: 'hello ', bold: false, italic: false },
                { text: 'world', bold: true, italic: false },
            ],
        ])
        // idempotent: matching marks produce an empty plan
        const again = planFormatEdits(back.tree().rootText!, T('hello world', '......bbbbb'))!
        expect(again.deleteIds).toHaveLength(0)
        expect(again.inserts).toHaveLength(0)
    })

    test('un-bolding tombstones the codes (rewrite is canonical)', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'abc', { authorUuid: WEB })
        applyPlan(doc, T('abc', 'bbb'))
        expect(spansOf(doc)[0]![0]).toEqual({ text: 'abc', bold: true, italic: false })
        applyPlan(doc, T('abc', '...'))
        const back = roundtrip(doc)
        expect(spansOf(back)).toEqual([[{ text: 'abc', bold: false, italic: false }]])
    })

    test('separate bold and italic spans across paragraph boundaries', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'ab\ncd', { authorUuid: WEB })
        // 'b' bold, whole second paragraph italic
        applyPlan(doc, [
            { bold: false, italic: false },
            { bold: true, italic: false },
            { bold: false, italic: true },
            { bold: false, italic: true },
        ])
        const back = roundtrip(doc)
        expect(spansOf(back)).toEqual([
            [
                { text: 'a', bold: false, italic: false },
                { text: 'b', bold: true, italic: false },
            ],
            [{ text: 'cd', bold: false, italic: true }],
        ])
    })

    test('default writer preserves a requested bold and italic overlap', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'mixed both mixed', { authorUuid: WEB })
        applyPlan(doc, T('mixed both mixed', '......xxxx......'))
        const back = roundtrip(doc)
        expect(spansOf(back)).toEqual([
            [
                { text: 'mixed ', bold: false, italic: false },
                { text: 'both', bold: true, italic: true },
                { text: ' mixed', bold: false, italic: false },
            ],
        ])
        // Reapplying the same target keeps the existing ranges.
        const again = planFormatEdits(back.tree().rootText!, T('mixed both mixed', '......xxxx......'))!
        expect(again.deleteIds).toHaveLength(0)
        expect(again.inserts).toHaveLength(0)
    })

    test('serialized native overlap retains its marks, paragraph styles, and ink anchor', () => {
        const doc = RmDocument.empty(TABLET)
        createRootText(doc)
        const start = insertText(doc, null, 'Title\nABCD\nNext', { authorUuid: TABLET })
        const id = (offset: number) => crdtId(start.part1, start.part2 + offset)
        const author = { authorUuid: TABLET }
        setParagraphStyle(doc, crdtId(0, 0), ParagraphStyle.HEADING, author)
        const extra = encodeStyleExtra({ indent: 1 })
        if (!extra) throw new Error('missing native indent property')
        setParagraphStyle(doc, id(5), ParagraphStyle.BULLET, { ...author, extra })
        setParagraphStyle(doc, id(10), 10, author) // native numbered list

        // Construct the native wire codes directly, not through planFormatEdits:
        // each range has consecutive marker clocks.
        insertFormatCode(doc, id(5), 1, author)
        insertFormatCode(doc, id(7), 2, author)
        insertFormatCode(doc, id(6), 3, author)
        insertFormatCode(doc, id(8), 4, author)

        const layer = doc.blocks.find((b) => b.type === 'treeNode' && crdtIdKey(b.nodeId) === crdtIdKey(doc.defaultLayerId()!))
        if (!layer || layer.type !== 'treeNode') throw new Error('missing ink layer')
        const stamp = crdtId(start.part1, doc.maxClock() + 1)
        layer.anchorId = lww(stamp, id(7))
        layer.anchorType = lww(stamp, 2)
        layer.anchorThreshold = lww(stamp, 0)
        layer.anchorOriginX = lww(stamp, -464)

        const bytes = doc.serialize()
        const back = RmDocument.parse(bytes)
        expect(back.serialize()).toEqual(bytes)
        const text = back.tree().rootText!
        const paragraphs = linearizeRootText(text)
        expect(paragraphs.map(p => [crdtIdKey(p.startId), p.style, p.indentLevel])).toEqual([
            ['0:0', ParagraphStyle.HEADING, undefined],
            [crdtIdKey(id(5)), ParagraphStyle.BULLET, 1],
            [crdtIdKey(id(10)), 10, undefined],
        ])
        expect(paragraphs[1]!.spans).toEqual([
            { text: 'A', bold: true, italic: false },
            { text: 'B', bold: true, italic: true },
            { text: 'C', bold: false, italic: true },
            { text: 'D', bold: false, italic: false },
        ])
        expect(paragraphs[2]!.spans).toEqual([{ text: 'Next', bold: false, italic: false }])
        expect(back.anchoredGroups().map(group => crdtIdKey(group.anchorId))).toEqual([crdtIdKey(id(7))])
        expect(rootTextCharPositions(text).find(c => crdtIdKey(c.id) === crdtIdKey(id(7)))).toMatchObject({
            paragraphIndex: 1, offset: 1,
        })
    })

    test('length mismatch returns null (text diff not settled)', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'abc', { authorUuid: WEB })
        expect(planFormatEdits(doc.tree().rootText!, T('ab', '..'))).toBeNull()
        expect(planFormatEdits(doc.tree().rootText!, T('abcd', '....'))).toBeNull()
    })

    test('marks survive deletes that split runs around the codes', () => {
        const doc = RmDocument.empty(WEB)
        createRootText(doc)
        insertText(doc, null, 'one two three', { authorUuid: WEB })
        applyPlan(doc, T('one two three', '....bbb......'))
        // delete "two" (the bold word): codes around it stay consistent
        const positions = rootTextCharPositions(doc.tree().rootText!).filter((c) => !c.deleted)
        deleteText(doc, positions.slice(4, 7).map((c) => c.id))
        const back = roundtrip(doc)
        const flat = spansOf(back)[0]!
        expect(flat.map((s) => s.text).join('')).toBe('one  three')
        // re-plan to all-plain: the stale toggles get cleaned up
        applyPlan(back, T('one  three', '..........'))
        expect(spansOf(back)[0]!.every((s) => !s.bold && !s.italic)).toBe(true)
    })
})

test('browser paragraph size changes preserve native indent and opaque properties', () => {
    const original = RmDocument.empty(TABLET)
    createRootText(original)
    insertText(original, null, 'Styled paragraph', { authorUuid: TABLET })
    const indent = encodeStyleExtra({ indent: 2 })!
    const size = encodeStyleExtra({ size: 3 })!
    const nativeProperty = Uint8Array.of(0x21, 11, 0x34, 4, 0, 0, 0)
    const opaqueTail = Uint8Array.of(0x71, 0x0f)
    const key = crdtIdKey(crdtId(0, 0))
    original.rootTextBlock!.text.styles.set(key, {
        timestamp: crdtId(1, 100), value: ParagraphStyle.HEADING,
        extra: Uint8Array.of(...indent, ...size, ...nativeProperty, ...opaqueTail),
    })
    const newSize = encodeStyleExtra({ size: 2 })!
    setParagraphStyle(original, crdtId(0, 0), ParagraphStyle.HEADING, { authorUuid: WEB, extra: newSize })
    const changed = roundtrip(original)
    expect(changed.rootTextBlock!.text.styles.get(key)?.extra).toEqual(
        Uint8Array.of(...indent, ...newSize, ...nativeProperty, ...opaqueTail),
    )
    setParagraphStyle(changed, crdtId(0, 0), ParagraphStyle.BOLD, { authorUuid: WEB })
    expect(roundtrip(changed).rootTextBlock!.text.styles.get(key)?.extra).toEqual(
        Uint8Array.of(...indent, ...nativeProperty, ...opaqueTail),
    )
})

for (const seed of flowSeeds(6)) test(`typed page keeps every character identity across reopens, seed ${seed}`, () => {
    typedPageFlow(seed)
})
