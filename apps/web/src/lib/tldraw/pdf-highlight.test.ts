import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createShapeId, ZERO_INDEX_KEY, type Editor, type TLPageId } from 'tldraw'
import { PenColor, type GlyphRange } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { readViewerInkArgb, viewerGlyphColor } from '@weft/rm-ink/paper-pro'
import { PdfHighlightShapeUtil, pdfHighlightRecord, type PdfHighlightShape } from './PdfHighlightShapeUtil'
import { weftRendererOptions } from './renderer-options'

const id = createShapeId('annotation')
const page = 'page:sheet' as TLPageId
const off = { dx: 11, dy: -12 }
const glyph: GlyphRange = {
    kind: 'glyphRange', color: PenColor.YELLOW, start: 0, length: 8, text: 'selected',
    rectangles: [{ x: 32, y: 42, w: 160.25, h: 24.5 }, { x: -20, y: 74, w: 32, h: 20 }],
}

test('a native PDF text range paints its stored rectangles together in one locked, click-through slot', () => {
    const initial = structuredClone(glyph)
    const record = pdfHighlightRecord(id, glyph, 0xff112233, off, page)!
    expect(record.parentId).toBe(page)
    expect(record.isLocked).toBe(true)
    expect(record.opacity).toBe(1)
    expect(record.meta.weftReadOnlyNative).toBe(true)
    expect(record.x).toBe(-9 * RM_SCALE)
    expect(record.y).toBe(30 * RM_SCALE)
    expect(record.props).toEqual({
        w: 212.25 * RM_SCALE, h: 52 * RM_SCALE, fill: 'rgba(255,237,117,1)',
        rectangles: [
            { x: 52 * RM_SCALE, y: 0, w: 160.25 * RM_SCALE, h: 24.5 * RM_SCALE },
            { x: 0, y: 32 * RM_SCALE, w: 32 * RM_SCALE, h: 20 * RM_SCALE },
        ],
    })
    expect(weftRendererOptions.shapeUtils).toContain(PdfHighlightShapeUtil)
    const util = new PdfHighlightShapeUtil({} as Editor)
    const shape: PdfHighlightShape = { ...record, typeName: 'shape', index: ZERO_INDEX_KEY, rotation: 0 }
    expect(util.getGeometry(shape).ignoreHit()).toBe(true)
    expect(util.canBind()).toBe(false)
    expect(util.canTabTo()).toBe(false)
    const svg = renderToStaticMarkup(util.component(shape))
    expect(svg.match(/<rect /g)).toHaveLength(2)
    expect(svg).toContain('weft-highlighter')
    expect(svg).toContain('mix-blend-mode:darken')
    expect(svg).toContain('fill="rgba(255,237,117,1)"')
    expect(JSON.stringify(record)).not.toContain(glyph.text)
    expect(glyph).toEqual(initial)
})

test('empty or invalid highlight geometry never creates a phantom rectangle', () => {
    const invalid = [{ x: 3, y: 4, w: 0, h: 1 }, { x: NaN, y: 4, w: 1, h: 1 }]
    const paint = (rectangles: GlyphRange['rectangles']) =>
        pdfHighlightRecord(id, { ...glyph, rectangles }, undefined, off, page)
    expect(paint([])).toBeUndefined()
    expect(paint(invalid)).toBeUndefined()
    expect(paint([...invalid, ...glyph.rectangles])).toEqual(paint(glyph.rectangles))
})

test('native glyph colors use tag 10 for custom ARGB and the highlighter palette for standard slots', () => {
    const extra = Uint8Array.of(0xa4, 0x01, 0x33, 0x22, 0x11, 0x80)
    expect(readViewerInkArgb(extra)).toBeUndefined()
    const argb = readViewerInkArgb(extra, 10)
    expect(viewerGlyphColor(PenColor.HIGHLIGHT, argb)).toEqual([17, 34, 51, 128])
    expect(viewerGlyphColor(PenColor.HIGHLIGHT)).toEqual([0, 0, 0, 255])
    expect(viewerGlyphColor(PenColor.BLACK, argb)).toEqual([255, 237, 117, 255])
    expect(viewerGlyphColor(PenColor.HIGHLIGHTER_BLUE)).toEqual([190, 234, 254, 255])
    expect(viewerGlyphColor(PenColor.HIGHLIGHTER_ORANGE)).toEqual([255, 195, 140, 255])
    expect(viewerGlyphColor(PenColor.HIGHLIGHTER_GRAY)).toEqual([199, 199, 198, 255])
})
