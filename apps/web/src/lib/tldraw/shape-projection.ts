import {
    toRichText, getDisplayValues, Mat, type Editor, type Geometry2d,
    type TLDrawShape, type TLRichText, type TLShape,
} from 'tldraw'
import { Pen } from '@weft/rm-format'
import {
    drawShapeToInk, fillContours, mapToRmSpace,
    polylineToPoints, RM_SCALE, textToGlyphParts, tldrawColorToPenColor, tldrawWidthToRmMarkerWidth,
    type GlyphPart, type InkStroke, type ShapeTransform,
} from '@weft/rm-ink'
import type { ProjectionFontLoader, ProjectionFamily, ProjectionFontKey } from './projection-fonts'
import { textFromNode, canonicalRichText } from './richtext-plain'
import { measureRichProjection, richProjection } from './richtext-projection'
import { maskConvex, maskLabel } from './label-mask'
import { arrowRuns, geometryRuns, splitDashRun, type PathRun } from './vector-path'

export const STROKE_SIZES: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }
export const RETRY_TEXT_PROJECTION = Symbol('retry-text-projection')

/** Both web edits and headless writes use the same native strokes, part
 * keys and revision. Only browser measurements require a mounted Editor. */
export class ShapeInkProjector {
    constructor(
        private readonly transform: Mat,
        private readonly geometry: () => Geometry2d,
        private readonly source: { editor: Editor; fonts: ProjectionFontLoader }
            | { editor?: undefined; label: (shape: TLShape, text: string) => { parts: GlyphPart[]; box?: { x: number; y: number; w: number; h: number } } },
    ) {}

    project(shape: TLShape): GlyphPart[] | null | typeof RETRY_TEXT_PROJECTION {
        switch (shape.type) {
            case 'draw': {
                const ink = drawShapeToInk(shape as TLDrawShape, colorOf(shape), this.pageMapper())
                if (!ink) return null
                const { isClosed, fill, dash } = (shape as TLDrawShape).props
                const sw = ((STROKE_SIZES[shape.props.size] ?? 3.5) + 1) * (shape.props.scale ?? 1)
                const rendered = dash === 'none' ? [] : ink.points.length > 1 && (dash === 'dashed' || dash === 'dotted')
                    ? splitDashRun(ink.points, sw / RM_SCALE, (dash === 'dotted' ? 0.1 : 2 * sw) / RM_SCALE,
                        sw * 2 / RM_SCALE, 0, dash === 'dotted').map(({ points, width }) => ({
                        points: polylineToPoints(points, { width: tldrawWidthToRmMarkerWidth(width * RM_SCALE) }),
                        color: ink.color,
                    }))
                    : [ink]
                const parts = isClosed ? this.fillParts(shape, [ink], fill) : []
                if (!rendered.length && !parts.length && dash !== 'none') return null
                rendered.forEach((stroke, i) => parts.push({
                    partKey: stroke === ink ? 'whole' : `contour:${i}`, strokes: [stroke],
                }))
                return parts
            }
            case 'highlight': {
                // A highlight IS ink — the tablet has a native highlighter. Same
                // freehand geometry as a draw stroke, but stamped with the
                // highlighter brush so it renders as a highlight on-device.
                const ink = drawShapeToInk(
                    shape as unknown as TLDrawShape,
                    colorOf(shape),
                    this.pageMapper(),
                )
                if (!ink) return null
                ink.pen = Pen.HIGHLIGHTER_2
                // A highlighter lays down a MUCH wider band than a pen at the
                // same size — the draw-shape width formula alone renders it
                // pen-thin on-device. Widen the band to read as a highlight.
                for (const p of ink.points) p.width = Math.round(p.width * 3.2)
                return [{ partKey: 'whole', strokes: [ink] }]
            }
            case 'text': {
                const text = extractPlainText(shape.props)
                if (!text.trim()) return null
                const parts = this.projectLabel(shape, text)
                if (!parts) return RETRY_TEXT_PROJECTION
                return parts
            }
            case 'geo':
            case 'arrow':
            case 'note':
            case 'line': {
                const geometry = this.geometry()
                const width = (STROKE_SIZES[shape.props.size] ?? 3.5) * (shape.props.scale ?? 1)
                const color = shape.type === 'note' ? tintColor(shape.type, colorOf(shape)) : colorOf(shape)
                const toRm = this.pageMapper()
                const toInk = (run: PathRun): InkStroke => ({
                    points: polylineToPoints(run.points.map(toRm), { width: tldrawWidthToRmMarkerWidth(run.width) }), color,
                })
                const dash = 'dash' in shape.props ? shape.props.dash : 'solid'
                const fill = 'fill' in shape.props ? shape.props.fill : 'none'
                const arrow = shape.type === 'arrow' ? arrowRuns(shape, width, geometry, this.source.editor) : undefined
                // An invalid arrow hides its label too. It has no label box
                // to measure, so retrying would leave old native ink forever.
                if (shape.type === 'arrow' && !arrow) return []
                const body = arrow?.body ?? geometryRuns(geometry, dash, width, shape.id, false)
                const heads = arrow?.heads.map(toInk) ?? []
                const closed = heads.filter(h => h.points.length >= 4)
                let rendered = body.map(toInk)
                for (const head of closed) rendered = maskConvex(rendered, head.points)
                const parts = shape.type === 'note' ? this.fillParts(shape, rendered, 'tint')
                    : shape.type === 'geo' && fill !== 'none'
                        ? this.fillParts(shape, geometryRuns(geometry, dash, width, shape.id, true).map(toInk), fill)
                        : closed.flatMap(head => this.fillParts(shape, [head], fill))
                            .map((part, i) => ({ ...part, partKey: 'fill:' + i }))
                const label = extractPlainText(shape.props as { richText?: unknown; text?: string })
                if (shape.type === 'arrow' && label.trim()) {
                    const box = !this.source.editor ? this.source.label(shape, label).box : 'children' in geometry
                        ? (geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[]).find(c => c.isLabel)?.bounds
                        : undefined
                    if (box) rendered = maskLabel(rendered, this.transform, box, 3.5 * shape.props.scale)
                }
                rendered.push(...heads)
                rendered.forEach((stroke, i) => parts.push({ partKey: `contour:${i}`, strokes: [stroke] }))
                if (label.trim()) {
                    const labelParts = this.projectLabel(shape, label)
                    if (!labelParts) return RETRY_TEXT_PROJECTION
                    parts.push(...labelParts)
                }
                // An invisible shape still owns its editable record and
                // must retire any ink from its previous style.
                return parts
            }
            default:
                return null
        }
    }

    /** Shape-LOCAL point -> RM page coords, composing the shape's full PAGE
     *  transform (group/frame parents, ancestor + own rotation). raw shape.x/y
     *  are parent-local for a nested child and place ink at the wrong spot —
     *  every shape type must map through this, as geo/arrow/line do. */
    private pageMapper(): (p: { x: number; y: number }) => { x: number; y: number } {
        const t = this.transform
        return (p) => {
            const pg = t.applyToPoint(p)
            return { x: pg.x / RM_SCALE, y: pg.y / RM_SCALE }
        }
    }

    // Native pages have no vector fill. Use denser ink for solid fills
    // and a light hatch behind labels so text remains legible on e-ink.
    private fillParts(shape: TLShape, body: InkStroke[], fill?: string): GlyphPart[] {
        if (!body.length || !fill || fill === 'none') return []
        const props = shape.props as { size?: string; scale?: number }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        if (fill === 'pattern') {
            // Thin diagonal lines, clipped to the contour with even/odd
            // holes. Split scanlines so no connector crosses a hatch gap.
            const t = this.transform
            const angle = Math.atan2(t.b, t.a) - Math.PI / 4
            const c = Math.cos(angle), s = Math.sin(angle)
            const contours = body.map(stroke => stroke.points.map(({ x, y }) =>
                ({ x: c * x + s * y, y: c * y - s * x })))
            const size = Math.max(0.5, props.scale ?? 1)
            const pitch = 8 * Math.SQRT1_2 * size / RM_SCALE
            const width = tldrawWidthToRmMarkerWidth(1.15 * size)
            const color = colorOf(shape)
            const parts: GlyphPart[] = []
            for (const line of fillContours(contours, pitch)) {
                for (let i = 0; i + 1 < line.length; i += 2) {
                    const a = line[i]!, b = line[i + 1]!
                    const inset = Math.sign(b.x - a.x) * Math.min(size / RM_SCALE, Math.abs(b.x - a.x) / 3)
                    const ends = [a.x + inset, b.x - inset].map(x => ({ x: c * x - s * a.y, y: s * x + c * a.y }))
                    parts.push({ partKey: 'fill:' + parts.length, strokes: [{ color, points: polylineToPoints(ends, { width }) }] })
                }
            }
            return parts
        }
        // A narrow shape may be entirely smaller than its selected outline
        // width. Work in local axes so rotating it cannot change the fit.
        const inverse = Mat.Inverse(this.transform)
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
        const contours = body.map(stroke => stroke.points.map(({ x, y }) => {
            const p = Mat.applyToPoint(inverse, { x: x * RM_SCALE, y: y * RM_SCALE })
            x0 = Math.min(x0, p.x)
            x1 = Math.max(x1, p.x)
            y0 = Math.min(y0, p.y)
            y1 = Math.max(y1, p.y)
            return p
        }))
        const extent = Math.min(x1 - x0, y1 - y0)
        if (!(extent > 0)) return []
        const brush = Math.max(RM_SCALE / 4, Math.min(sw, extent / 2))
        const width = tldrawWidthToRmMarkerWidth(brush)
        const pitch = brush * 0.9
        const toRm = this.pageMapper()
        const color = fill === 'semi' ? 'white'
            : fill === 'tint' || fill === 'solid'
              ? labelBacking(shape.type, shape.props) ?? tintColor(shape.type, colorOf(shape))
              : colorOf(shape)
        return fillContours(contours, pitch).map((line, i) => ({
            partKey: `fill:${i}`,
            strokes: [{ points: polylineToPoints(line.map(toRm), { width }), color }],
        }))
    }

    private projectTextExtras(
        measured: NonNullable<ReturnType<typeof measureRichProjection>>,
        font: NonNullable<ReturnType<ProjectionFontLoader['get']>>,
        fontSize: number,
        transform: ShapeTransform,
        color: string,
    ): GlyphPart[] {
        const extra: GlyphPart[] = measured.highlight.map(({ x, y, w, h }, i) => {
            // A native yellow mark is transparent over ink and can survive
            // separate stroke reuse. Inset ends to account for the round caps.
            const thickness = Math.min(h * 0.82, w)
            const mid = y + h / 2
            const points = mapToRmSpace([
                { x: x + thickness / 2, y: mid },
                { x: x + w - thickness / 2 + 0.01, y: mid },
            ], transform)
            return { partKey: `highlight:${i}`, strokes: [{
                points: polylineToPoints(points, { width: tldrawWidthToRmMarkerWidth(thickness) }),
                color: 'yellow', pen: Pen.HIGHLIGHTER_2,
            }] }
        })
        for (const { text, sourceIndex, x, baseline } of measured.markers) {
            const strokes = textToGlyphParts(font, { text, fontSize }, transform, color, {
                spans: [{ text, x, y: 0, w: 0, h: 0, baseline }],
            }).flatMap((part) => part.strokes)
            if (strokes.length) extra.push({ partKey: `marker:${sourceIndex}`, strokes })
        }
        return extra
    }

    /** Measure the SDK's actual rich HTML for plain as well as styled text.
     * The box for an arrow label follows its handle, not the shaft bounds.
     * Geo and note content wraps in the padded body, not its hit target. */
    private projectLabel(shape: TLShape, text: string): GlyphPart[] | null {
        const parts = this.source.editor
            ? this.browserLabel(shape, text, this.source.editor, this.source.fonts)
            : this.source.label(shape, text).parts
        if (!parts) return null
        // A failed face or incomplete measurement must not replace a complete
        // label with just the few strokes the browser happened to produce.
        const covered = new Set<number>()
        for (const part of parts) {
            if (!part.partKey.startsWith('glyph:')) continue
            const start = Number(part.partKey.slice('glyph:'.length))
            for (let j = 0; j < (part.sourceLength ?? 1); j++) covered.add(start + j)
        }
        if ([...text].some((ch, i) => !/[\s\p{Default_Ignorable_Code_Point}]/u.test(ch) && !covered.has(i))) {
            return null
        }
        return shape.type === 'text' ? parts : parts.map(part => ({ ...part, partKey: 'label:' + part.partKey }))
    }

    private browserLabel(shape: TLShape, text: string, editor: Editor, fonts: ProjectionFontLoader): GlyphPart[] | null {
        const family = projectionFamily(shape)
        const font = fonts.get(family)
        if (!font) return null
        const rich = shapeRichText(shape) ?? toRichText(text)
        const scale = (shape.props as { scale?: number }).scale ?? 1
        const util = editor.getShapeUtil(shape)
        const geometry = util.getGeometry(shape)
        const options = util.options as Parameters<typeof getDisplayValues>[0]['options']
        const display = getDisplayValues({ editor, options }, shape) as {
            fontSize: number; lineHeight: number
            labelFontSize: number; labelLineHeight: number; labelPadding: number
            labelHorizontalAlign?: string; labelVerticalAlign?: string
        }
        const plain = shape.type === 'text'
        const baseSize = plain ? display.fontSize : display.labelFontSize *
            (shape.type === 'note' ? shape.props.fontSizeAdjustment ?? 1 : 1)
        const lineHeight = plain ? display.lineHeight : display.labelLineHeight
        const align = plain ? shape.props.textAlign : display.labelHorizontalAlign ?? 'center'
        const pad = plain ? 0 : display.labelPadding * scale
        const children = 'children' in geometry
            ? geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[] : []
        const box = shape.type === 'arrow' ? children.find(child => child.isLabel)?.bounds
            : shape.type === 'note' ? children[0]?.bounds
              : shape.type === 'geo' ? { x: 0, y: 0, w: shape.props.w, h: shape.props.h + shape.props.growY }
                : geometry.bounds
        if (!box) return null
        const available = Math.max(1, (box.w - 2 * pad) / scale)
        const width = plain || shape.type === 'arrow' ? Math.ceil(available) : available
        const measured = measureRichProjection(editor, fonts, rich, {
            family, fontSize: baseSize, scale, width, align, lineHeight,
        })
        if (!measured) return null
        const x = box.x + pad
        const y = plain ? box.y : display.labelVerticalAlign === 'start' ? box.y + pad
            : display.labelVerticalAlign === 'end' ? box.y + box.h - pad - measured.height
              : box.y + (box.h - measured.height) / 2
        const t = this.transform
        const transform: ShapeTransform = {
            x: shape.x, y: shape.y, rotation: shape.rotation,
            m: [t.a, t.b, t.c, t.d, t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f],
        }
        const fontSize = baseSize * scale
        const color = (shape.props as { labelColor?: string }).labelColor ?? colorOf(shape)
        const parts = textToGlyphParts(font, { text, fontSize }, transform, color, { spans: measured.spans })
        parts.unshift(...this.projectTextExtras(measured, font, fontSize, transform, color))
        return parts
    }

}

function colorOf(shape: TLShape): string {
    return ((shape.props as { color?: string }).color ?? 'black') as string
}

// Native pages have a fixed palette. Keep the SDK's translucent backgrounds
// distinct from their outlines and the ink that labels them.
function tintColor(type: TLShape['type'], color: string) {
    if (color === 'black') return type === 'note' ? 'yellow' : 'grey'
    if (color === 'red' || color === 'orange') return 'light-red'
    if (color === 'green' || color === 'blue') return 'light-' + color
    return color
}

// SDK notes and translucent solid fills can share a native pen with a
// visibly distinct label. Use a neutral backing only for these collisions.
// Keep the outline, label, and explicit opaque fills in their authored colors.
function labelBacking(type: TLShape['type'], saved: object) {
    const props = saved as { color?: string; labelColor?: string; fill?: string; richText?: unknown; text?: string }
    if (type !== 'note' && !(type === 'geo' && props.fill === 'solid')) return
    const label = props.labelColor
    if (!label || (type === 'note' && label === 'white')) return
    const tint = tintColor(type, props.color ?? 'black')
    if (tldrawColorToPenColor(label) !== tldrawColorToPenColor(tint) || !extractPlainText(props).trim()) return
    return label === 'white' || label === 'yellow' ? 'grey' : 'white'
}

// A new version prevents reuse of old geometry on the next content edit.
// Opening or replaying a page only restores its accepted projection.
const PROJECTION_VERSION: Record<string, number> = {
    text: 4,
    geo: 7,
    arrow: 7,
    line: 5,
    note: 7,
    draw: 5,
    highlight: 2,
}

export function projectionRevision(type: TLShape['type'], t: Mat, saved: object, route?: unknown): string {
    // Ignore equivalent TipTap default attrs so hydration does not reproject glyphs.
    const props = saved as { richText?: unknown }
    const p =
        props && props.richText !== undefined
            ? { ...props, richText: canonicalRichText(props.richText) }
            : saved
    const json = JSON.stringify({
        v: PROJECTION_VERSION[type] ?? 1,
        // Keep unrelated projection revisions byte-for-byte compatible.
        backing: labelBacking(type, saved),
        p, route,
        m: [t.a, t.b, t.c, t.d, Math.round(t.e * 100), Math.round(t.f * 100)],
    })
    let hash = 0x811c9dc5
    for (let i = 0; i < json.length; i++) {
        hash ^= json.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16)
}

export function projectionFamily(shape?: TLShape): ProjectionFamily {
    const family = (shape?.props as { font?: string } | undefined)?.font
    return family === 'sans' || family === 'serif' || family === 'mono' ? family : 'draw'
}

function needsProjectionFont(shape?: TLShape): boolean {
    if (!shape) return false
    if (shape.type === 'text') return true
    return (shape.type === 'geo' || shape.type === 'arrow' || shape.type === 'line' || shape.type === 'note') &&
        !!extractPlainText(shape.props as { richText?: unknown; text?: string }).trim()
}

function shapeRichText(shape: TLShape): TLRichText | undefined {
    const value = (shape.props as { richText?: unknown }).richText
    try {
        const rich = typeof value === 'string' ? JSON.parse(value) : value
        return rich?.type === 'doc' && Array.isArray(rich.content) ? rich as TLRichText : undefined
    } catch {
        return undefined
    }
}

export function projectionKeys(shape: TLShape): Iterable<ProjectionFontKey> {
    if (!needsProjectionFont(shape)) return []
    const family = projectionFamily(shape)
    const rich = shapeRichText(shape)
    return rich ? richProjection(rich, family).fonts : [family]
}

export function extractPlainText(props: { richText?: unknown; text?: string }): string {
    if (props.richText) {
        try {
            const root =
                typeof props.richText === 'string' ? JSON.parse(props.richText) : props.richText
            return textFromNode(root)
        } catch {
            // fall through
        }
    }
    return props.text ?? ''
}
