import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
    ANCHOR_TEXT_START, END_MARKER, Pen, PenColor, RmDocument, createRootText, lww, type CrdtId,
} from '@weft/rm-format'
import { rasterizePaperProInk } from '@weft/rm-ink/paper-pro'
import { addInkGroup } from '../../../../fixtures/text-group'
import { strokesFor } from './strokes'

function savedPage(mark: number | number[], dx?: number, glyphBelowTile = false) {
    const authorUuid = '3613d8fe-efa4-4d6d-9169-3ab7426b0ee2'
    const doc = RmDocument.empty(authorUuid)
    if (dx !== undefined) createRootText(doc)
    const root = doc.defaultLayerId()!
    function draw(parentId: CrdtId, x: number, color: PenColor) {
        const erase = color === PenColor.BLACK
        const radius = color === PenColor.BLUE ? 30 : 20
        return doc.appendLine({
            kind: 'line', tool: erase ? Pen.ERASER : Pen.FINELINER_2, color,
            thicknessScale: 2, startingLength: 0, timestamp: END_MARKER, moveId: null,
            points: [0, 1].map(i => ({
                x: erase ? x : x + (2 * i - 1) * radius, y: erase ? 50 + i * 10 : 50,
                width: erase ? 20 : 40, pressure: 128, speed: 0, direction: 0,
            })),
        }, { authorUuid, parentId })
    }
    draw(root, 40, PenColor.BLUE)
    const outer = addInkGroup(doc, authorUuid)
    if (dx !== undefined) {
        outer.anchorId = lww(outer.nodeId, ANCHOR_TEXT_START)
        outer.anchorType = lww(outer.nodeId, 2)
        outer.anchorOriginX = lww(outer.nodeId, dx)
        outer.anchorThreshold = lww(outer.nodeId, 35.74803161621094)
    }
    const far = dx === -240 ? 1200 : 920
    draw(outer.nodeId, far, PenColor.RED)
    const child = addInkGroup(doc, authorUuid, outer.nodeId)
    child.visible = lww(child.nodeId, glyphBelowTile)
    if (typeof mark === 'number') {
        draw(child.nodeId, mark, PenColor.RED)
    } else {
        const stub = draw(child.nodeId, 30, PenColor.RED)
        const { line: _, ...fields } = stub
        doc.blocks[doc.blocks.indexOf(stub)] = {
            ...fields, type: 'sceneGlyphItem', glyph: {
                kind: 'glyphRange', start: 0, length: 1, text: 'x', color: PenColor.GREEN,
                rectangles: mark.map(x => ({ x, y: glyphBelowTile ? 1250 : 40, w: 16, h: 12 })),
            },
        }
    }
    draw(outer.nodeId, far, PenColor.BLACK)
    draw(root, 30, PenColor.BLACK)
    return RmDocument.parse(doc.serialize())
}

test('ink and highlight bounds inherit their group placement before tile selection', () => {
    // Top-left crops from saved scene rendering. The outer group has no visible
    // ink on this tile. Entering it changes which backdrop the final erase restores.
    const blue = 'e516fc7853efed409788a222c076c4062599770544614d4a679bfd1736172e71'
    const white = '2f7f0041a61d79fed0b073f1cf3d1cd0574761d19d29fa8f2a298d6327fd53af'
    for (const [page, expected] of [
        [savedPage(900, -240), blue], [savedPage(650, 240), white],
        [savedPage([915, 30]), blue], [savedPage([810]), white],
        [savedPage([569.875], 240), blue], [savedPage([570], 240), white],
        // Visible child below the tile. Its parent spans the tile in both axes.
        [savedPage([360], undefined, true), blue], [savedPage([915], undefined, true), white],
    ] as const) {
        const strokes = strokesFor(page)
        expect(strokes).toHaveLength(4)
        const pixels = rasterizePaperProInk(strokes, { x: 0, y: 0, width: 112, height: 96, scale: 1 })
        expect(createHash('sha256').update(pixels).digest('hex')).toBe(expected)
    }
})
