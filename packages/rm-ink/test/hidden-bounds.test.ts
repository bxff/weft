import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { END_MARKER, Pen, PenColor, RmDocument, type CrdtId } from '@weft/rm-format'
import { addInkGroup } from '../../../fixtures/text-group'
import { compiledInk } from '../src/paper-pro/compiled-ink'
import { walkPagePaint } from '../src/paper-pro/page-paint'
import { rasterizePaperProInk, retainPaperProInk, type NativeStroke } from '../src/paper-pro/rasterize'

const camera = { width: 112, height: 96, x: 0, y: 0, scale: 1 }
const worker = compiledInk(new WebAssembly.Module(
    await Bun.file(new URL('../native/ink.wasm', import.meta.url)).arrayBuffer(),
))

function page(hiddenX: number, hideOuter: boolean, capture: 'far' | 'visible' | 'hidden' = 'far') {
    const authorUuid = '3613d8fe-efa4-4d6d-9169-3ab7426b0ee2'
    const doc = RmDocument.empty(authorUuid)
    const root = doc.defaultLayerId()!
    function draw(parentId: CrdtId, tool: Pen, color: PenColor, x: number, halfWidth = 20) {
        const erase = tool === Pen.ERASER
        doc.appendLine({
            kind: 'line', tool, color, thicknessScale: 2, startingLength: 0, timestamp: END_MARKER, moveId: null,
            points: [0, 1].map(i => ({
                x: erase ? x : x + (2 * i - 1) * halfWidth, y: erase ? 50 + i * 10 : 50,
                width: erase ? 20 : 40, pressure: 128, speed: 0, direction: 0,
            })),
        }, { authorUuid, parentId })
    }
    draw(root, Pen.FINELINER_2, PenColor.BLUE, 40, 30)
    const outer = addInkGroup(doc, authorUuid)
    outer.visible = { ...outer.visible, value: !hideOuter }
    draw(outer.nodeId, Pen.FINELINER_2, PenColor.RED, capture === 'far' ? 920 : 30)
    const child = addInkGroup(doc, authorUuid, outer.nodeId)
    child.visible = { ...child.visible, value: capture === 'visible' }
    if (capture === 'far') {
        draw(child.nodeId, Pen.FINELINER_2, PenColor.RED, hiddenX)
        draw(outer.nodeId, Pen.ERASER, PenColor.BLACK, 920)
    } else {
        draw(child.nodeId, Pen.FINELINER_2, PenColor.HIGHLIGHTER_ORANGE, hiddenX)
        draw(child.nodeId, Pen.ERASER, PenColor.BLACK, 30)
    }
    draw(root, Pen.ERASER, PenColor.BLACK, 30)
    return RmDocument.parse(doc.serialize())
}

test('a hidden descendant can admit its visible parent to a tile without painting', () => {
    // Independent top-left crops from the original saved scene walk.
    const blue = 'e516fc7853efed409788a222c076c4062599770544614d4a679bfd1736172e71'
    const white = '2f7f0041a61d79fed0b073f1cf3d1cd0574761d19d29fa8f2a298d6327fd53af'
    for (const [hiddenX, hideOuter, expected] of [[30, false, blue], [920, false, white], [30, true, white]] as const) {
        const strokes: NativeStroke[] = []
        const entered: boolean[] = []
        walkPagePaint(page(hiddenX, hideOuter).tree('display').root, (_, _id, item, snapshot) => {
            if (item.kind !== 'line') return
            strokes.push({ line: item, ...snapshot })
            return item
        }, child => {
            entered.push(child.visible?.value !== false)
            return true
        })
        expect(entered).toEqual(hideOuter ? [true] : [true, true])
        expect(strokes).toHaveLength(hideOuter ? 2 : 4)
        const pixels = rasterizePaperProInk(strokes, camera)
        expect(createHash('sha256').update(pixels).digest('hex')).toBe(expected)
        expect(worker(strokes, camera)).toEqual(pixels)
        expect(retainPaperProInk(strokes, camera)()).toEqual(pixels)
    }
})


test('an erasing descendant neither paints nor replaces the snapshot under a hidden ancestor', () => {
    for (const [hiddenParent, child, count, expected] of [
        [false, 'visible', 5, '2cfb704b28159e370134e26ef73f6baeec1d3c8ee2770a8475ec068d8ca73d79'],
        [false, 'hidden', 3, '39411fc6511f9d33c43d47e5a22919e81d8491d7682554d921169ff80a841578'],
        [true, 'visible', 2, '2f7f0041a61d79fed0b073f1cf3d1cd0574761d19d29fa8f2a298d6327fd53af'],
    ] as const) {
        const strokes: NativeStroke[] = []
        walkPagePaint(page(30, hiddenParent, child).tree('display').root, (_, _id, item, snapshot) => {
            if (item.kind !== 'line') return
            strokes.push({ line: item, ...snapshot })
            return item
        })
        expect(strokes).toHaveLength(count)
        const pixels = rasterizePaperProInk(strokes, camera)
        expect(createHash('sha256').update(pixels).digest('hex')).toBe(expected)
        expect(worker(strokes, camera)).toEqual(pixels)
    }
})
