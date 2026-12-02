import { expect, test } from 'bun:test'
import { BlockType, writeBlock } from '../src/blocks'
import { createRootText, crdtId, deleteText, insertText, linearizeRootText, mergeRootTextInto, RmDocument, RootTextWireConflict } from '../src/index'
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
