/**
 * Root-text mutations: web-authored typed text must roundtrip through the
 * real serializer, tombstone (never remove) on delete, keep implicit ids
 * stable across run splits, and merge with tablet-authored edits.
 */
import { describe, expect, test } from 'bun:test'
import {
    RmDocument,
    createRootText,
    insertText,
    deleteText,
    setParagraphStyle,
    linearizeRootText,
    mergeRootTextInto,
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

test('concurrent insertion and erasure retain the native clocks of astral text', () => {
    const doc = RmDocument.empty(WEB)
    createRootText(doc)
    const first = insertText(doc, null, '🌱b', { authorUuid: WEB })
    const incoming = roundtrip(doc)
    insertText(incoming, first, '𠀀', { authorUuid: TABLET })
    deleteText(doc, [first])
    const reversed = roundtrip(incoming)
    mergeRootTextInto(reversed, roundtrip(doc))
    mergeRootTextInto(doc, incoming)
    expect(textOf(roundtrip(doc))).toBe('𠀀b')
    expect(textOf(roundtrip(reversed))).toBe('𠀀b')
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
        setParagraphStyle(doc, id(5), ParagraphStyle.BULLET, { ...author, extra: encodeStyleExtra({ indent: 1 }) })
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

test('equal paragraph style clocks prefer the smaller wire author UUID in either merge order', () => {
    // These UUIDs are deliberately ordered differently as strings and on wire.
    const canonicalFirst = '00000001-0000-4000-a000-000000000001'
    const wireFirst = '00000100-0000-4000-a000-000000000001'
    const doc = RmDocument.empty(TABLET)
    createRootText(doc)
    insertText(doc, null, 'Styled paragraph', { authorUuid: TABLET })

    const style = (authorUuid: string, value: ParagraphStyle, clock: number) => {
        const copy = roundtrip(doc)
        const author = copy.resolveAuthor(authorUuid)
        copy.rootTextBlock!.text.styles.set('0:0', { timestamp: crdtId(author, clock), value })
        return copy
    }
    const winner = style(wireFirst, ParagraphStyle.HEADING, 100)
    const loser = style(canonicalFirst, ParagraphStyle.PLAIN, 100)
    for (const [source, incoming] of [[winner, loser], [loser, winner]] as const) {
        const head = roundtrip(source)
        mergeRootTextInto(head, incoming)
        const merged = roundtrip(head)
        const result = merged.rootTextBlock!.text.styles.get('0:0')!
        expect(result.value).toBe(ParagraphStyle.HEADING)
        expect(result.timestamp.part2).toBe(100)
        expect(merged.authorTable().get(result.timestamp.part1)).toBe(wireFirst)
    }

    const later = style(canonicalFirst, ParagraphStyle.PLAIN, 101)
    mergeRootTextInto(winner, later)
    expect(roundtrip(winner).rootTextBlock!.text.styles.get('0:0')!.value).toBe(ParagraphStyle.PLAIN)
})

test('an unresolved non-system author does not win an equal paragraph style clock', () => {
    const doc = RmDocument.empty(TABLET)
    createRootText(doc)
    insertText(doc, null, 'Styled paragraph', { authorUuid: TABLET })
    const unresolved = roundtrip(doc)
    unresolved.rootTextBlock!.text.styles.set('0:0', {
        timestamp: crdtId(40, 100), value: ParagraphStyle.HEADING,
    })
    expect(unresolved.authorTable().has(40)).toBe(false)
    const resolved = roundtrip(doc)
    resolved.rootTextBlock!.text.styles.set('0:0', {
        timestamp: crdtId(resolved.resolveAuthor(TABLET), 100), value: ParagraphStyle.BOLD,
    })

    for (const [source, incoming] of [[unresolved, resolved], [resolved, unresolved]] as const) {
        const head = roundtrip(source)
        mergeRootTextInto(head, incoming)
        const actual = roundtrip(head).rootTextBlock!.text.styles.get('0:0')!
        expect(actual.value).toBe(ParagraphStyle.BOLD)
    }
})


test('an incoming paragraph style replaces the identical author and clock register', () => {
    const local = RmDocument.empty(TABLET)
    createRootText(local)
    insertText(local, null, 'Styled paragraph', { authorUuid: TABLET })
    const stamp = crdtId(local.resolveAuthor(TABLET), 100)
    local.rootTextBlock!.text.styles.set('0:0', { timestamp: stamp, value: ParagraphStyle.HEADING })
    const incoming = roundtrip(local)
    incoming.rootTextBlock!.text.styles.set('0:0', { timestamp: stamp, value: ParagraphStyle.BOLD })
    mergeRootTextInto(local, incoming)
    expect(roundtrip(local).rootTextBlock!.text.styles.get('0:0')).toEqual({
        timestamp: stamp,
        value: ParagraphStyle.BOLD,
    })
})

test('an incoming text author cannot acquire an unresolved origin slot', () => {
    const baseAuthor = 'a0000000-0000-4000-a000-000000000001'
    const newAuthor = 'a0000000-0000-4000-a000-000000000002'
    const base = RmDocument.empty(baseAuthor)
    createRootText(base)
    const incoming = RmDocument.empty(newAuthor)
    createRootText(incoming)
    insertText(incoming, null, 'Text', { authorUuid: newAuthor })
    incoming.rootTextBlock!.textItems[0]!.leftId = crdtId(2, 27)
    mergeRootTextInto(base, incoming)
    expect(base.authorTable().has(2)).toBe(false)
    expect(base.authorTable().get(3)).toBe(newAuthor)
    expect(base.rootTextBlock!.textItems[0]!.leftId).toEqual(crdtId(2, 27))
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
