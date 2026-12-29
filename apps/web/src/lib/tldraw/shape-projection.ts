import {
    toRichText, getDisplayValues, isShapeId, Mat, type Editor, type Geometry2d,
    type TLRichText, type TLShape,
} from 'tldraw'
import { Pen } from '@weft/rm-format'
import {
    mapToRmSpace, projectFreehand,
    polylineToPoints, RM_SCALE, speedU16, textToGlyphParts, tldrawWidthToRmWidth,
    type GlyphPart, type InkStroke, type ShapeTransform,
} from '@weft/rm-ink'
import type { ProjectionFontLoader, ProjectionFamily, ProjectionFontKey } from './projection-fonts'
import { textFromNode, canonicalRichText } from './richtext-plain'
import { measureRichProjection, richProjection } from './richtext-projection'
import { flatInk, highlightColor, inlineHighlight, paintLabel, strokeColor } from './native-paint'
import { rememberPatternEdges } from './pattern-capacity'
import { fillWidth, shapeFill } from './shape-fill'
import { clipGeoLabel, maskConvex, maskLabel } from './label-mask'
import { arrowRuns, geometryRuns, splitDashRun, type PathRun } from './vector-path'

export const STROKE_SIZES: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }
export const RETRY_TEXT_PROJECTION = Symbol('retry-text-projection')
export const legacyProjections = ['stripes', 'separate', 'scanlines', true, 'v10', 'v11', 'v12', 'v13', 'v15'] as const
type LegacyProjection = false | typeof legacyProjections[number]

// Each writer can still reproduce the immediately preceding geometry.
// Use the same choices for drawing and for computing the revision key.
export function projectionMode(revision: LegacyProjection = false) {
    const hatches = !revision
    const solids = hatches || revision === 'stripes'
    const letters = solids || revision === 'separate'
    return { hatches, solids, letters, previous: letters || revision === 'scanlines' ? false : revision } as const
}

/** Both web edits and headless writes use the same native strokes, part
 * keys and revision. Only browser measurements require a mounted Editor. */
export class ShapeInkProjector {
    // Group transforms contain only rotation and translation. Reconstructing
    // them after reload can perturb a half-step speed. Measure the original
    // segments before composing the page pose, while retaining page directions.
    static usesLocalSpeed(shape: TLShape, editor?: Editor) {
        return (shape.type === 'geo' || shape.type === 'line') && isShapeId(shape.parentId) &&
            editor?.getShape(shape.parentId)?.type === 'group'
    }

    constructor(
        private readonly transform: Mat,
        private readonly geometry: () => Geometry2d,
        private readonly source: { editor: Editor; fonts: ProjectionFontLoader }
            | { editor?: undefined; legacyProjection?: LegacyProjection; label: (shape: TLShape, text: string) => { parts: GlyphPart[]; box?: { x: number; y: number; w: number; h: number } } },
    ) {}

    project(shape: TLShape): GlyphPart[] | null | typeof RETRY_TEXT_PROJECTION {
        const revision = !this.source.editor && this.source.legacyProjection
        const { previous, hatches, solids } = projectionMode(revision)
        let edgeStart: number | undefined
        const join = {
            solids: solids && mayJoinPasses(shape.type, shape.props), hatches,
            ...(hatches && edgePattern(shape.type, shape.props) && { edges: (start: number) => { edgeStart = start } }),
        }
        const legacy = previous === true || previous === 'v10' ? 'legacy' : undefined
        switch (shape.type) {
            case 'draw':
            case 'highlight': {
                const toRm = this.pageMapper()
                const projected = projectFreehand(shape, toRm, !!previous)
                if (!projected) {
                    if (!shape.props.isComplete) return null
                    // A blank pressure path has no visible contour. Retire
                    // its previous strokes while preserving the SDK record.
                    if (shape.type === 'draw' && shape.props.segments.every(s => s.path === '') &&
                        (shape.props.dash === 'draw' || shape.props.dash === 'none')) return []
                    throw RangeError('This stroke has unreadable points. Undo or remove it before saving.')
                }
                const { ink, width, tap, contour } = projected
                if (shape.type === 'highlight') {
                    ink.argb = highlightColor(ink.color)
                    return [{ partKey: 'whole', strokes: [ink] }]
                }
                const { fill, dash, scale = 1 } = shape.props
                const parts = contour.length ? shapeFill([contour], fill, ink.color, scale, toRm, 'nonzero', legacy, false, join) : []
                if (dash === 'none') return parts
                ink.argb = strokeColor(ink.color)
                if (!tap && (dash === 'dashed' || dash === 'dotted')) {
                    const dot = dash === 'dotted'
                    const runs = splitDashRun(ink.points, width / RM_SCALE, (dot ? 0.1 * projected.dotScale : 2 * width) / RM_SCALE,
                        width * 2 * projected.dotScale / RM_SCALE, 0, dot)
                    runs.forEach((run, i) => parts.push({
                        partKey: 'contour:' + i,
                        strokes: [{ ...ink, points: polylineToPoints(run.points, { width: tldrawWidthToRmWidth(run.width * RM_SCALE) }) }],
                    }))
                } else parts.push({ partKey: 'whole', strokes: [ink] })
                return parts
            }
            case 'text': {
                const text = extractPlainText(shape.props)
                if (!needsLabel(shape, text)) return this.source.editor ? [] : null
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
                const localLength = ShapeInkProjector.usesLocalSpeed(shape, this.source.editor)
                const toInk = (run: PathRun): InkStroke => {
                    const points = polylineToPoints(run.points.map(toRm), { width: tldrawWidthToRmWidth(run.width) })
                    if (localLength) for (let i = 1; i < points.length; i++) {
                        const a = run.points[i - 1]!, b = run.points[i]!
                        points[i]!.speed = speedU16(Math.hypot(b.x - a.x, b.y - a.y) / RM_SCALE)
                    }
                    return { points, ...paint }
                }
                const dash = 'dash' in shape.props ? shape.props.dash : 'solid'
                const fill = 'fill' in shape.props ? shape.props.fill : 'none'
                const arrow = shape.type === 'arrow' ? arrowRuns(shape, width, geometry, this.source.editor) : undefined
                // An invalid arrow hides its label too. It has no label box
                // to measure, so retrying would leave old native ink forever.
                if (shape.type === 'arrow' && !arrow) return []
                const body = shape.type === 'note' ? [] : arrow?.body ?? geometryRuns(geometry, dash, width, shape.id, false,
                    !previous && shape.type === 'geo' && shape.props.geo === 'check-box')
                const heads = arrow?.heads.map(toInk) ?? []
                const closed = arrow?.heads.filter(head => head.closed) ?? []
                let rendered = body.map(toInk)
                for (const head of closed) rendered = maskConvex(rendered, head.points.map(toRm))
                const parts = shape.type === 'note' || (shape.type === 'geo' && fill !== 'none')
                    ? shapeFill(geometryRuns(geometry, dash, width, shape.id, true).map(run => run.points),
                        shape.type === 'note' ? 'note' : fill, color, scale, toRm, 'evenodd',
                        (!previous || previous === 'v12') && narrowFill(shape.type, shape.props) ? 'narrow' :
                            legacy ?? fillGridAxis(shape.type, this.transform, shape.props),
                        (!previous || previous === 'v15') && narrowPattern(shape.type, shape.props), join)
                    : closed.flatMap(head => shapeFill([head.points], fill, color, scale, toRm, 'evenodd',
                        !previous && smallPatternHead(shape.type, shape.props) ? { headWidth: width } : legacy, false, join))
                        .map((part, i) => ({ ...part, partKey: 'fill:' + i }))
                const edgeEnd = parts.length
                const label = extractPlainText(shape.props as { richText?: unknown; text?: string })
                const showLabel = needsLabel(shape, label)
                if (shape.type === 'arrow' && (showLabel || hasLabelContent(shapeRichText(shape)))) {
                    const box = !this.source.editor ? this.source.label(shape, label).box : 'children' in geometry
                        ? (geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[]).find(c => c.isLabel)?.bounds
                        : undefined
                    if (box) rendered = maskLabel(rendered, this.transform, box, 3.5 * shape.props.scale,
                        previous === true || previous === 'v11')
                }
                rendered.push(...heads)
                rendered.forEach((stroke, i) => parts.push({ partKey: `contour:${i}`, strokes: [stroke] }))
                if (showLabel) {
                    const labelParts = this.projectLabel(shape, label)
                    if (!labelParts) return RETRY_TEXT_PROJECTION
                    parts.push(...labelParts)
                }
                if (edgeStart !== undefined) {
                    const revision = projectionRevision(shape.type, this.transform, shape.props,
                        localLength ? 'group' : undefined, 'stripes')
                    rememberPatternEdges(parts, { start: edgeStart, end: edgeEnd, priorRevision: revision })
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
        fontSize: number,
        transform: ShapeTransform,
        color: string,
    ) {
        const ticks: GlyphPart[] = []
        const extra: GlyphPart[] = measured.highlight.map(({ x, y, w, h }, i) => {
            // Native highlighter segments have flat caps at the stored ends.
            const mid = y + h / 2
            const points = mapToRmSpace([{ x, y: mid }, { x: x + w, y: mid }], transform)
            return { partKey: `highlight:${i}`, strokes: [{
                points: polylineToPoints(points, { width: tldrawWidthToRmWidth(h) }),
                color: 'yellow', pen: Pen.HIGHLIGHTER_2, argb: inlineHighlight,
            }] }
        })
        for (const marker of measured.markers) {
            const { sourceIndex } = marker
            if ('paths' in marker) {
                const strokes = marker.paths.map(({ points, width }) => ({
                    color, points: polylineToPoints(mapToRmSpace(points, transform), { width: tldrawWidthToRmWidth(width) }),
                }))
                if (marker.tick) ticks.push({ partKey: `tick:${sourceIndex}`, strokes })
                else extra.push({ partKey: `marker:${sourceIndex}`, strokes })
                continue
            }
            const { text, x, baseline, font } = marker
            const strokes = textToGlyphParts(font, { text, fontSize }, transform, color, {
                nib: 'fineliner', spans: [{ text, x, y: 0, w: 0, h: 0, baseline }],
            }).flatMap((part) => part.strokes)
            if (strokes.length) extra.push({ partKey: `marker:${sourceIndex}`, strokes })
        }
        return { extra, ticks }
    }

    /** Measure the SDK's actual rich HTML for plain as well as styled text.
     * The box for an arrow label follows its handle, not the shaft bounds.
     * Geo and note content wraps in the padded body, not its hit target. */
    private projectLabel(shape: TLShape, text: string): GlyphPart[] | null {
        let parts = this.source.editor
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
        // Verify glyph coverage before removing content the SDK crops.
        if (shape.type === 'geo') {
            const { w, h, growY = 0 } = shape.props
            parts = parts.map(part => {
                const strokes = clipGeoLabel(part.strokes, this.transform, w, h + growY)
                // The CLI uses font advances without the browser's fit and
                // grow pass. Never publish a partial or missing glyph there.
                if (!this.source.editor && (strokes.length !== part.strokes.length ||
                    strokes.some((stroke, i) => stroke !== part.strokes[i]))) {
                    throw new RangeError('The label would be clipped. Enlarge the shape or use the browser.')
                }
                return { ...part, strokes }
            }).filter(p => p.strokes.length > 0)
        }
        return shape.type === 'text' ? parts : parts.map(part => ({ ...part, partKey: 'label:' + part.partKey }))
    }

    private browserLabel(shape: TLShape, text: string, editor: Editor, fonts: ProjectionFontLoader): GlyphPart[] | null {
        const layout = measureBrowserLabel(editor, fonts, shape, text)
        if (!layout) return null
        const { x, y, font, fontSize, measured, box } = layout
        const t = this.transform
        const transform: ShapeTransform = {
            x: shape.x, y: shape.y, rotation: shape.rotation,
            m: [t.a, t.b, t.c, t.d, t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f],
        }
        const color = (shape.props as { labelColor?: string }).labelColor ?? colorOf(shape)
        const parts = textToGlyphParts(font, { text, fontSize }, transform, color, { nib: 'fineliner', spans: measured.spans })
        // Clip the actual highlight rectangle before reducing it to a broad
        // line. Its center can fall outside a geo while one edge is visible.
        if (shape.type === 'geo') {
            measured.highlight = measured.highlight.flatMap(rect => {
                const left = Math.max(rect.x, -x), top = Math.max(rect.y, -y)
                const w = Math.min(rect.x + rect.w, box.w - x) - left
                const h = Math.min(rect.y + rect.h, box.h - y) - top
                return w > 0 && h > 0 ? [{ x: left, y: top, w, h }] : []
            })
        }
        const { extra, ticks } = this.projectTextExtras(measured, fontSize, transform, color)
        parts.unshift(...extra)
        // Only an unchanged prefix can reuse its native IDs. Keep the checks
        // at the paint frontier so a toggle doesn't replace the label text.
        parts.push(...ticks)
        return parts
    }

}

/** Return the layout used for native projection, in shape-local units.
 * It also works when the shape is outside the viewport and has no DOM. */
export function measureBrowserLabel(editor: Editor, fonts: ProjectionFontLoader, shape: TLShape, text: string) {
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
        checkboxStyle?: Record<string, string>; labelCheckboxStyle?: Record<string, string>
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
        family, fontSize: baseSize, scale, width, align, lineHeight, fitContent: !plain,
        checkboxStyle: plain ? display.checkboxStyle : display.labelCheckboxStyle,
    })
    if (!measured) return null
    // The SDK centers the rounded-up text width on the arrow handle.
    const x = box.x + pad + (shape.type === 'arrow' ? (available - width) * scale / 2 : 0)
    const y = plain ? box.y : display.labelVerticalAlign === 'start' ? box.y + pad
        : display.labelVerticalAlign === 'end' ? box.y + box.h - pad - measured.height
          : box.y + (box.h - measured.height) / 2
    return { x, y, box, font, fontSize: baseSize * scale, measured }
}

function colorOf(shape: TLShape): string {
    return ((shape.props as { color?: string }).color ?? 'black') as string
}

// A new version prevents reuse of old geometry on the next content edit.
// Opening or replaying a page only restores its accepted projection.
const PROJECTION_VERSION: Record<string, number> = {
    text: 6,
    geo: 9,
    arrow: 9,
    line: 6,
    note: 9,
    draw: 6,
    highlight: 4,
}

// Local horizontal passes become vertical after an odd number of
// quarter-turns. Never change the path of an oblique or hand-drawn fill.
function fillGridAxis(type: TLShape['type'], t: Mat, props: object) {
    if (type !== 'note') {
        if (type !== 'geo' || !('fill' in props) || props.fill === 'none' || !('dash' in props) || props.dash === 'draw') return
        if (!('geo' in props) || (props.geo !== 'rectangle' && props.geo !== 'check-box' && props.geo !== 'x-box')) return
        const { w, h, growY } = props as TLShape<'geo'>['props']
        if (fillWidth(Math.min(w, h + growY)) !== 16) return
    } else if (fillWidth(200 * (props as TLShape<'note'>['props']).scale) !== 16) return
    if (Math.abs(t.b) < 1e-12 && Math.abs(t.c) < 1e-12) return 'y'
    if (Math.abs(t.a) < 1e-12 && Math.abs(t.d) < 1e-12) return 'x'
}

// A fine secondary pass can occur only on nonrectangular contours.
// Version these separately so headless ownership checks can still
// reproduce the exact strokes of accepted pages, including invisible ones.
function mayHaveDetails(type: TLShape['type'], props: object) {
    if (!('fill' in props) || props.fill === 'none') return false
    if (type === 'draw') return 'isClosed' in props && props.isClosed
    if (type === 'arrow') return true
    if (type !== 'geo') return false
    const { geo, dash } = props as TLShape<'geo'>['props']
    return dash === 'draw' || (geo !== 'rectangle' && geo !== 'check-box' && geo !== 'x-box')
}

function mayJoinPasses(type: TLShape['type'], props: object) {
    if (!mayHaveDetails(type, props)) return false
    return type !== 'arrow' || hasClosedHead(props)
}

function hasClosedHead(props: object) {
    const { arrowheadStart, arrowheadEnd } = props as TLShape<'arrow'>['props']
    return [arrowheadStart, arrowheadEnd].some(
        head => head === 'triangle' || head === 'inverted' || head === 'diamond' || head === 'square' || head === 'dot')
}

// At full fill width, retain the established contour and detail passes.
// Narrow nonrectangular shapes can still have room for a one-unit nib.
function narrowFill(type: TLShape['type'], props: object) {
    if (type !== 'geo' || !mayHaveDetails(type, props)) return false
    const { w, h, growY } = props as TLShape<'geo'>['props']
    return fillWidth(Math.min(w, h + growY)) < 16
}

function narrowPattern(type: TLShape['type'], props: object) {
    if (type !== 'geo') return false
    const { fill, w, h, growY, scale } = props as TLShape<'geo'>['props']
    return fill === 'pattern' && Math.min(w, h + growY) < tldrawWidthToRmWidth(1.25 * scale) * RM_SCALE / 4
}

function edgePattern(type: TLShape['type'], props: object) {
    if (type !== 'geo') return false
    const { fill, dash, geo, w, h, growY, scale } = props as TLShape<'geo'>['props']
    // A half-pixel dash leaves only a quarter-pixel tip. On dense
    // patterns those extra strokes increase aliasing and history.
    if (fill !== 'pattern' || dash !== 'none' || narrowPattern(type, props) ||
        tldrawWidthToRmWidth(1.25 * scale) <= 2) return false
    // A whole rectangular tile has three complete capsules.
    return geo !== 'rectangle' || w % (8 * scale) !== 0 || (h + growY) % (8 * scale) !== 0
}

function smallPatternHead(type: TLShape['type'], saved: object) {
    if (type !== 'arrow') return false
    const { size, fill } = saved as TLShape<'arrow'>['props']
    return size === 's' && fill === 'pattern' && hasClosedHead(saved)
}

export function projectionRevision(type: TLShape['type'], t: Mat, saved: object, route?: unknown,
    legacyProjection: LegacyProjection = false): string {
    // Ignore equivalent TipTap default attrs so hydration does not reproject glyphs.
    const props = saved as { richText?: unknown }
    const p =
        props && props.richText !== undefined
            ? { ...props, richText: canonicalRichText(props.richText) }
            : saved
    const labeled = hasLabelContent(props.richText)
    const masked = type === 'arrow' && labeled && (!('dash' in saved) || saved.dash !== 'none')
    const details = mayHaveDetails(type, saved)
    // v10 can have adjusted label cuts with the old details. v11 has
    // filtered details and the original cuts. Preserve both on verification.
    // Earlier labels used scan rows, including on the latest arrowheads
    // and checks. Verify their full body revision independently of the text.
    const mode = projectionMode(legacyProjection)
    legacyProjection = mode.previous
    const version = () => {
        if (mode.hatches && edgePattern(type, saved)) return 23
        if (mode.hatches && (narrowPattern(type, saved) || smallPatternHead(type, saved))) return 22
        if (mode.solids && mayJoinPasses(type, saved)) return 21
        if (mode.letters && labeled) return 20
        if (!legacyProjection && smallPatternHead(type, saved)) return 19
        if (!legacyProjection && type === 'draw' && 'dash' in saved &&
            (saved.dash === 'draw' || saved.dash === 'dotted')) return 18
        if (!legacyProjection && type === 'arrow' && 'kind' in saved && saved.kind === 'arc' &&
            'bend' in saved && saved.bend && 'dash' in saved && saved.dash === 'dotted') return 17
        // Elbow and bent routes can gain a terminal cap. The CLI accepts
        // only unbound straight arrows, which retain their existing keys.
        if (!legacyProjection && type === 'arrow' &&
            (('kind' in saved && saved.kind === 'elbow') || ('bend' in saved && saved.bend))) return 14
        if (!legacyProjection && type === 'geo' && 'geo' in saved && saved.geo === 'check-box' &&
            'dash' in saved && saved.dash === 'dotted') return 16
        if ((!legacyProjection || legacyProjection === 'v15') && narrowPattern(type, saved)) return 15
        if ((!legacyProjection || legacyProjection === 'v12') && narrowFill(type, saved)) return 12
        if ((!legacyProjection || legacyProjection === 'v13') && masked && details) return 13
        if (legacyProjection !== true && fillGridAxis(type, t, saved)) return 10
        if ((!legacyProjection || legacyProjection === 'v10') && masked) return 10
        if ((!legacyProjection || legacyProjection === 'v11') && details) return 11
        if ((type === 'geo' || type === 'note' || type === 'arrow') && !labeled) return 8
        return PROJECTION_VERSION[type] ?? 1
    }
    const json = JSON.stringify({
        v: version(),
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

// ArrowShapeUtil uses the SDK's internal isEmptyRichText predicate, not
// trim(). A space, hard break or second paragraph masks the shaft even
// when it emits no glyphs. Ignore the editor's transient empty input box.
function hasLabelContent(rich: unknown): boolean {
    if (typeof rich === 'string') return true // legacy serialized rich text
    const blocks = (rich as TLRichText | undefined)?.content
    return !!blocks && (blocks.length > 1 || !!(blocks[0] as { content?: unknown[] } | undefined)?.content?.length)
}

function needsLabel(shape: TLShape, text: string): boolean {
    if (text.trim()) return true
    const rich = shapeRichText(shape)
    return !!rich && richProjection(rich, projectionFamily(shape)).paintsBlank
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
    if (shape.type !== 'text' && shape.type !== 'geo' && shape.type !== 'arrow' && shape.type !== 'note') return []
    const family = projectionFamily(shape)
    const rich = shapeRichText(shape)
    const projection = rich && richProjection(rich, family)
    if (!projection?.paintsBlank && !(shape.type === 'arrow' && hasLabelContent(rich)) &&
        !extractPlainText(shape.props).trim()) return []
    return projection?.fonts ?? [family]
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
