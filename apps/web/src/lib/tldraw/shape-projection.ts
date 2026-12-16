import type { Font } from 'opentype.js'
import {
    DefaultFontFamilies, getDisplayValues, type Editor, type Geometry2d, type Mat,
    type PathBuilder, type TLDrawShape, type TLRichText, type TLShape,
} from 'tldraw'
import { Pen } from '@weft/rm-format'
import {
    applyDashPattern, dottedDots, drawShapeToInk, fillContours, flattenSvgD, mapToRmSpace,
    pathBuilderCommands, polylineToPoints, RM_SCALE, textToGlyphParts, tldrawWidthToRmMarkerWidth,
    walkPathCommands, wrappedLineCount, type GlyphPart, type InkStroke, type ShapeTransform,
} from '@weft/rm-ink'
import type { ProjectionFontLoader, ProjectionFamily, ProjectionFontKey } from './projection-fonts'
import { textFromNode, canonicalRichText } from './richtext-plain'
import { measureRichProjection, richProjection } from './richtext-projection'

export const STROKE_SIZES: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }
const FONT_SIZES: Record<string, number> = { s: 18, m: 24, l: 36, xl: 44 }
export const RETRY_TEXT_PROJECTION = Symbol('retry-text-projection')

/** Both web edits and headless writes use the same native strokes, part
 * keys and revision. Only browser measurements require a mounted Editor. */
export class ShapeInkProjector {
    constructor(
        private readonly transform: Mat,
        private readonly geometry: () => Geometry2d,
        private readonly source: { editor: Editor; fonts: ProjectionFontLoader }
            | { editor?: undefined; fonts: { get(family: ProjectionFamily): Font } },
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
                const font = this.source.fonts.get(projectionFamily(shape))
                if (!font) return null
                const props = shape.props as {
                    richText?: unknown
                    size?: string
                    scale?: number
                    w?: number
                    autoSize?: boolean
                    textAlign?: 'start' | 'middle' | 'end'
                }
                const text = extractPlainText(props)
                if (!text.trim()) return null
                const scale = props.scale ?? 1
                const fontSize = (FONT_SIZES[props.size ?? 'm'] ?? 24) * scale
                // fixed-width text box wraps to props.w (scale folds into fontSize
                // and the width alike); autoSize text only breaks on explicit '\n'.
                const width =
                    props.autoSize === false && typeof props.w === 'number'
                        ? props.w * scale
                        : undefined
                const t = this.transform
                // browser-measured spans (the SAME layout the DOM rendered);
                // null in tests / when the measurer is unavailable
                const measure = {
                    fontSize: FONT_SIZES[props.size ?? 'm'] ?? 24,
                    scale,
                    width: props.autoSize === false && typeof props.w === 'number'
                        ? Math.max(16, Math.floor(props.w))
                        : this.source.editor ? Math.ceil(this.geometry().bounds.w / scale) + 2 : Infinity,
                    textAlign: props.textAlign ?? 'start',
                    font: projectionFamily(shape),
                }
                const styled = this.measureStyled(shape, measure)
                if (styled === null) return RETRY_TEXT_PROJECTION
                const spans = styled?.spans ?? this.measureSpans(text, measure)
                const transform: ShapeTransform = {
                    x: shape.x, y: shape.y, rotation: shape.rotation, m: [t.a, t.b, t.c, t.d, t.e, t.f],
                }
                const color = colorOf(shape)
                const parts = textToGlyphParts(font, { text, fontSize }, transform, color,
                    spans ? { spans } : { ...(width !== undefined && { width }), align: props.textAlign ?? 'start' })
                if (styled) parts.unshift(...this.projectTextExtras(styled, font, fontSize, transform, color))
                if (parts.length === 0) return null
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
                const rendered = this.dashStrokes(body, shape, dash)
                rendered.push(...heads)
                rendered.forEach((stroke, i) => parts.push({ partKey: `contour:${i}`, strokes: [stroke] }))
                const label = extractPlainText(shape.props as { richText?: unknown; text?: string })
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
        const color = colorOf(shape)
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
        const width = tldrawWidthToRmMarkerWidth(sw)
        const pitch = Math.max(sw / RM_SCALE * (fill === 'solid' ? 1.4 : 3), 3)
        const color = colorOf(shape)
        return fillContours(body.map(s => s.points), pitch).map((line, i) => ({
            partKey: `fill:${i}`,
            strokes: [{ points: polylineToPoints(line, { width }), color }],
        }))
    }

    private measureStyled(
        shape: TLShape,
        opts: { fontSize: number; scale: number; width: number; textAlign: string; font: ProjectionFamily; lineHeight?: number },
    ) {
        const rich = shapeRichText(shape)
        if (!rich || !richProjection(rich, opts.font).styled) return undefined
        if (!this.source.editor) return null
        return measureRichProjection(this.source.editor, this.source.fonts, rich, { ...opts, family: opts.font, align: opts.textAlign })
    }

    private projectTextExtras(
        measured: NonNullable<ReturnType<typeof measureRichProjection>>,
        font: Font,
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

    /** The browser's own text layout via tldraw's TextManager: the exact
     *  word runs and rects the DOM rendered. Any re-implemented wrap drifts
     *  (break-word, letter-spacing, hinting) — the owner read the drift as
     *  "a different render path" on the device. Returns null when the
     *  measurer is unavailable (tests, no DOM); callers fall back to the
     *  internal wrap. Coordinates come back SCALED (shape-local px). */
    private measureSpans(
        text: string,
        opts: { fontSize: number; scale: number; width: number; textAlign: string; font?: string },
    ): { text: string; x: number; y: number; w: number; h: number; offsets?: number[] }[] | null {
        if (!this.source.editor) return null
        try {
            const tm = (
                this.source.editor as unknown as {
                    textMeasure?: {
                        measureTextSpans(
                            t: string,
                            o: Record<string, unknown>,
                        ): { text: string; box: { x: number; y: number; w: number; h: number } }[]
                        measureText?: (t: string, o: Record<string, unknown>) => { w: number }
                    }
                }
            ).textMeasure
            if (!tm?.measureTextSpans) return null
            const family =
                (DefaultFontFamilies as Record<string, string>)[opts.font ?? 'draw'] ??
                DefaultFontFamilies.draw
            // font + padding styles shared by BOTH measureTextSpans and the
            // per-glyph measureText calls, so prefix widths match the span
            // metric exactly (getMeasureStyles reads padding — it must be 0).
            const measureOpts = {
                fontSize: opts.fontSize,
                fontWeight: 'normal',
                fontStyle: 'normal',
                fontFamily: family,
                lineHeight: 1.35,
                padding: 0,
            }
            // measure UNSCALED like tldraw does (scale is a CSS transform on
            // the rendered shape), then fold the scale into the rects
            const spans = tm.measureTextSpans(text, {
                overflow: 'wrap',
                width: opts.width,
                height: 100000,
                textAlign: opts.textAlign,
                ...measureOpts,
            })
            const s = opts.scale
            // Per-glyph pen offsets from the browser's OWN prefix widths. These
            // are suffix-independent (measuring "Re" never changes when the word
            // later becomes "Remarkable"), so appending a glyph leaves every
            // earlier glyph's projected strokes byte-identical — killing the
            // whole-word re-mint churn that span.w/total drift caused (the fit
            // ratio decays as a word grows because span.w carries a ~constant
            // measurement overhead; see textToGlyphParts). measureText is the
            // same DOM text metric tldraw uses; one call per glyph, on the
            // debounced projection path. If it's unavailable, omit offsets and
            // textToGlyphParts falls back to the (fidelity-correct) fit scaling.
            const measure = tm.measureText
            return spans.map((sp) => {
                let offsets: number[] | undefined
                // offset[i] = browser pen x of glyph i = width of the first i
                // chars (offset[0] = 0). Prefix widths are suffix-independent, so
                // they never move as the word grows. One measure per glyph — a
                // span is a whitespace-delimited word, so this is a handful of
                // calls; cap it so a pathological long token can't spam the DOM
                // (that span just falls back to fit scaling, which is fine for a
                // single run — the churn only bit repeated per-keystroke edits).
                if (measure && sp.text.length <= 64) {
                    const chars = [...sp.text]
                    offsets = chars.map((_, i) =>
                        i === 0 ? 0 : measure(chars.slice(0, i).join(''), measureOpts).w * s,
                    )
                }
                return {
                    text: sp.text,
                    x: sp.box.x * s,
                    y: sp.box.y * s,
                    w: sp.box.w * s,
                    h: sp.box.h * s,
                    ...(offsets ? { offsets } : {}),
                }
            })
        } catch {
            return null
        }
    }

    /** Project a shape's text LABEL (a rectangle/ellipse/arrow/line label),
     *  wrapped to the shape width and centered in its bounds like tldraw draws
     *  it. Local glyph coords are composed with the shape page transform so a
     *  grouped/rotated shape's label follows. */
    private projectLabel(shape: TLShape, label: string): GlyphPart[] | null {
        const labelColor = (shape.props as { labelColor?: string }).labelColor ?? colorOf(shape)
        const font = this.source.fonts.get(projectionFamily(shape))
        if (!font) return []
        const rich = shapeRichText(shape)
        if (rich && richProjection(rich, projectionFamily(shape)).styled &&
            (shape.type === 'geo' || shape.type === 'arrow' || shape.type === 'note')) {
            if (!this.source.editor) return null
            const util = this.source.editor.getShapeUtil(shape)
            const geometry = util.getGeometry(shape)
            const labelBox = ('children' in geometry
                ? (geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[]).find((child) => child.isLabel)
                : undefined)?.bounds
            if (!labelBox) return []
            // Editor.getShapeUtil exposes base ShapeUtil options; the three
            // built-in labelled utilities all implement these display methods.
            const options = util.options as Parameters<typeof getDisplayValues>[0]['options']
            const display = getDisplayValues({ editor: this.source.editor, options }, shape) as {
                labelFontSize: number; labelLineHeight: number; labelPadding: number;
                labelHorizontalAlign?: string;
            }
            const scale = (shape.props as { scale?: number }).scale ?? 1
            const { labelFontSize, labelLineHeight, labelPadding } = display
            const note = shape.type === 'note' && 'getLabelSize' in util
                ? (util.getLabelSize as (shape: TLShape) => { fontSizeAdjustment?: number })(shape)
                : undefined
            const baseSize = labelFontSize * (note?.fontSizeAdjustment ?? 1)
            const pad = labelPadding * scale
            const measured = measureRichProjection(this.source.editor, this.source.fonts, rich, {
                family: projectionFamily(shape), fontSize: baseSize, scale,
                width: Math.max(1, (labelBox.w - 2 * pad) / scale),
                align: shape.type === 'arrow' ? 'center' : display.labelHorizontalAlign ?? 'center',
                lineHeight: labelLineHeight,
            })
            if (!measured) return null
            const x = labelBox.x + pad
            const y = labelBox.y + (labelBox.h - measured.height) / 2
            const t = this.transform
            const transform: ShapeTransform = {
                x: shape.x, y: shape.y, rotation: shape.rotation,
                m: [t.a, t.b, t.c, t.d, t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f],
            }
            const fontSize = baseSize * scale
            const color = labelColor
            const parts = textToGlyphParts(font, { text: label, fontSize }, transform, color, { spans: measured.spans })
            return [...this.projectTextExtras(measured, font, fontSize, transform, color), ...parts]
                .map(({ partKey, strokes }) => ({ partKey: `label:${partKey}`, strokes }))
        }
        const props = shape.props as {
            size?: string
            scale?: number
            align?: string
            verticalAlign?: string
        }
        const scale = props.scale ?? 1
        // LABELS are not text shapes: tldraw renders them at LABEL_FONT_SIZES
        // (16px theme base x 1.125/1.375/1.625/2) inset by LABEL_PADDING=16,
        // wrapped to max(minWidth + stroke, w/scale - 2*padding). Projecting
        // with the TEXT sizes (m=24 vs 22) wrapped differently ("llj" stayed
        // together on the device while the browser broke "ll"/"j").
        const size = (props.size ?? 'm') as 's' | 'm' | 'l' | 'xl'
        const LABEL_SIZES = { s: 18, m: 22, l: 26, xl: 32 } as const
        const LABEL_MIN_W = { s: 12, m: 14, l: 16, xl: 20 } as const
        const LABEL_STROKES = { s: 1, m: 1.75, l: 2.5, xl: 5 } as const
        const LABEL_PAD = 16
        const fontSize = LABEL_SIZES[size] * scale
        const bounds = this.geometry().bounds
        const pad = LABEL_PAD * scale
        const wrapW = Math.max(
            Math.ceil(LABEL_MIN_W[size] + 2 * LABEL_STROKES[size]),
            Math.ceil(bounds.w / scale - LABEL_PAD * 2),
        )
        const innerW = wrapW * scale
        const lineHeight = 1.35
        const align =
            props.align === 'end' || props.align === 'start' || props.align === 'middle'
                ? props.align
                : 'middle'
        const measure = { fontSize: LABEL_SIZES[size], scale, width: wrapW, textAlign: align, font: projectionFamily(shape) }
        const spans = this.measureSpans(label, measure)
        const blockH = spans?.length
            ? Math.max(...spans.map((s) => s.y + s.h)) - Math.min(...spans.map((s) => s.y))
            : wrappedLineCount(font, { text: label, fontSize }, innerW) * fontSize * lineHeight
        // top-left of the text block in shape-LOCAL px: horizontally inset by
        // the pad; vertical follows verticalAlign (default middle, as tldraw).
        const originX = bounds.x + pad
        const originY =
            props.verticalAlign === 'start'
                ? bounds.y + pad
                : props.verticalAlign === 'end'
                  ? bounds.y + bounds.h - pad - blockH
                  : bounds.y + Math.max(0, (bounds.h - blockH) / 2)
        const t = this.transform
        // compose t with the local (originX, originY) translate (see toRmSpace):
        const m: [number, number, number, number, number, number] = [
            t.a,
            t.b,
            t.c,
            t.d,
            t.a * originX + t.c * originY + t.e,
            t.b * originX + t.d * originY + t.f,
        ]
        return textToGlyphParts(
            font,
            { text: label, fontSize },
            { x: shape.x, y: shape.y, rotation: shape.rotation, m },
            labelColor,
            spans
                ? { spans }
                : { width: innerW, align: align as 'start' | 'middle' | 'end' },
        ).map((p) => ({ partKey: `label:${p.partKey}`, strokes: p.strokes }))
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

/** Bump a KIND's entry when the projection pipeline changes what it draws
 *  for that kind (baseline math, font, wrap, wobble, dots): it invalidates
 *  those shapes' stored renderRevision, so each re-projects ONCE on its
 *  next open instead of keeping stale device ink forever (owner: the heart
 *  label's old wrap survived the fix). PER KIND, not global — a global bump
 *  mass-re-projected every shape on every seeded page at once, which raced
 *  the device-text flows. History: text 2 = Informal font + spans layout;
 *  label kinds 3 = LABEL_FONT_SIZES/padding fix.
 */
const PROJECTION_VERSION: Record<string, number> = {
    // the RM_SCALE 72->144 unit change re-projects EVERY kind once: old
    // web-authored ink was written at the huge ratio and shrinks to its
    // device-natural size on the next open of its page
    text: 3,
    geo: 5,
    arrow: 5,
    line: 4,
    note: 5,
    draw: 3,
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

function projectionFamily(shape?: TLShape): ProjectionFamily {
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
