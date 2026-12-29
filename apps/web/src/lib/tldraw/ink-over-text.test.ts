import { expect, test } from 'bun:test'
import { crdtId, END_MARKER, PaperProPen, Pen, PenColor } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'
import type { DeviceTextShape } from './DeviceTextShapeUtil'
import { paragraphsToRichText } from './device-text-richtext'
import { sheetScaleOverText } from './ink-over-text'

function canPaintOnSheet(shape: DeviceTextShape, strokes: readonly NativeStroke[]) {
    const scale = sheetScaleOverText(shape, strokes)
    return scale !== undefined && scale <= 1
}

function text(input = 'Travel plans', style = 1) {
    return {
        x: -300 * RM_SCALE, y: 100 * RM_SCALE, opacity: 1, rotation: 0, meta: {},
        props: {
            w: 600 * RM_SCALE,
            richText: paragraphsToRichText([{ style, startId: crdtId(0, 0),
                spans: [{ text: input, bold: false, italic: false }] }]),
        },
    } as DeviceTextShape
}

function stroke(tool: Pen, color: PenColor, from: number, to = from, width = 40): NativeStroke {
    return { line: { kind: 'line', color, tool, startingLength: 0, thicknessScale: 1,
        timestamp: END_MARKER, moveId: null, points: [from, to].map((y, i) => ({
            x: -290 + i * 60, y, width, speed: 20, pressure: 220, direction: 0,
        })) } }
}

const blue = stroke(Pen.FINELINER_2, PenColor.BLUE, 20)
const dark = stroke(Pen.FINELINER_1, PenColor.BLACK, 300)
const mark = stroke(PaperProPen.PENCIL_2, PenColor.BLUE, 125)
test('keep a mixed foreground above and below ink attached to a checked paragraph', () => {
    for (const style of [1, 6, 7, 10]) {
        expect(canPaintOnSheet(text('Travel plans', style), [blue, mark, dark])).toBe(true)
        expect(canPaintOnSheet(text('Travel plans', style), [dark, mark, blue])).toBe(true)
    }
})

test('keep the original backdrop for white copies, blending and wide nibs crossing a text row', () => {
    for (const s of [
        stroke(PaperProPen.PENCIL_2, PenColor.WHITE, 125),
        stroke(Pen.FINELINER_2, PenColor.BLUE, 5, 220),
        stroke(Pen.SHADER, PenColor.GRAY, 125),
        stroke(Pen.HIGHLIGHTER_2, PenColor.YELLOW, 90, 200),
        stroke(Pen.FINELINER_2, PenColor.BLACK, 80, 80, 240),
    ]) {
        expect(canPaintOnSheet(text(), [mark, s, dark])).toBe(false)
        expect(canPaintOnSheet(text(), [dark, s, mark])).toBe(false)
    }
})

test('text reflow, placement and opacity change eligibility', () => {
    const nearby = stroke(Pen.FINELINER_2, PenColor.RED, 220)
    const shape = text()
    expect(canPaintOnSheet(shape, [nearby])).toBe(true)
    expect(canPaintOnSheet({ ...shape, y: shape.y + 100 * RM_SCALE }, [nearby])).toBe(false)
    expect(canPaintOnSheet(text('Long paragraph '.repeat(40)), [nearby])).toBe(false)
    expect(canPaintOnSheet({ ...shape, rotation: Math.PI }, [nearby])).toBe(false)
    expect(canPaintOnSheet({ ...shape, opacity: .5 }, [nearby])).toBe(false)
})

test('zooming out can bring two separated edges into the same pixel', () => {
    const near = stroke(Pen.FINELINER_2, PenColor.BLUE, 90)
    expect(sheetScaleOverText(text(), [near])).toBe(2 / 5)
    expect(sheetScaleOverText(text(), [mark])).toBe(0)
})
