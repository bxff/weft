import { expect, test } from 'bun:test'
import { BlockType, writeBlock } from '../src/blocks'
import { crdtId, deleteText, insertText, linearizeRootText, mergeRootTextInto, RmDocument, RootTextWireConflict } from '../src/index'
import { TaggedBlockWriter } from '../src/tagged-block'

const AUTHOR = '815fd334-37cc-468b-9f38-1b82cc79c5f6'
const END = crdtId(0, 0)
const ITEM = crdtId(1, 50)

// Drive the reader with tagged bytes; the application root-text writer does
// not participate in building this input.
function nativeText(value: string, opts: { format?: number; extension?: number; clock?: number } = {}): Uint8Array {
    const writer = new TaggedBlockWriter()
    writer.writeHeader()
    writeBlock(writer, RmDocument.empty(AUTHOR).blocks.find(block => block.type === 'authorIds')!)
    writer.block(BlockType.RootText, 1, 1, () => {
        writer.writeId(1, END)
        writer.subblock(2, () => {
            writer.subblock(1, () => writer.subblock(1, () => {
                writer.data.writeVaruint(1)
                writer.subblock(0, () => {
                    writer.writeId(2, opts.clock === undefined ? ITEM : crdtId(1, opts.clock))
                    writer.writeId(3, END)
                    writer.writeId(4, END)
                    writer.writeInt(5, 0)
                    writer.subblock(6, () => {
                        const utf8 = new TextEncoder().encode(value)
                        writer.data.writeVaruint(utf8.length)
                        writer.data.writeBool(true)
                        writer.data.writeBytes(utf8)
                        if (opts.format !== undefined) writer.writeInt(2, opts.format)
                        if (opts.extension !== undefined) writer.writeInt(3, opts.extension)
                    })
                })
            }))
            writer.subblock(2, () => writer.subblock(1, () => writer.data.writeVaruint(0)))
        })
        writer.subblock(3, () => {
            writer.data.writeFloat64(-468)
            writer.data.writeFloat64(234)
        })
        writer.writeFloat(4, 936)
    })
    return writer.getBytes()
}

function visibleText(document: RmDocument): string {
    return linearizeRootText(document.tree().rootText!).flatMap(para => para.spans.map(span => span.text)).join('')
}

test.each([
    ['ordinary', nativeText('Alpha'), 'Alpha'],
    ['UTF-8 marker', nativeText('\uFEFFAlpha'), 'Alpha'],
    ['a format and text payload', nativeText('Alpha', { format: 1 }), ''],
    ['extra value field', nativeText('Alpha', { extension: 2 }), 'Alpha'],
] as const)('round-trips a native root text value with %s', (_name, bytes, visible) => {
    const document = RmDocument.parse(bytes)
    expect(visibleText(document)).toBe(visible)
    expect(document.serialize()).toEqual(bytes)
})

test('keeps a native value intact across an unrelated insertion and a matching merge', () => {
    const bytes = nativeText('Alpha', { extension: 2 })
    const document = RmDocument.parse(bytes)
    insertText(document, ITEM, '!', { authorUuid: AUTHOR })
    const edited = RmDocument.parse(document.serialize())
    expect(visibleText(edited)).toBe('A!lpha')
    const beforeMerge = edited.serialize()
    mergeRootTextInto(edited, RmDocument.parse(bytes))
    expect(edited.serialize()).toEqual(beforeMerge)
    expect(() => deleteText(edited, [ITEM])).toThrow(RootTextWireConflict)
    expect(edited.serialize()).toEqual(beforeMerge)
})

test('refuses a merge that would partially split an incoming native value', () => {
    const bytes = nativeText('A')
    const document = RmDocument.parse(bytes)
    const incoming = RmDocument.parse(nativeText('Alpha', { extension: 2 }))
    expect(() => mergeRootTextInto(document, incoming)).toThrow(RootTextWireConflict)
    expect(document.serialize()).toEqual(bytes)
})

test('keeps a disjoint native text value when the merge copies it whole', () => {
    const document = RmDocument.parse(nativeText('Beta'))
    const incoming = RmDocument.parse(nativeText('Alpha', { extension: 2, clock: 500 }))
    mergeRootTextInto(document, incoming)
    const roundtrip = RmDocument.parse(document.serialize())
    expect(roundtrip.rootTextBlock!.textItems.find(item => item.value === 'Alpha')?.valueWire?.bytes)
        .toEqual(incoming.rootTextBlock!.textItems[0]!.valueWire!.bytes)
})

test('concurrent runs outside a protected value merge without altering its wire bytes', () => {
    const bytes = nativeText('Alpha', { extension: 2 })
    const browser = RmDocument.parse(bytes)
    const peer = RmDocument.parse(bytes)
    const end = crdtId(ITEM.part1, ITEM.part2 + 4)
    insertText(browser, end, '[WEB]', { authorUuid: '11111111-0000-4000-a000-000000000001' })
    insertText(peer, end, '[PEER]', { authorUuid: '22222222-0000-4000-a000-000000000001' })
    mergeRootTextInto(browser, peer)
    const merged = RmDocument.parse(browser.serialize())
    expect(visibleText(merged)).toBe('Alpha[WEB][PEER]')
    expect(merged.rootTextBlock!.textItems[0]!.valueWire?.bytes)
        .toEqual(RmDocument.parse(bytes).rootTextBlock!.textItems[0]!.valueWire?.bytes)
})

test('a native value that would be split by concurrent projection remains intact', () => {
    const bytes = nativeText('Alpha', { extension: 2 })
    const browser = RmDocument.parse(bytes)
    const peer = RmDocument.parse(bytes)
    insertText(browser, ITEM, '[WEB]', { authorUuid: '11111111-0000-4000-a000-000000000001' })
    insertText(peer, ITEM, '[PEER]', { authorUuid: '22222222-0000-4000-a000-000000000001' })
    const before = browser.serialize()
    expect(() => mergeRootTextInto(browser, peer)).toThrow(RootTextWireConflict)
    expect(browser.serialize()).toEqual(before)
})

test('the same logical text cannot replace different native value bytes', () => {
    const bytes = nativeText('Alpha', { extension: 2 })
    const preserved = RmDocument.parse(bytes)
    const different = RmDocument.parse(nativeText('Alpha', { extension: 3 }))
    expect(() => mergeRootTextInto(preserved, different)).toThrow(RootTextWireConflict)
    expect(preserved.serialize()).toEqual(bytes)
})
