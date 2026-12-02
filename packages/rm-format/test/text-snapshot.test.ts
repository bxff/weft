import { expect, test } from 'bun:test'
import {
    createRootText, crdtId, crdtIdKey, insertFormatCode, insertText, linearizeRootText,
    planFormatEdits, RmDocument, rootTextCharPositions,
} from '../src/index'
import type { TextItem } from '../src/blocks'

const a = '00000001-1234-4090-a000-000000000000'
const b = '01000000-1234-4090-a000-000000000000'
const end = crdtId(0, 0)
function record(clock: number, value: TextItem['value'], left = 0, right = 0, slot = 1): TextItem {
    return {
        itemId: crdtId(slot, clock), value, deletedLength: value === null ? 1 : 0,
        leftId: left ? crdtId(1, left) : end, rightId: right ? crdtId(1, right) : end,
    }
}
function page(...items: TextItem[]) {
    const doc = RmDocument.empty(a)
    createRootText(doc)
    doc.resolveAuthor(b)
    doc.rootTextBlock!.textItems.push(...items)
    return RmDocument.parse(doc.serialize())
}
function marked(doc: RmDocument): string {
    return linearizeRootText(doc.tree().rootText!, { stockPaint: true })
        .flatMap(p => p.spans.filter(s => s.italic).map(s => s.text)).join('')
}
const words = [record(20, 'AA'), record(30, 'BB', 21), record(40, 'CC', 31)]
const select = [record(100, 3, 21, 30), record(101, 4, 31, 40)]

test('a backwards wire ID anywhere selects materialized order, including after the selection', () => {
    const x = record(140, null, 41)
    const y = record(141, null, 41)
    expect(marked(page(...words, ...select, x, y))).toBe('BB')
    expect(marked(page(...words, ...select, y, x))).toBe('')
    // The LE bytes of the second UUID sort first, independent of its file slot.
    const other = record(140, null, 41, 0, 2)
    expect(marked(page(...words, ...select, other, x))).toBe('BB')
    expect(marked(page(...words, ...select, x, other))).toBe('')
    expect(marked(page(words[0]!, select[0]!, words[1]!, select[1]!, words[2]!))).toBe('BB')
})

test('chronological selections resolve against records available at insertion time', () => {
    const dead = record(60, null, 31, 40)
    const close = record(101, 4, 31, 60)
    expect(marked(page(...words, dead, select[0]!, close))).toBe('BB')
    // Tombstone 39 referenced 40 before 40 was available in the log.
    const future = record(39, null, 31, 40)
    expect(marked(page(words[0]!, words[1]!, future, words[2]!, select[0]!, record(101, 4, 31, 39)))).toBe('BBCC')
    expect(marked(page(...words, select[0]!, record(101, 4, 31)))).toBe('BBCC')
    expect(marked(page(...words, record(100, 3, 58, 30), select[1]!))).toBe('BB')
})


test('an insertion in a packed run preserves native character IDs and dormant selections', () => {
    const source = page(...words, ...select, record(140, null, 41), record(139, null, 41))
    const old = source.serialize()
    const text = source.tree().rootText!
    const original = rootTextCharPositions(text).filter(p => !p.deleted).map(p => crdtIdKey(p.id))
    expect(planFormatEdits(text, Array(6).fill({ bold: false, italic: false }), { stockPaint: true }))
        .toEqual({ inserts: [], deleteIds: [] })
    expect(source.serialize()).toEqual(old)
    const inserted = insertText(source, crdtId(1, 20), '😀', { authorUuid: b })
    insertFormatCode(source, crdtId(inserted.part1, inserted.part2 + 1), 3, { authorUuid: b })
    insertFormatCode(source, crdtId(1, 21), 4, { authorUuid: b })
    const restored = RmDocument.parse(source.serialize())
    expect(marked(restored)).toBe('A')
    const after = rootTextCharPositions(restored.tree().rootText!).filter(p => !p.deleted)
    expect(after.filter(p => crdtIdKey(p.id) !== crdtIdKey(inserted)).map(p => crdtIdKey(p.id))).toEqual(original)
    expect(after.find(p => crdtIdKey(p.id) === crdtIdKey(inserted))?.surrogateTail)
        .toEqual(crdtId(inserted.part1, inserted.part2 + 1))
    const endpoints = restored.rootTextBlock!.textItems.filter(i => i.itemId.part2 === 100 || i.itemId.part2 === 101)
    expect(endpoints).toEqual(select)
})
