import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    type TextItem, type RootTextBlock, END_MARKER, RmDocument, crdtId, createRootText, deleteText, insertText,
    lww, rootTextCharPositions, writeBlocks,
} from '@weft/rm-format'
import { editPageText, pageText, parseTextPage, PageTextError } from '../src/page-text'

const authorUuid = 'ff000000-0000-4000-8000-000000000001'
const other = '00000001-0000-4000-8000-000000000001'
const id = (clock: number) => crdtId(1, clock)
function root(...textItems: TextItem[]): RootTextBlock {
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc, { posX: 11, posY: 12, width: 100 })
    return { ...doc.rootTextBlock!, textItems }
}
function row(clock: number, value: string | number, author = 1): TextItem {
    return {
        itemId: crdtId(author, clock), leftId: END_MARKER, rightId: END_MARKER,
        deletedLength: typeof value === 'number' ? value : 0, value: typeof value === 'number' ? null : value,
    }
}
function page(a: RootTextBlock, b: RootTextBlock) {
    const doc = RmDocument.empty(authorUuid)
    doc.resolveAuthor(other)
    doc.blocks.push(a)
    doc.createLayer('Interleaved', { authorUuid })
    doc.blocks.push(b)
    return doc.serialize()
}

// Cross-checked with the 3.29 ARM reader and a second open. Raw physical
// records remain available until an edit saves the assembled text column.
test('the page editor reads, edits and reopens both roots while retaining interleaved blocks', () => {
    const bytes = page(root(row(40, 'A🌱B')), root({
        ...row(50, 'X', 2), leftId: id(42), rightId: id(43),
    }))
    const base = parseTextPage(bytes)
    const current = parseTextPage(bytes)
    expect(pageText(base)).toBe('A🌱XB')
    expect(rootTextCharPositions(base.rootTextBlock!.text).map(c => c.id)).toEqual([
        id(40), id(41), crdtId(2, 50), id(43),
    ])
    expect(base.serialize()).toEqual(bytes)
    const physical = (doc: RmDocument) => writeBlocks(doc.blocks.filter(b => b.type !== 'rootText'))
    expect(editPageText(base, current, 'A🌱!B', authorUuid)).toBeTrue()
    const reopened = parseTextPage(current.serialize())
    expect(pageText(reopened)).toBe('A🌱!B')
    expect(physical(reopened)).toEqual(physical(base))
    expect(reopened.blocks.filter(b => b.type === 'rootText')).toHaveLength(1)
    expect(rootTextCharPositions(reopened.rootTextBlock!.text)).toContainEqual(
        expect.objectContaining({ id: crdtId(2, 50), deleted: true }),
    )
})

test('shared clocks use the first payload and keep deletions from either root', () => {
    const whole = root(row(40, 'ABCD'))
    const split = root(row(40, 'A'), { ...row(41, 2), leftId: id(40) }, { ...row(43, 'D'), leftId: id(42) })
    for (const [a, b] of [[whole, split], [split, whole]] as const) {
        const bytes = page(a, b)
        const doc = parseTextPage(bytes)
        expect(pageText(doc)).toBe('AD')
        expect(doc.rootTextBlock!.textItems.map(row => row.deletedLength)).toEqual([0, 2, 0])
        expect(doc.serialize()).toEqual(bytes)
    }
    expect(pageText(parseTextPage(page(root(row(40, 'AX')), whole)))).toBe('AXCD')
    expect(pageText(parseTextPage(page(whole, root(row(40, 'AX')))))).toBe('ABCD')
})

test('width and paragraph registers resolve separately by clock, wire UUID and physical order', () => {
    const stamped = (actor: number, width: number, clock: number) => {
        const b = root()
        const timestamp = crdtId(actor, clock)
        b.text.width = width
        b.widthData = { legacy: 100, register: { timestamp, value: width, extraData: new Uint8Array() }, extraData: new Uint8Array() }
        b.text.styles.set('0:0', lww(timestamp, actor))
        return b
    }
    const first = stamped(2, 800, 50)
    first.blockId = id(72)
    const second = stamped(1, 600, 50)
    second.blockId = id(90)
    const copy = parseTextPage(page(first, second))
    expect(copy.tree().rootText).toMatchObject({ width: 600, posX: -300, posY: 234 })
    expect(copy.rootTextBlock!.text.styles.get('0:0')?.value).toBe(1)
    expect(copy.rootTextBlock!.blockId).toEqual(id(72))
    expect(insertText(copy, null, 'saved', { authorUuid })).toEqual(id(91))
    expect(parseTextPage(copy.serialize()).tree().rootText).toMatchObject({ width: 600, posX: -300, posY: 234 })
    expect(parseTextPage(page(first, stamped(1, 800, 51))).tree().rootText)
        .toMatchObject({ width: 800, posX: 11, posY: 12 })
    expect(parseTextPage(page(first, stamped(2, 500, 50))).tree().rootText)
        .toMatchObject({ width: 500, posX: -250, posY: 234 })
})

test('unsupported roots stay byte-exact and fail before editing or displaying anchored ink', () => {
    for (const bytes of [
        page(root(row(40, 'ABCD')), root(row(42, 'CDEF'))),
        page(root(row(40, 'ABCD')), root({ ...row(40, 'ABCD'), leftId: id(39) })),
        page(root({ ...row(50, 'X', 2), leftId: id(41), rightId: id(42) }), root(row(40, 'ABCD'))),
        page(root(row(40, 'AB')), root(row(40, 'A🌱'))),
        page(root(row(40, 'A')), root({ ...row(45, 'B'), leftId: id(0) })),
        page(root(row(40, 'A')), { ...root(row(45, 'B')), extraData: Uint8Array.of(99) }),
    ]) {
        const raw = RmDocument.parse(bytes)
        expect(() => parseTextPage(bytes, true)).toThrow(PageTextError)
        expect(() => insertText(raw, null, 'X', { authorUuid })).toThrow()
        expect(raw.serialize()).toEqual(bytes)
    }
})

test('consolidation retains the highest reader version and rejects unknown paragraph fields before mutation', () => {
    const first = root(row(40, 'A'))
    const second = root(row(41, 'B'))
    second.version = { min: 2, current: 2 }
    const versioned = parseTextPage(page(first, second))
    const before = versioned.serialize()
    const newAuthor = '00000001-0000-4000-8000-000000000005'
    expect(() => insertText(versioned, id(5000), 'X', { authorUuid: newAuthor })).toThrow()
    expect(versioned.serialize()).toEqual(before)
    insertText(versioned, null, 'X', { authorUuid })
    expect(parseTextPage(versioned.serialize()).rootTextBlock!.version).toEqual(second.version)

    second.text.styles.set('0:0', lww(id(60), 2))
    for (const extra of [Uint8Array.of(0x21, 9, 0x34, 1, 2, 3, 4), Uint8Array.of(0x21, 2)]) {
        first.text.styles.set('0:0', { timestamp: id(59), value: 1, extra })
        const bytes = page(first, second)
        expect(() => parseTextPage(bytes)).toThrow(PageTextError)
        expect(RmDocument.parse(bytes).serialize()).toEqual(bytes)
    }
    first.text.styles.set('0:0', { timestamp: id(59), value: 1, extra: Uint8Array.of(0x21, 2, 0x34, 1, 0, 0, 0) })
    expect(pageText(parseTextPage(page(first, second)))).toBe('AB')
})

// The same captured input bytes drive the Rust checkpoint tests. Expected
// text and IDs come from the first and second 3.29 reader/writer passes.
test('captured repeated roots preserve text identities or remain untouched', () => {
    const path = join(import.meta.dir, '../../../device/revisions/tests/fixtures/repeated-roots.json')
    type Capture = { page: string } & ({ text: string; ids: string } | { text?: undefined; ids?: undefined })
    const captures: Record<string, Capture> = JSON.parse(readFileSync(path, 'utf8'))
    for (const [name, { page, text, ids }] of Object.entries(captures)) {
        const bytes = Buffer.from(page, 'base64')
        const doc = RmDocument.parse(bytes, { strictFraming: true })
        if (text === undefined) {
            expect(() => parseTextPage(bytes, true), name).toThrow(PageTextError)
            expect(() => doc.rootTextBlock, name).toThrow()
            if (name === 'different-left-0' || name === 'different-left-1') {
                const first = doc.blocks.find(b => b.type === 'rootText')!
                const view = parseTextPage(bytes, 'preview')
                expect(pageText(view), name).toBe('ABCD')
                expect(view.tree().rootText, name).toEqual(view.rootTextBlock!.text)
                expect(view.rootTextBlock!.textItems, name).toEqual(first.textItems)
                expect(() => deleteText(view, [first.textItems[0]!.itemId]), name).toThrow()
                expect(() => view.forkForInkEdits(), name).toThrow()
                expect(bytes.equals(view.serialize()), name).toBeTrue()
            } else expect(() => parseTextPage(bytes, 'preview'), name).toThrow(PageTextError)
        } else {
            expect(pageText(doc), name).toBe(text)
            const positions = rootTextCharPositions(doc.rootTextBlock!.text)
            expect(positions.map(({ id }) => `${id.part1}:${id.part2}`).join(' '), name).toBe(ids)
        }
        expect(bytes.equals(doc.serialize()), name).toBeTrue()
    }
})
