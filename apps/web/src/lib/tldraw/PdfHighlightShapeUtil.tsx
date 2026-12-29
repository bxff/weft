import { Rectangle2d, ShapeUtil, SVGContainer, T, type TLBaseShape, type TLPageId, type TLShapeId } from 'tldraw'
import type { GlyphRange, Rectangle } from '@weft/rm-format'
import { paperProHighlights } from './ink-ownership'
import { RM_SCALE } from '@weft/rm-ink'
import { viewerGlyphColor } from '@weft/rm-ink/paper-pro'

export type PdfHighlightShape = TLBaseShape<'pdf-highlight', {
    w: number; h: number; fill: string; rectangles: Rectangle[]
}>

declare module 'tldraw' {
    interface TLGlobalShapePropsMap {
        'pdf-highlight': PdfHighlightShape['props']
    }
}

export function drawableRect({ x, y, w, h }: Rectangle) {
    return w > 0 && h > 0 && Number.isFinite(x + w) && Number.isFinite(y + h)
}

// Glyph rectangles are already in the same scene coordinates as pen strokes.
// Keep the whole range in one paint slot. Never copy the selected text into
// editor records or derive replacement geometry from browser font metrics.
export function pdfHighlightRecord(
    id: TLShapeId, glyph: GlyphRange, argb: number | undefined, off: { dx: number; dy: number }, parentId: TLPageId,
) {
    const rects = glyph.rectangles.filter(drawableRect)
    if (!rects.length) return
    let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity
    for (const r of rects) {
        x = Math.min(x, r.x)
        y = Math.min(y, r.y)
        right = Math.max(right, r.x + r.w)
        bottom = Math.max(bottom, r.y + r.h)
    }
    const [r, g, b, a] = viewerGlyphColor(glyph.color, argb)
    return {
        id, parentId, type: 'pdf-highlight' as const, isLocked: true,
        x: (x + off.dx) * RM_SCALE, y: (y + off.dy) * RM_SCALE,
        meta: { weftReadOnlyNative: true, weftAnchorX: off.dx, weftAnchorY: off.dy },
        props: {
            w: (right - x) * RM_SCALE, h: (bottom - y) * RM_SCALE,
            fill: `rgba(${r},${g},${b},${a / 255})`,
            rectangles: rects.map(rect => ({
                x: (rect.x - x) * RM_SCALE, y: (rect.y - y) * RM_SCALE,
                w: rect.w * RM_SCALE, h: rect.h * RM_SCALE,
            })),
        },
    }
}

// Keep real bounds for culling while letting clicks pass through to the page.
class HighlightBounds extends Rectangle2d {
    override ignoreHit() { return true }
}

export class PdfHighlightShapeUtil extends ShapeUtil<PdfHighlightShape> {
    static override type = 'pdf-highlight' as const
    static override props = {
        w: T.number, h: T.number, fill: T.string,
        rectangles: T.arrayOf(T.object({ x: T.number, y: T.number, w: T.number, h: T.number })),
    }

    override getDefaultProps(): PdfHighlightShape['props'] {
        return { w: 1, h: 1, fill: 'transparent', rectangles: [] }
    }

    override canBind() { return false }
    override canSnap() { return false }
    override canTabTo() { return false }
    override canBeLaidOut() { return false }
    override canResize() { return false }
    override getIndicatorPath() { return undefined }

    override getGeometry({ props }: PdfHighlightShape) {
        return new HighlightBounds({ width: props.w, height: props.h, isFilled: true })
    }

    override component(shape: PdfHighlightShape) {
        if (paperProHighlights(this.editor).get()) return <></>
        return <SVGContainer className="weft-highlighter" style={{ pointerEvents: 'none' }}>
            {this.toSvg(shape)}
        </SVGContainer>
    }

    override toSvg({ props }: PdfHighlightShape) {
        return <g fill={props.fill} style={{ mixBlendMode: 'darken' }}>
            {props.rectangles.map(({ x, y, w, h }, i) => <rect key={i} x={x} y={y} width={w} height={h} />)}
        </g>
    }
}
