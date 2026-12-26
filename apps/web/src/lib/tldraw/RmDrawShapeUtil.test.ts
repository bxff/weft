import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createShapeId, ZERO_INDEX_KEY, type Editor, type TLDrawShape, type SvgExportContext } from 'tldraw'
import { Pen, PenColor, type Line } from '@weft/rm-format'
import { lineToDrawShape } from '@weft/rm-ink'
import { RmDrawShapeUtil } from './RmDrawShapeUtil'

function sample(width = 52) {
    const id = createShapeId('sample')
    const line: Line = {
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 1, startingLength: 0,
        timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: [50, 100].map(x => ({ x, y: x - 20, speed: 2, direction: 0, width, pressure: 140 })),
    }
    const record = lineToDrawShape(id, line)!
    return {
        ...record, id, type: 'draw', typeName: 'shape', props: { ...record.props, scaleX: 1, scaleY: 1 },
        meta: record.meta!, index: ZERO_INDEX_KEY, opacity: 1, rotation: 0,
    } as TLDrawShape
}

test('moving an anchor reuses the local stroke, restyling or resizing it redraws the export', () => {
    const util = new RmDrawShapeUtil({} as Editor)
    const base = sample()
    const paint = util.component(base)
    const svg = (shape: TLDrawShape) => renderToStaticMarkup(util.toSvg(shape, {} as SvgExportContext))
    const before = svg(base)
    const moved = { ...base, x: base.x + 12, meta: { ...base.meta, weftAnchorX: 30, weftAnchorY: 40 } }
    expect(util.component(moved)).toBe(paint)
    expect(svg(moved)).toBe(before)
    for (const meta of [{ rmBrush: 'marker' }, { rmColor: 'red' }, { rmPointData: sample(120).meta.rmPointData }]) {
        const changed = { ...moved, meta: { ...moved.meta, ...meta } }
        expect(util.component(changed)).not.toBe(paint)
        expect(svg(changed)).not.toBe(before)
    }
    const highlight = { ...moved, meta: { ...moved.meta, rmBrush: 'highlighter', rmColor: 'highlight', rmArgb: 0xff0066cc } }
    const blue = svg(highlight)
    expect(blue).not.toBe(before)
    expect(svg({ ...highlight, meta: { ...highlight.meta, rmArgb: 0xff2200ff } })).not.toBe(blue)
    expect(svg({ ...moved, props: { ...moved.props, scaleX: 1.5 } })).not.toBe(before)
    expect(svg(moved)).toBe(before)
})
