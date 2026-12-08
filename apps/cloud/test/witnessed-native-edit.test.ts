import { expect, test } from 'bun:test'
import { END_MARKER, Pen, PenColor, RmDocument, ROOT_ID } from '@weft/rm-format'
import { classifyWitnessedNativeEdit as classify } from '../src/witnessed-native-edit'

const author = '0217e928-df94-4dea-9c80-02f6931ba8b0'

test('classifies exact native pen, in-place Undo, and geometry-matched Redo', () => {
    const native = RmDocument.empty(author)
    const before = native.serialize()
    const stroke = native.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 3, startingLength: 0,
        points: [{ x: 71, y: 14, direction: 0, width: 4, pressure: 73, speed: 0 }],
        timestamp: END_MARKER, moveId: null,
    }, { authorUuid: author })
    stroke.version = { min: 2, current: 2 }
    stroke.line!.timestamp = ROOT_ID
    const pen = native.serialize()
    const added = classify(before, pen)
    expect(added?.kind).toBe('add')
    if (added?.kind !== 'add') throw Error('Expected a witnessed addition')

    stroke.deletedLength = 1
    const original = stroke.line!
    stroke.line = null
    const undo = native.serialize()
    expect(classify(pen, undo)).toEqual({ kind: 'undo', operation: { op: 'tombstone', id: added.operation.id } })
    expect(classify(pen, before)).toBeNull()

    const replacement = native.appendLine({ ...original, moveId: stroke.itemId }, { authorUuid: author })
    replacement.version = { min: 2, current: 2 }
    replacement.line!.timestamp = ROOT_ID
    replacement.leftId = stroke.itemId
    const redo = native.serialize()
    const redone = classify(undo, redo, pen)
    expect(redone?.kind).toBe('redo')
    if (redone?.kind !== 'redo') throw Error('Expected a witnessed redo')
    expect(redone.operation.id).not.toEqual(added.operation.id)
    expect(redone.operation.payload).toEqual({ ...added.operation.payload, moveId: added.operation.id })

    expect(classify(undo, redo)).toBeNull()
    expect(classify(undo, redo, before)).toBeNull()
    expect(classify(before, redo)).toBeNull()

    replacement.line = { ...replacement.line!, points: [{ ...replacement.line!.points[0]!, x: 72 }] }
    expect(classify(undo, native.serialize(), pen)).toBeNull()
    replacement.line = { ...original, moveId: stroke.itemId }
    replacement.itemId = stroke.itemId
    expect(classify(undo, native.serialize(), pen)).toBeNull()

    const anchored = (bytes: Uint8Array) => {
        const document = RmDocument.parse(bytes)
        for (const block of document.blocks) {
            if (block.type === 'treeNode' && block.nodeId.part2 === stroke.parentId.part2) {
                block.anchorId = { timestamp: END_MARKER, value: ROOT_ID }
                block.anchorType = { timestamp: END_MARKER, value: 0 }
                block.anchorThreshold = { timestamp: END_MARKER, value: 0 }
                block.anchorOriginX = { timestamp: END_MARKER, value: 0 }
            }
        }
        return document.serialize()
    }
    expect(classify(anchored(before), anchored(pen))).toBeNull()
})
