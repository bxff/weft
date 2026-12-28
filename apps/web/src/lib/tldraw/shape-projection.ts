import {
    toRichText, getDisplayValues, Mat, type Editor, type Geometry2d,
    type TLRichText, type TLShape,
} from 'tldraw'
import { Pen } from '@weft/rm-format'
import {
    mapToRmSpace, projectFreehand,
    polylineToPoints, RM_SCALE, textToGlyphParts, tldrawWidthToRmWidth,
    type GlyphPart, type InkStroke, type ShapeTransform,
} from '@weft/rm-ink'
import type { ProjectionFontLoader, ProjectionFamily, ProjectionFontKey } from './projection-fonts'
import { textFromNode, canonicalRichText } from './richtext-plain'
import { measureRichProjection, richProjection } from './richtext-projection'
import { flatInk, highlightColor, inlineHighlight, paintLabel, strokeColor } from './native-paint'
import { shapeFill } from './shape-fill'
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
            case 'draw':
            case 'highlight': {
                const toRm = this.pageMapper()
                const projected = projectFreehand(shape, toRm)
                if (!projected) return null
                const { ink, width, tap, contour } = projected
                if (shape.type === 'highlight') {
                    ink.argb = highlightColor(ink.color)
                    return [{ partKey: 'whole', strokes: [ink] }]
                }
                const { fill, dash, scale = 1 } = shape.props
                const parts = contour.length ? shapeFill([contour], fill, ink.color, scale, toRm, 'nonzero') : []
                if (dash === 'none') return parts
                ink.argb = strokeColor(ink.color)
                if (!tap && (dash === 'dashed' || dash === 'dotted')) {
                    const runs = splitDashRun(ink.points, width / RM_SCALE, (dash === 'dotted' ? 0.1 : 2 * width) / RM_SCALE,
                        width * 2 / RM_SCALE, 0, dash === 'dotted')
                    runs.forEach((run, i) => parts.push({
                        partKey: 'contour:' + i,
                        strokes: [{ ...ink, points: polylineToPoints(run.points, { width: tldrawWidthToRmWidth(run.width * RM_SCALE) }) }],
                    }))
                } else parts.push({ partKey: 'whole', strokes: [ink] })
                return parts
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
                const color = colorOf(shape)
                const scale = shape.props.scale ?? 1
                const toRm = this.pageMapper()
                const paint = flatInk(color)
                const toInk = (run: PathRun): InkStroke => ({
                    points: polylineToPoints(run.points.map(toRm), { width: tldrawWidthToRmWidth(run.width) }), ...paint,
                })
                const dash = 'dash' in shape.props ? shape.props.dash : 'solid'
                const fill = 'fill' in shape.props ? shape.props.fill : 'none'
                const arrow = shape.type === 'arrow' ? arrowRuns(shape, width, geometry, this.source.editor) : undefined
                // An invalid arrow hides its label too. It has no label box
                // to measure, so retrying would leave old native ink forever.
                if (shape.type === 'arrow' && !arrow) return []
                const body = shape.type === 'note' ? [] : arrow?.body ?? geometryRuns(geometry, dash, width, shape.id, false)
                const heads = arrow?.heads.map(toInk) ?? []
                const closed = arrow?.heads.filter(head => head.points.length >= 4) ?? []
                let rendered = body.map(toInk)
                for (const head of closed) rendered = maskConvex(rendered, head.points.map(toRm))
                const parts = shape.type === 'note' || (shape.type === 'geo' && fill !== 'none')
                    ? shapeFill(geometryRuns(geometry, dash, width, shape.id, true).map(run => run.points),
                        shape.type === 'note' ? 'note' : fill, color, scale, toRm)
                    : closed.flatMap(head => shapeFill([head.points], fill, color, scale, toRm))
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

    private projectTextExtras(
        measured: NonNullable<ReturnType<typeof measureRichProjection>>,
        font: NonNullable<ReturnType<ProjectionFontLoader['get']>>,
        fontSize: number,
        transform: ShapeTransform,
        color: string,
    ): GlyphPart[] {
        const extra: GlyphPart[] = measured.highlight.map(({ x, y, w, h }, i) => {
            // Native highlighter segments have flat caps at the stored ends.
            const mid = y + h / 2
            const points = mapToRmSpace([{ x, y: mid }, { x: x + w, y: mid }], transform)
            return { partKey: `highlight:${i}`, strokes: [{
                points: polylineToPoints(points, { width: tldrawWidthToRmWidth(h) }),
                color: 'yellow', pen: Pen.HIGHLIGHTER_2, argb: inlineHighlight,
            }] }
        })
        for (const { text, sourceIndex, x, baseline } of measured.markers) {
            const strokes = textToGlyphParts(font, { text, fontSize }, transform, color, {
                nib: 'fineliner', spans: [{ text, x, y: 0, w: 0, h: 0, baseline }],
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
        paintLabel(shape, parts)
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
        const parts = textToGlyphParts(font, { text, fontSize }, transform, color, { nib: 'fineliner', spans: measured.spans })
        parts.unshift(...this.projectTextExtras(measured, font, fontSize, transform, color))
        return parts
    }

}

function colorOf(shape: TLShape): string {
    return ((shape.props as { color?: string }).color ?? 'black') as string
}

// A new version prevents reuse of old geometry on the next content edit.
// Opening or replaying a page only restores its accepted projection.
const PROJECTION_VERSION: Record<string, number> = {
    text: 5,
    geo: 8,
    arrow: 8,
    line: 6,
    note: 8,
    draw: 6,
    highlight: 4,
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
        p, route,
        // Position rounds on the native grid, after transforming each
        // point. A small edit can cross that grid at any subpixel offset.
        m: [t.a, t.b, t.c, t.d, t.e, t.f],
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
