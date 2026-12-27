import { expect, test } from 'bun:test'
import { EMPTY, transfer } from '../src/codec'
import { AUTHOR, nativePage } from './column-fixtures'
import { createRootText, crdtId, deleteText, insertFormatCode, insertText, linearizeRootText, RmDocument, RootTextWireConflict } from '../src/index'

const ITEM = crdtId(1, 20)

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

test('a long split run retains the later selections when WASM memory grows', () => {
    const prefix = 'x'.repeat(2048)
    const doc = RmDocument.parse(nativePage(prefix + '!Z'))
    const root = doc.rootTextBlock!
    const row = root.textItems[0]!
    const cut = row.itemId.part2 + prefix.length
    doc.blocks.push({ ...root, textItems: [
        { ...row, value: prefix },
        { ...row, itemId: crdtId(1, cut), leftId: crdtId(1, cut - 1), value: null, deletedLength: 1 },
        { ...row, itemId: crdtId(1, cut + 1), leftId: crdtId(1, cut), value: 'Z' },
    ] })
    // Force growth when the winning run is checked for its UTF-8 signature.
    // Otherwise the allocator can often reuse the existing scratch space.
    Object.defineProperty(row, 'valueWire', { get() {
        transfer(EMPTY, [0], api => {
            api.memory.grow(1)
            return api.varuint()
        })
        return undefined
    } })
    const items = doc.rootTextBlock!.textItems
    expect(items.map(item => item.deletedLength)).toEqual([0, 1, 0])
    expect(items.map(item => item.value)).toEqual([prefix, null, 'Z'])
})
