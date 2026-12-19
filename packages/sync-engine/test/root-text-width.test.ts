import { expect, test } from 'bun:test'
import { RmDocument, TaggedBlockWriter, crdtId, createRootText, insertText } from '@weft/rm-format'
import { widthPage as page } from '../../rm-format/test/column-fixtures'

const BASE_AUTHOR = '00000001-0000-4000-a000-000000000001'
const OTHER_AUTHOR = '00000100-0000-4000-a000-000000000001'

test('uses the current width and reserves its timestamp while preserving the complete wire record', () => {
    const bytes = page(BASE_AUTHOR, 700, 101, 2)
    const doc = RmDocument.parse(bytes)
    expect(doc.tree().rootText).toMatchObject({ width: 700, posX: -410, posY: 250 })
    expect(doc.serialize()).toEqual(bytes)
    expect(insertText(doc, null, 'A', { authorUuid: OTHER_AUTHOR })).toEqual(crdtId(3, 102))
})

test('a zero registered width keeps the serialized legacy width on parse', () => {
    const bytes = page(BASE_AUTHOR, 0, 101)
    const doc = RmDocument.parse(bytes)
    expect(doc.tree().rootText).toMatchObject({ width: 936, posX: -410, posY: 250 })
    expect(doc.serialize()).toEqual(bytes)
    expect(doc.maxClock()).toBe(101)
})

test('an edit to the public width persists with or without a positive registered width', () => {
    for (const registeredWidth of [0, 700]) {
        const doc = RmDocument.parse(page(BASE_AUTHOR, registeredWidth, 101))
        doc.tree().rootText!.width = 800
        const reparsed = RmDocument.parse(doc.serialize())
        expect(reparsed.tree().rootText).toMatchObject({ width: 800, posX: -410, posY: 250 })
        const root = reparsed.blocks.find(block => block.type === 'rootText')!
        expect(root.widthData?.register?.timestamp).toEqual(crdtId(1, 101))
    }
})

test('partial width registers use defaults and preserve their field omissions', () => {
    for (const [timestamp, value] of [[true, false], [false, true], [false, false]] as const) {
        const doc = RmDocument.empty(BASE_AUTHOR)
        createRootText(doc)
        const root = doc.blocks.find(block => block.type === 'rootText')!
        const writer = new TaggedBlockWriter()
        writer.subblock(5, () => {
            writer.subblock(1, () => {
                if (timestamp) writer.writeId(1, crdtId(1, 101))
                if (value) writer.writeFloat(2, 700)
                writer.writeByte(3, 34)
            })
            writer.writeByte(2, 56)
        })
        writer.writeByte(6, 78)
        root.extraData = writer.getBytes()
        const bytes = doc.serialize()
        const parsed = RmDocument.parse(bytes)
        expect(parsed.tree().rootText?.width).toBe(value ? 700 : 936)
        expect(parsed.serialize()).toEqual(bytes)
    }
})

test('untouched negative width fields round-trip while a direct positive edit persists', () => {
    const bytes = page(BASE_AUTHOR, -200, 101, 1, '', -100)
    const doc = RmDocument.parse(bytes)
    expect(doc.tree().rootText?.width).toBe(0)
    expect(doc.serialize()).toEqual(bytes)
    doc.tree().rootText!.width = 800
    const reparsed = RmDocument.parse(doc.serialize())
    expect(reparsed.tree().rootText?.width).toBe(800)
    expect(reparsed.blocks.find(block => block.type === 'rootText')!.widthData?.register?.value).toBe(-200)
})
