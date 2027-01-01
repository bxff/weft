import { expect, test } from 'bun:test'
import { RmDocument, Pen, PenColor, crdtId, tombstoneItem, createRootText, type Line } from '../../packages/rm-format/src/index'
import { parseTextPage } from '../../packages/sync-engine/src/page-text'
import { nativeAppendBasis, verifiedNativeTail } from './native-tail-roundtrip'

const author = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const line: Line = {
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.RED, thicknessScale: 2,
    startingLength: 0, moveId: null, timestamp: crdtId(0, 0),
    points: [{ x: 14.123456, y: 60.765432, speed: 7, pressure: 123, width: 10.7, direction: 4 }],
}

function parent() {
    const seed = RmDocument.empty(author)
    seed.appendLines([line, line, line], { authorUuid: author })
    const before = seed.serialize()
    const doc = parseTextPage(before, true)
    expect(doc.serialize()).toEqual(before) // Independent original old proof.
    return { before, doc }
}

test('ordinary full normalized parse and tail check equal independent full roundtrip', () => {
    const { before, doc } = parent()
    const basis = nativeAppendBasis(doc, before, author)!
    expect(basis).toBeDefined()
    doc.appendLines([{ ...line, points: [{ ...line.points[0]!, x: 0.123456789, y: -35.12987 }] }, line], { authorUuid: author })
    const after = doc.serialize() // Ordinary full serializer is retained.
    const saved = parseTextPage(after, true) // Ordinary full normalized model.
    expect(verifiedNativeTail(basis, before, after, saved, 2)).toBe(true)
    // Independent original roundtrip, including f32 and packed samples.
    expect(saved.serialize()).toEqual(after)
    expect(saved.blocks).toEqual(parseTextPage(after, true).blocks)
    expect(saved.maxClock()).toBe(doc.maxClock())
    expect(saved.authorTable()).toEqual(doc.authorTable())
    expect(saved.layers()).toEqual(doc.layers())
    expect(verifiedNativeTail(basis, before.slice(), after, saved, 2)).toBe(false)
    expect(verifiedNativeTail(basis, before, after, saved, 1)).toBe(false)
    const trailing = new Uint8Array(after.length + 1)
    trailing.set(after)
    expect(verifiedNativeTail(basis, before, trailing, parseTextPage(trailing, true), 2)).toBe(false)
})

test('old nested wire mutation, other writer, reservation gaps and moved/deleted lines fall back', () => {
    for (const mode of ['old-point', 'other-author', 'clock-gap', 'move', 'deleted', 'layer'] as const) {
        const { before, doc } = parent()
        const basis = nativeAppendBasis(doc, before, author)!
        if (mode === 'old-point') {
            const old = doc.blocks.find(block => block.type === 'sceneLineItem')
            if (old?.type !== 'sceneLineItem' || !old.line) throw Error('old line missing')
            old.line.points[0]!.x += 10
        }
        if (mode === 'clock-gap') doc.reserveThrough(doc.maxClock() + 100)
        const layer = mode === 'layer' ? doc.createLayer('New', { authorUuid: author }) : undefined
        const moved = mode === 'move' ? { ...line, moveId: basis.last } : line
        const added = doc.appendLines([moved, line], {
            authorUuid: mode === 'other-author' ? other : author, ...(layer && { parentId: layer }),
        })
        if (mode === 'deleted') tombstoneItem(added[0]!)
        const after = doc.serialize(), saved = parseTextPage(after, true)
        expect(verifiedNativeTail(basis, before, after, saved, 2)).toBe(false)
        expect(saved.serialize()).toEqual(after)
    }
})

test('fresh author and old root text or new layer have no native append basis', () => {
    const { before, doc } = parent()
    expect(nativeAppendBasis(doc, before, other)).toBeUndefined()
    const typed = parseTextPage(before, true)
    createRootText(typed)
    const typedBytes = typed.serialize()
    expect(nativeAppendBasis(parseTextPage(typedBytes, true), typedBytes, author)).toBeUndefined()
    const multi = parseTextPage(before, true)
    multi.createLayer('Other', { authorUuid: author })
    const multiBytes = multi.serialize()
    expect(nativeAppendBasis(parseTextPage(multiBytes, true), multiBytes, author)).toBeUndefined()
})
