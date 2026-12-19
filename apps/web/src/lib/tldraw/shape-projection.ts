import {
    toRichText, getDisplayValues, type Editor, type Geometry2d, type Mat,
    type PathBuilder, type TLDrawShape, type TLRichText, type TLShape,
} from 'tldraw'
import { Pen } from '@weft/rm-format'
import {
    applyDashPattern, dottedDots, drawShapeToInk, fillContours, flattenSvgD, mapToRmSpace,
    pathBuilderCommands, polylineToPoints, RM_SCALE, textToGlyphParts, tldrawColorToPenColor, tldrawWidthToRmMarkerWidth,
    walkPathCommands, type GlyphPart, type InkStroke, type ShapeTransform,
} from '@weft/rm-ink'
import type { ProjectionFontLoader, ProjectionFamily, ProjectionFontKey } from './projection-fonts'
import { textFromNode, canonicalRichText } from './richtext-plain'
import { measureRichProjection, richProjection } from './richtext-projection'
import { maskLabel } from './label-mask'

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
                const rendered = ink.points.length > 1 || dash === 'none' ? this.dashStrokes([ink], shape, dash) : [ink]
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
                const body = this.projectGeometry(shape)
                const { dash, fill } = shape.props as { dash?: string; fill?: string }
                const heads = shape.type === 'arrow' ? this.projectArrowheads(shape, body) : []
                // The tablet draws parts in paint order. Only closed arrowheads
                // have an interior. Never close the shaft or an open chevron.
                const parts = shape.type === 'note' ? this.fillParts(shape, body, 'tint')
                    : shape.type === 'geo' && fill && fill !== 'none'
                        ? this.fillParts(shape, this.projectGeometry(shape, true), fill)
                        : this.fillParts(shape, heads.filter(h => h.points.length >= 4), fill)
                const label = extractPlainText(shape.props as { richText?: unknown; text?: string })
                let rendered = this.dashStrokes(body, shape, dash)
                if (shape.type === 'arrow' && label.trim()) {
                    const geometry = this.geometry()
                    const box = !this.source.editor ? this.source.label(shape, label).box : 'children' in geometry
                        ? (geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[]).find(c => c.isLabel)?.bounds
                        : undefined
                    if (box) rendered = maskLabel(rendered, this.transform, box)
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
                if (!parts.length && dash !== 'none') return null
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

    private projectGeometry(shape: TLShape, fillOnly = false): InkStroke[] {
        const geometry = this.geometry()
        const props = shape.props as { size?: string; scale?: number; dash?: string }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        const width = tldrawWidthToRmMarkerWidth(sw)
        const color = shape.type === 'note' ? tintColor(shape.type, colorOf(shape)) : colorOf(shape)
        const toRm = this.pageMapper()
        // dash:'draw' shapes render through PathBuilder.toDrawD (rounded
        // corners + seeded wobble) — projecting the raw skeleton shipped
        // sharp CAD corners to the tablet while the web drew them smooth
        // (owner: hexagon/cloud "extremely rough, sharp corners")
        const draw =
            props.dash === 'draw' ? { strokeWidth: sw, randomSeed: shape.id } : undefined
        return collectSubpaths(geometry, draw, fillOnly).map((pts) => ({
            points: polylineToPoints(pts.map(toRm), { width }),
            color,
        }))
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
        const width = tldrawWidthToRmMarkerWidth(sw)
        const pitch = Math.max(sw / RM_SCALE * 0.9, 1)
        const color = fill === 'semi' ? 'white'
            : fill === 'tint' || fill === 'solid'
              ? labelBacking(shape.type, shape.props) ?? tintColor(shape.type, colorOf(shape))
              : colorOf(shape)
        return fillContours(body.map(s => s.points), pitch).map((line, i) => ({
            partKey: `fill:${i}`,
            strokes: [{ points: polylineToPoints(line, { width }), color }],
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

    /** Break body strokes into dash segments when the shape's dash style is
     *  'dashed'/'dotted' (RM has no dash attribute — a dashed line IS many
     *  short strokes). 'draw'/'solid'/undefined pass through unchanged. */
    private dashStrokes(
        strokes: InkStroke[],
        shape: TLShape,
        dash: string | undefined,
    ): InkStroke[] {
        if (dash === 'none' && (shape.type === 'geo' || shape.type === 'draw')) return []
        if (dash !== 'dashed' && dash !== 'dotted') return strokes
        const props = shape.props as { size?: string; scale?: number }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        const width = tldrawWidthToRmMarkerWidth(sw)
        // dash sizing works in RM units (the stroke points are already RM space)
        const rmWidth = sw / RM_SCALE
        const out: InkStroke[] = []
        for (const stroke of strokes) {
            const pts = stroke.points.map((p) => ({ x: p.x, y: p.y }))
            let total = 0
            for (let i = 1; i < pts.length; i++) {
                total += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y)
            }
            if (dash === 'dotted') {
                // geometry-true circles; half pen width so the dot reads
                // ~strokeWidth across (circle radius carries the other half)
                for (const dot of dottedDots(pts, total, rmWidth)) {
                    if (dot.length >= 2) {
                        out.push({
                            points: polylineToPoints(dot, { width: width / 2 }),
                            color: stroke.color,
                        })
                    }
                }
                continue
            }
            for (const seg of applyDashPattern(pts, total, rmWidth, dash)) {
                if (seg.length >= 2) {
                    out.push({ points: polylineToPoints(seg, { width }), color: stroke.color })
                }
            }
        }
        return out
    }

    /**
     * Arrowheads are NOT part of tldraw's shape geometry (only the body is;
     * heads are drawn by the component) — derive them from the body's end
     * tangents, like the renderer does, and draw the SPECIFIC head type
     * (arrow/triangle/diamond/dot/square/bar/pipe/inverted) as ink outlines.
     * 'none' suppresses. Body points are already in RM page space here.
     */
    private projectArrowheads(shape: TLShape, bodyStrokes: InkStroke[]): InkStroke[] {
        const body = bodyStrokes[0]
        if (!body || body.points.length < 2) return []
        const props = shape.props as {
            size?: string
            scale?: number
            arrowheadStart?: string
            arrowheadEnd?: string
        }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        const width = tldrawWidthToRmMarkerWidth(sw)
        const color = body.color
        // tldraw heads are ~4x stroke size in page px -> RM units
        const len = (sw * 4) / RM_SCALE
        const ANGLE = Math.PI / 6

        const head = (
            tip: { x: number; y: number },
            from: { x: number; y: number },
            type: string,
        ): InkStroke[] => {
            if (type === 'none') return []
            const dx = tip.x - from.x
            const dy = tip.y - from.y
            if (Math.hypot(dx, dy) < 1e-3) return []
            const theta = Math.atan2(dy, dx)
            const ux = Math.cos(theta)
            const uy = Math.sin(theta) // forward unit (from -> tip)
            const px = -uy
            const py = ux // perpendicular unit
            const back = (d: number) => ({ x: tip.x - d * ux, y: tip.y - d * uy })
            const off = (base: { x: number; y: number }, d: number) => ({
                x: base.x + d * px,
                y: base.y + d * py,
            })
            const wing = (side: number) => ({
                x: tip.x - len * Math.cos(theta + side * ANGLE),
                y: tip.y - len * Math.sin(theta + side * ANGLE),
            })
            const stroke = (poly: { x: number; y: number }[]): InkStroke => ({
                points: polylineToPoints(poly, { width }),
                color,
            })
            const circle = (c: { x: number; y: number }, r: number): { x: number; y: number }[] => {
                const poly: { x: number; y: number }[] = []
                for (let k = 0; k <= 14; k++) {
                    const a = (k / 14) * Math.PI * 2
                    poly.push({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) })
                }
                return poly
            }
            switch (type) {
                case 'triangle': {
                    // closed filled-look triangle: two wings + base back to start
                    const w1 = wing(1)
                    const w2 = wing(-1)
                    return [stroke([w1, tip, w2, w1])]
                }
                case 'inverted': {
                    // triangle pointing BACK along the line: base bar across the
                    // tip, apex behind it (the old code apexed AT the tip, which
                    // is just a forward 'triangle' head — indistinguishable).
                    const apex = back(len)
                    return [stroke([off(tip, len * 0.5), apex, off(tip, -len * 0.5), off(tip, len * 0.5)])]
                }
                case 'diamond': {
                    const mid = back(len / 2)
                    const b = back(len)
                    return [stroke([tip, off(mid, len * 0.5), b, off(mid, -len * 0.5), tip])]
                }
                case 'dot': {
                    const c = back(len / 2)
                    return [stroke(circle(c, len / 2))]
                }
                case 'square': {
                    const b = back(len)
                    return [
                        stroke([
                            off(tip, len * 0.5),
                            off(b, len * 0.5),
                            off(b, -len * 0.5),
                            off(tip, -len * 0.5),
                            off(tip, len * 0.5),
                        ]),
                    ]
                }
                case 'bar':
                case 'pipe': {
                    // a perpendicular bar across the tip
                    return [stroke([off(tip, len * 0.6), off(tip, -len * 0.6)])]
                }
                case 'arrow':
                default: {
                    return [stroke([wing(1), tip, wing(-1)])]
                }
            }
        }

        const pts = body.points
        const out: InkStroke[] = []
        out.push(
            ...head(
                pts[pts.length - 1]!,
                pts[pts.length - 2]!,
                props.arrowheadEnd ?? 'arrow',
            ),
        )
        out.push(...head(pts[0]!, pts[1]!, props.arrowheadStart ?? 'none'))
        return out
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
    geo: 6,
    arrow: 6,
    line: 4,
    note: 6,
    draw: 4,
    highlight: 2,
}

export function projectionRevision(type: TLShape['type'], t: Mat, saved: object): string {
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
        p,
        m: [t.a, t.b, t.c, t.d, Math.round(t.e * 100), Math.round(t.f * 100)],
    })
    let hash = 0x811c9dc5
    for (let i = 0; i < json.length; i++) {
        hash ^= json.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16)
}

/**
 * Flatten any tldraw Geometry2d into polylines. PathBuilder (when present)
 * gives curve-resolved paths; ARROWS have no PathBuilder — their body and
 * arrowheads are plain geometries — so fall back to each geometry's own
 * vertices. Group children are all visited (this is what puts arrowheads
 * on the tablet), labels skipped.
 */
function collectSubpaths(
    geometry: unknown,
    draw?: { strokeWidth: number; randomSeed: string },
    fillOnly = false,
): { x: number; y: number }[][] {
    const out: { x: number; y: number }[][] = []
    // A multi-subpath PathBuilder (x-box, check-box) is exposed by tldraw as a
    // Group2d of N children that ALL share the SAME PathBuilder object, and
    // pathBuilderCommands returns the WHOLE command list — so walking it once
    // already yields all N subpaths. Walking per child gave N² overlapping
    // strokes. Dedup by path identity: walk each distinct PathBuilder once.
    const seenPaths = new Set<unknown>()
    const visit = (g: unknown): void => {
        const node = g as {
            children?: unknown[]
            isLabel?: boolean
            path?: PathBuilder
            vertices?: { x: number; y: number }[]
            isClosed?: boolean
        }
        if (node.isLabel) return
        if (Array.isArray(node.children)) {
            for (const child of node.children) visit(child)
            return
        }
        if (node.path) {
            if (seenPaths.has(node.path)) return
            seenPaths.add(node.path)
            if (fillOnly) {
                // Match GeoShapeBody. Two sketch passes cancel in an even-odd
                // fill, and decorative check marks aren't interior boundaries.
                const path = draw
                    ? node.path.toDrawD({ ...draw, passes: 1, offset: 0, onlyFilled: true })
                    : node.path.toD({ onlyFilled: true })
                out.push(...flattenSvgD(path))
                return
            }
            if (draw) {
                // ship the SAME hand-drawn outline the browser renders for
                // dash:'draw' (default toDrawD passes/offset/roundness match
                // toSvg's draw style; the seed makes it deterministic)
                try {
                    out.push(...flattenSvgD(node.path.toDrawD(draw)))
                    return
                } catch {
                    // fall through to the skeleton path
                }
            }
            out.push(...walkPathCommands(pathBuilderCommands(node.path as never)))
            return
        }
        const v = node.vertices
        if (Array.isArray(v) && v.length >= 2) {
            const pts = v.map((p) => ({ x: p.x, y: p.y }))
            if (node.isClosed && pts.length >= 3) pts.push({ ...pts[0]! })
            out.push(pts)
        }
    }
    visit(geometry)
    return out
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
