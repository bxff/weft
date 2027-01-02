import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    type TextItem, type RootTextBlock, END_MARKER, RmDocument, crdtId, createRootText, deleteText, insertText,
    lww, rootTextCharPositions, writeBlocks, crdtIdKey, ParagraphStyle, Pen, PenColor,
} from '@weft/rm-format'
import { applyOps } from '../src/apply-ops'
import { OfflineSession, type PageJournal } from '../src/offline-session'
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

test('formatting after a repeated root matches full replay across a failed write and a new writer', async () => {
    const first = root(row(40, 'A🌱B'))
    const second = root({ ...row(50, 'X', 2), leftId: id(42), rightId: id(43) })
    first.text.styles.set('0:0', lww(id(71), ParagraphStyle.PLAIN))
    second.text.styles.set('0:0', lww(crdtId(2, 71), ParagraphStyle.HEADING))
    const doc = parseTextPage(page(first, second))
    const ink = doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 1,
        startingLength: 0, timestamp: END_MARKER, moveId: null,
        points: [{ x: 10, y: 10, width: 40, speed: 1, pressure: 42, direction: 1 }],
    }, { authorUuid })
    // A stamp in the old ink refers to a writer missing from the table.
    // appendLine gives new lines their own ID, so model that old stamp here.
    ink.line!.timestamp = crdtId(3, 599)
    const original = doc.serialize()
    const planned = '00000001-0000-4000-8000-000000000003'
    const writer = '00000001-0000-4000-8000-000000000004'
    const before = parseTextPage(original)
    const untouched = (d: RmDocument) => writeBlocks(d.blocks.filter(b => b.type !== 'rootText' && b.type !== 'authorIds'))
    const unchanged = untouched(before)
    let attempts = 0
    const journal: PageJournal = {
        revision: 'start', doc: before, authorUuid: planned, overlay: { shapes: [] },
        async commit(parent, ops) {
            expect(parent).toBe('start')
            const saved = parseTextPage(original)
            applyOps(saved, { shapes: [] }, ops, { authorUuid: writer, plannedAuthor: planned, clockFloor: 900 })
            if (!attempts++) throw Error('Storage full')
            return { revision: 'signed', doc: parseTextPage(saved.serialize()), overlay: { shapes: [] } }
        },
    }
    const session = new OfflineSession(journal, () => {})
    const compose = () => session.applyStableLocalBatch(stage => {
        stage({ type: 'edit-root-text', inserts: [{ afterKey: '1:43', text: '🦉\nNext' }] })
        const text = session.textForFormatting()!
        const full = session.document.rootTextBlock!.text
        expect(rootTextCharPositions(text)).toEqual(rootTextCharPositions(full))
        expect(text.styles).toEqual(full.styles)
        const newline = rootTextCharPositions(text).find(c => c.offset === -1)!
        expect(newline.id.part1).toBeGreaterThan(3)
        expect(newline.id.part2).toBeGreaterThan(599)
        stage({ type: 'edit-root-text', styles: [[crdtIdKey(newline.id), ParagraphStyle.HEADING]] })
    })
    await expect(compose()).rejects.toThrow('Storage full')
    expect(before.serialize()).toEqual(original)
    expect(before.blocks.filter(b => b.type === 'rootText')).toHaveLength(2)
    await compose()
    const saved = session.document
    expect(pageText(saved)).toBe('A🌱XB🦉\nNext')
    expect(untouched(saved)).toEqual(unchanged)
    const text = saved.rootTextBlock!.text
    const separator = rootTextCharPositions(text).find(c => c.offset === -1)!
    expect(separator.id.part2).toBeGreaterThan(900)
    expect(saved.authorTable().get(separator.id.part1)).toBe(writer)
    expect(text.styles.get(crdtIdKey(separator.id))?.value).toBe(ParagraphStyle.HEADING)
    expect(before.serialize()).toEqual(original)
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
            expect(() => doc.forkForTextEdits().rootTextBlock, name).toThrow()
            if (name === 'different-left-0' || name === 'different-left-1') {
                const first = doc.blocks.find(b => b.type === 'rootText')!
                const view = parseTextPage(bytes, 'preview')
                expect(pageText(view), name).toBe('ABCD')
                expect(view.tree().rootText, name).toEqual(view.rootTextBlock!.text)
                expect(view.rootTextBlock!.textItems, name).toEqual(first.textItems)
                expect(() => deleteText(view, [first.textItems[0]!.itemId]), name).toThrow()
                expect(() => view.forkForInkEdits(), name).toThrow()
                expect(() => view.forkForTextEdits(), name).toThrow()
                expect(bytes.equals(view.serialize()), name).toBeTrue()
            } else expect(() => parseTextPage(bytes, 'preview'), name).toThrow(PageTextError)
        } else {
            expect(pageText(doc), name).toBe(text)
            const positions = rootTextCharPositions(doc.rootTextBlock!.text)
            expect(rootTextCharPositions(doc.forkForTextEdits().rootTextBlock!.text), name).toEqual(positions)
            expect(positions.map(({ id }) => `${id.part1}:${id.part2}`).join(' '), name).toBe(ids)
        }
        expect(bytes.equals(doc.serialize()), name).toBeTrue()
    }
})
