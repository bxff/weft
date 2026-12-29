import { expect, test } from 'bun:test'
import {
    END_MARKER, PaperProPen, Pen, PenColor, RmDocument,
    createRootText, insertText, setParagraphStyle, type Line,
} from '@weft/rm-format'
import { placeNativeLine, rasterizePaperProInk, type NativeStroke } from '@weft/rm-ink/paper-pro'
import { PageTurns } from './page-turn'
import { paintReturnedInk, returnSurface } from './return-ink'
import { returnTextBounds } from './native-notes-text'
import { rowProvider } from './native-row-provider'

test('an immediate page reversal can reuse one adjacent page', () => {
    const pages = ['a', 'b', 'c', 'd']
    const turns = new PageTurns()
    expect([0, 1, 2, 2, 1, 1, 0, 1, 0, 3, 0].map(i => turns.visit(pages, i)))
        .toEqual([false, false, false, false, true, true, false, true, true, false, false])
    expect(turns.visit(['a', 'd', 'b', 'c'], 1)).toBe(false)
    expect(new PageTurns().visit(pages, 1)).toBe(false)
})

const camera = { x: 1074, y: 0, scale: 1, rasterScale: 1, width: 2154, height: 1620, landscape: true }
const column = { left: -448, top: 294, right: -12, bottom: 916 }

test('an implicit line repaints its natural box until the column grows or receives a style', () => {
    const authorUuid = '4fc673ba-4128-4152-8bfa-d83f4cc9b945'
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc, { posX: -448.375, posY: 360.375, width: 657 })
    expect(returnTextBounds(doc.rootTextBlock!.text, 45.546875)).toBeUndefined()
    insertText(doc, null, 'TZ', { authorUuid })
    const original = rowProvider.rows
    try {
        // The private display runs are represented by their measured advances.
        let height = 45.546875, advance = 37.0625
        rowProvider.rows = () => [{
            start: 0, end: 2, top: 0, baseline: 33.59375, height, advance,
            carets: [[0, 4], [2, 4 + advance]], glyphs: [],
        }]
        const bounds = () => returnSurface(returnTextBounds(doc.rootTextBlock!.text, height), camera)
        expect(bounds()).toEqual({ left: 622, top: 364, right: 675, bottom: 403 })
        doc.rootTextBlock!.text.posX = -449
        advance = 43.375
        expect(bounds()?.right).toBe(680)
        advance = 39.40625
        expect(bounds()?.right).toBe(677)
        height += 9
        expect(bounds()).toEqual({ left: 625, top: 364, right: 1282, bottom: 423 })
        height -= 9
        setParagraphStyle(doc, END_MARKER, 1, { authorUuid })
        expect(bounds()).toEqual({ left: 621, top: 360, right: 1282, bottom: 414 })
    } finally {
        if (original) rowProvider.rows = original
        else delete rowProvider.rows
    }
})

test('only a contained landscape surface at the measured scale can replace page ink', () => {
    expect(returnSurface(column, camera)).toEqual({ left: 626, top: 294, right: 1062, bottom: 916 })
    for (const view of [{ landscape: false }, { scale: 2 }, { rasterScale: 0.5 }, { y: -400 }, { x: 0.5 }])
        expect(returnSurface(column, { ...camera, ...view })).toBeUndefined()
    for (const bounds of [undefined, { ...column, bottom: Infinity }, { ...column, right: -500 }])
        expect(returnSurface(bounds, camera)).toBeUndefined()
})

function line(tool: Pen, color: PenColor, points: number[][]): Line {
    return {
        kind: 'line', tool, color, thicknessScale: 1, startingLength: 0, timestamp: END_MARKER, moveId: null,
        points: points.map(p => ({ x: p[0]!, y: p[1]!, width: p[2]!, pressure: p[3]!, speed: 8, direction: 0 })),
    }
}

test('turning back preserves the pencil anchor and redraws the end brush in column coordinates', () => {
    const pencil = line(PaperProPen.PENCIL_2, PenColor.BLUE, [[0,9,32,18], [37,12,68,110], [71,9,47,230], [92,10,22,191]])
    const brush = line(Pen.PAINTBRUSH_2, PenColor.RED, [[10,38,1,20], [52,47,68,185], [93,40,108,250], [160,41,12,31]])
    const strokes: NativeStroke[] = [
        { line: placeNativeLine(pencil, -318.265625, 357.1875) },
        { line: placeNativeLine(brush, -395, 636.234375) },
    ]
    const saved = structuredClone(strokes)
    const frame = new Uint8ClampedArray(camera.width * camera.height * 4).fill(255)
    const ordinary = rasterizePaperProInk(strokes, camera, frame.slice())
    paintReturnedInk(strokes, camera, frame, returnSurface(column, camera)!)
    // Physical Paper Pro reversal. The changed positions are confined to
    // the brush. The pencil has its own fractional texture origin.
    const before = new Uint32Array(ordinary.buffer)
    const after = new Uint32Array(frame.buffer)
    const changed: number[] = []
    for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) changed.push(i)
    expect(changed.length).toBe(141)
    expect(changed.every(i => i % camera.width >= 694 && i % camera.width <= 835 &&
        Math.floor(i / camera.width) >= 666 && Math.floor(i / camera.width) <= 689)).toBe(true)
    expect(strokes).toEqual(saved)
})
