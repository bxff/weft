import { expect, test } from 'bun:test'
import { BlockType, writeBlock } from '../src/blocks'
import { createRootText, crdtId, deleteText, insertFormatCode, insertText, linearizeRootText, mergeRootTextInto, RmDocument, RootTextWireConflict } from '../src/index'
import { TaggedBlockWriter } from '../src/tagged-block'

const AUTHOR = '3db60462-7158-4c31-a2dd-0f47d0064342'
const END = crdtId(0, 0)
const ITEM = crdtId(1, 20)

function nativePage(text: string, format?: number, extension?: number): Uint8Array {
    const output = new TaggedBlockWriter()
    output.writeHeader()
    writeBlock(output, RmDocument.empty(AUTHOR).blocks[0]!)
    output.block(BlockType.RootText, 1, 1, () => {
        output.writeId(1, END)
        output.subblock(2, () => {
            output.subblock(1, () => output.subblock(1, () => {
                output.data.writeVaruint(1)
                output.subblock(0, () => {
                    output.writeId(2, ITEM)
                    output.writeId(3, END)
                    output.writeId(4, END)
                    output.writeInt(5, 0)
                    output.subblock(6, () => {
                        const payload = new TextEncoder().encode(text)
                        output.data.writeVaruint(payload.length)
                        output.data.writeBool(true)
                        output.data.writeBytes(payload)
                        if (format !== undefined) output.writeInt(2, format)
                        if (extension !== undefined) output.writeInt(3, extension)
                    })
                })
            }))
            output.subblock(2, () => output.subblock(1, () => output.data.writeVaruint(0)))
        })
        output.subblock(3, () => {
            output.data.writeFloat64(0)
            output.data.writeFloat64(0)
        })
        output.writeFloat(4, 710)
    })
    return output.getBytes()
}

test.each([
    ['leading UTF-8 marker', nativePage('\uFEFFNotebook'), 'Notebook'],
    ['format with text payload', nativePage('kept as wire bytes', 1), 1],
] as const)('reopening an untouched page preserves the %s without changing its decoded value', (_name, bytes, value) => {
    const parsed = RmDocument.parse(bytes)
    expect(parsed.rootTextBlock?.textItems[0]?.value).toBe(value)
    const saved = parsed.serialize()
    expect(saved).toEqual(bytes)
    expect(RmDocument.parse(saved).serialize()).toEqual(bytes)
})

test('ordinary native text edits retain their run-splitting behavior', () => {
    const canonical = RmDocument.parse(nativePage('Notebook'))
    const unusual = RmDocument.parse(nativePage('\uFEFFNotebook'))
    for (const document of [canonical, unusual]) {
        insertText(document, ITEM, '!', { authorUuid: AUTHOR })
        deleteText(document, [ITEM])
    }
    expect(RmDocument.parse(unusual.serialize()).serialize()).toEqual(canonical.serialize())
})

test('an unknown trailing value field remains an opaque byte-exact block', () => {
    const original = nativePage('opaque', undefined, 6)
    const document = RmDocument.parse(original)
    expect(document.rootTextBlock).toBeNull()
    expect(document.serialize()).toEqual(original)
})

test('creating text does not add a second root beside an opaque native text block', () => {
    const original = nativePage('opaque', undefined, 6)
    const document = RmDocument.parse(original)
    expect(() => createRootText(document)).toThrow(RootTextWireConflict)
    expect(document.serialize()).toEqual(original)
})

const displayed = (page: RmDocument) =>
    linearizeRootText(page.tree().rootText!).map(para => para.spans.map(span => span.text).join('')).join('\n')

test.each([true, false])('an exact-base deletion can intentionally split a protected value (publisher=%s)', publisher => {
    const bytes = nativePage('\uFEFFNotebook')
    const original = RmDocument.parse(bytes)
    const edited = RmDocument.parse(bytes)
    deleteText(edited, [ITEM])
    const [base, peer] = publisher ? [edited, original] : [original, edited]
    mergeRootTextInto(base, peer, { ancestor: RmDocument.parse(bytes) })
    expect(displayed(base)).toBe('otebook')
    expect(RmDocument.parse(base.serialize()).rootTextBlock!.textItems.some(item => item.valueWire)).toBe(false)
})

test('concurrent runs outside an untouched native value retain its original bytes', () => {
    const bytes = nativePage('\uFEFFNotebook')
    const browser = RmDocument.parse(bytes)
    const peer = RmDocument.parse(bytes)
    const end = crdtId(ITEM.part1, ITEM.part2 + 'Notebook'.length - 1)
    insertText(browser, end, '[WEB]', { authorUuid: '11111111-0000-4000-a000-000000000001' })
    insertText(peer, end, '[PEER]', { authorUuid: '22222222-0000-4000-a000-000000000001' })
    mergeRootTextInto(browser, peer, { ancestor: RmDocument.parse(bytes) })
    const saved = RmDocument.parse(browser.serialize())
    expect(displayed(saved)).toBe('Notebook[WEB][PEER]')
    expect(saved.rootTextBlock!.textItems[0]!.valueWire?.bytes)
        .toEqual(RmDocument.parse(bytes).rootTextBlock!.textItems[0]!.valueWire?.bytes)
})

test('a merge cannot discard a protected value without evidence of an explicit edit', () => {
    const bytes = nativePage('\uFEFFNotebook')
    const base = RmDocument.parse(nativePage('Notebook'))
    const other = RmDocument.parse(bytes)
    const before = base.serialize()
    expect(() => mergeRootTextInto(base, other)).toThrow(RootTextWireConflict)
    expect(base.serialize()).toEqual(before)
})

test('a literal leading U+FEFF must survive every native reopen or the edit is refused', () => {
    const before = nativePage('AB')
    const doc = RmDocument.parse(before)
    const authorUuid = '11111111-0000-4000-a000-000000000001'
    for (const anchor of [null, ITEM, crdtId(1, 21)]) {
        expect(() => insertText(doc, anchor, '\uFEFFword', { authorUuid })).toThrow(RootTextWireConflict)
        expect(doc.serialize()).toEqual(before)
    }
})

test.each(['B', '🌱'])('splitting a run after %s cannot expose a new UTF-8 marker', previous => {
    const before = nativePage(`A${previous}\uFEFFCD`)
    const doc = RmDocument.parse(before)
    const anchor = crdtId(1, 21)
    const authorUuid = '11111111-0000-4000-a000-000000000001'
    expect(() => insertText(doc, anchor, 'x', { authorUuid })).toThrow(RootTextWireConflict)
    expect(() => insertFormatCode(doc, anchor, 1, { authorUuid })).toThrow(RootTextWireConflict)
    expect(() => deleteText(doc, [anchor])).toThrow(RootTextWireConflict)
    expect(doc.serialize()).toEqual(before)
    expect(displayed(doc)).toBe(`A${previous}\uFEFFCD`)
    deleteText(doc, [crdtId(1, 21 + previous.length)])
    expect(displayed(RmDocument.parse(doc.serialize()))).toBe(`A${previous}CD`)
})

test('interior U+FEFF and a source UTF-8 signature survive edits outside the run', () => {
    const original = nativePage('\uFEFFAB\uFEFFCD')
    const doc = RmDocument.parse(original)
    const wire = doc.rootTextBlock!.textItems[0]!.valueWire!.bytes
    insertText(doc, crdtId(1, 24), 'x\uFEFFy', { authorUuid: AUTHOR })
    const next = RmDocument.parse(doc.serialize())
    expect(displayed(next)).toBe('AB\uFEFFCDx\uFEFFy')
    expect(next.rootTextBlock!.textItems[0]!.valueWire!.bytes).toEqual(wire)
    expect(RmDocument.parse(next.serialize()).serialize()).toEqual(next.serialize())
})
