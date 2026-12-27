import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createShapeId, DEFAULT_THEME, ZERO_INDEX_KEY, type Editor, type TLDrawShape, type SvgExportContext } from 'tldraw'
import { Pen, PenColor, type Line } from '@weft/rm-format'
import { encodeRmPointData, lineToDrawShape } from '@weft/rm-ink'
import { RmDrawShapeUtil } from './RmDrawShapeUtil'

function sample(width = 52) {
    const id = createShapeId('sample')
    const line: Line = {
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 1, startingLength: 0,
        timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: [50, 100].map(x => ({ x, y: x - 20, speed: 2, direction: 0, width, pressure: 140 })),
    }
    const record = lineToDrawShape(id, line)!
    expect(record.opacity).toBe(1)
    return {
        ...record, id, type: 'draw', typeName: 'shape', props: { ...record.props, scaleX: 1, scaleY: 1 },
        meta: record.meta!, index: ZERO_INDEX_KEY, rotation: 0,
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

test('fallback highlighter uses the varying width profile and applies custom alpha once', () => {
    const util = new RmDrawShapeUtil({ getCurrentTheme: () => DEFAULT_THEME, getColorMode: () => 'light' } as Editor)
    const base = sample(1)
    const ink = { ...base, meta: {
        ...base.meta, rmTool: Pen.HIGHLIGHTER_2, rmBrush: 'highlighter', rmColor: 'highlight',
        rmPenColor: PenColor.HIGHLIGHT, rmArgb: 0x80000000,
        rmPointData: encodeRmPointData([1, 124].map(width => ({ width, pressure: 128, speed: 20, direction: 0 }))),
    } }
    const svg = renderToStaticMarkup(util.toSvg(ink, {} as SvgExportContext))
    expect(svg).toContain('weft-highlighter')
    expect(svg).toContain('fill="rgb(0,0,0)"')
    expect(svg).toContain('opacity:0.50196')
    expect(svg).not.toContain('0.392')
    const uniform = renderToStaticMarkup(util.toSvg({ ...ink, meta: { ...ink.meta, rmPointData: base.meta.rmPointData } }, {} as SvgExportContext))
    expect(uniform).not.toEqual(svg)
    expect(util.getGeometry(ink).bounds.w).toBeGreaterThan(util.getGeometry(base).bounds.w + 10)
})
