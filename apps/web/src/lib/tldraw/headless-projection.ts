import { parse, type Font } from 'opentype.js'
import {
    defaultGeoTypeDefinitions, Edge2d, Mat, PathBuilder, Rectangle2d, sortByIndex,
    Vec, ZERO_INDEX_KEY, type Geometry2d, type TLShape, type TLShapeId, type TLPageId,
} from 'tldraw'
import type { LocalOp } from '@weft/sync-engine'
import { glyphClusters, measureText, RM_SCALE, textToGlyphParts, wrappedLineCount } from '@weft/rm-ink'
import { legacyProjections, projectionFamily, projectionMode, projectionRevision, ShapeInkProjector, STROKE_SIZES } from './shape-projection'
import type { ProjectionFamily } from './projection-fonts'

export interface ProjectableObject {
    id: string
    type: 'geo' | 'arrow' | 'line' | 'note' | 'text' | 'draw' | 'highlight'
    props: object
    x: number
    y: number
    rotation: number
}

type Upsert = Extract<LocalOp, { type: 'upsert-shape' }>
type Projection = Pick<Upsert, 'parts'> & Pick<Upsert['shape'], 'renderRevision'>

// These are the body geometries from the built-in shape utilities. Labels
// and freehand points are projected independently by ShapeInkProjector.
function bodyGeometry(shape: TLShape): Geometry2d {
    switch (shape.type) {
        case 'geo': {
            const { geo, w, h, growY, size, scale, flipX, flipY } = shape.props
            const def = defaultGeoTypeDefinitions[geo]
            if (!def || flipX || flipY) throw Error('Unsupported geometry')
            return def.getPath(Math.max(1, w), Math.max(1, h + growY), shape, STROKE_SIZES[size]! * scale).toGeometry()
        }
        case 'line': {
            const points = Object.values(shape.props.points).sort(sortByIndex).map(Vec.From)
            if (points.length < 2) throw Error('A line needs at least two points')
            if (shape.props.spline !== 'line') throw Error('Only straight line segments can be projected')
            return PathBuilder.lineThroughPoints(points, { endOffsets: 0 }).toGeometry()
        }
        case 'arrow': {
            const { start, end, kind, bend } = shape.props
            if (kind !== 'arc' || bend !== 0) throw Error('Only straight arrows can be projected')
            return new Edge2d({ start: Vec.From(start), end: Vec.From(end) })
        }
        case 'note': {
            const { scale, growY } = shape.props
            return new Rectangle2d({ width: 200 * scale, height: (200 + growY) * scale, isFilled: true })
        }
        default:
            throw Error('Shape has no outline geometry')
    }
}

// Plain paragraphs use the regular font's advances. Browsers still measure
// the actual DOM. Edits to existing shapes require an exact native match.
function plainLabel(shape: TLShape, text: string, font: Font, t: Mat, legacyScanlines: boolean) {
    if (shape.type !== 'text' && shape.type !== 'geo' && shape.type !== 'arrow' && shape.type !== 'note')
        throw Error('Unsupported label')
    // A missing glyph can have a perfectly valid rectangular outline.
    // Only the browser can measure an installed fallback font.
    // Keep one advance and outline per supported grapheme, but retain
    // each original code point range for tablet erases.
    const ranges: { start: number; length: number }[] = []
    let offset = 0
    for (const cluster of glyphClusters(text)) {
        const char = cluster.normalize('NFC')
        const length = [...cluster].length
        ranges.push({ start: offset, length })
        offset += length
        if (char === '\n') continue
        if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(char))
            throw new RangeError('Use the browser to lay out tabs, line controls or invisible characters.')
        if ([...char].length !== 1 || !font.charToGlyphIndex(char))
            throw Error('Missing label glyph')
    }
    const { size, scale } = shape.props
    const sizes = shape.type === 'text' ? { s: 18, m: 24, l: 36, xl: 44 }
        : shape.type === 'arrow' ? { s: 18, m: 20, l: 24, xl: 28 } : { s: 18, m: 22, l: 26, xl: 32 }
    const fontSize = sizes[size] * scale * (shape.type === 'note' ? shape.props.fontSizeAdjustment ?? 1 : 1)
    const layout = { text: text.normalize('NFC'), fontSize, lineHeight: 1.35 }
    let x = 0, y = 0, width: number | undefined, box
    let align: 'start' | 'middle' | 'end' = 'middle'
    if (shape.type === 'text') {
        if (!shape.props.autoSize) width = Math.ceil(shape.props.w) * scale
        align = shape.props.textAlign
    } else if (shape.type === 'arrow') {
        const { start, end, labelPosition } = shape.props
        const dx = end.x - start.x, dy = end.y - start.y
        const pad = 4.25 * scale
        const limit = Math.abs(dx) > Math.abs(dy) ? Math.max(64, Math.abs(dx) - 64) : 16 * fontSize
        width = Math.max(1, Math.min(limit, Math.ceil(measureText(font, layout).width)))
        const height = wrappedLineCount(font, layout, width) * fontSize * layout.lineHeight
        x = start.x + dx * labelPosition - width / 2
        y = start.y + dy * labelPosition - height / 2
        box = { x: x - pad, y: y - pad, w: width + 2 * pad, h: height + 2 * pad }
    } else {
        const pad = 16 * scale
        const { align: horizontal, verticalAlign, growY } = shape.props
        const w = shape.type === 'geo' ? shape.props.w : 200 * scale
        const h = shape.type === 'geo' ? shape.props.h + growY : (200 + growY) * scale
        width = Math.max(1, w - pad * 2)
        const height = wrappedLineCount(font, layout, width) * fontSize * layout.lineHeight
        x = pad
        y = verticalAlign === 'start' ? pad : verticalAlign === 'end' ? h - pad - height : (h - height) / 2
        if (horizontal === 'start' || horizontal === 'end') align = horizontal
    }
    const color = 'labelColor' in shape.props ? shape.props.labelColor : shape.props.color
    const parts = textToGlyphParts(font, layout, {
        x: shape.x, y: shape.y, rotation: shape.rotation,
        m: [t.a, t.b, t.c, t.d, t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f],
    }, color, { nib: 'fineliner', legacyScanlines, align, ...(width !== undefined && { width }) })
    // A compact centerline can clear a box while its broad nib sticks out.
    // Test the stored centers in the box's own axes. Linear interpolation
    // of both position and radius keeps the spans between them inside too.
    // Earlier accepted scanline pages must still use their old clip checks.
    if (shape.type === 'geo' && !legacyScanlines) {
        const inverse = Mat.Inverse(t)
        const { w, h, growY } = shape.props
        const stored = (v: number) => Math.fround(Math.round(v * 100) / 100) * RM_SCALE
        for (const part of parts) for (const stroke of part.strokes) for (const p of stroke.points) {
            const q = Mat.applyToPoint(inverse, { x: stored(p.x), y: stored(p.y) })
            if (Math.min(q.x, w - q.x, q.y, h + growY - q.y) < p.width * RM_SCALE / 8 - 1e-8)
                throw new RangeError('The label would be clipped. Enlarge the shape or use the browser.')
        }
    }
    if (ranges.length !== offset) for (const part of parts) {
        const range = ranges[Number(part.partKey.slice('glyph:'.length))]!
        part.partKey = 'glyph:' + range.start
        if (range.length > 1) part.sourceLength = range.length
    }
    return { parts, ...(box && { box }) }
}

/** Project validated, unbound page shapes. Read font outlines only on first use. */
export function createHeadlessProjector(readFont: (family: ProjectionFamily) => ArrayBuffer) {
    const loaded = new Map<ProjectionFamily, Font>()
    const fonts = {
        get(family: ProjectionFamily) {
            let font = loaded.get(family)
            if (!font) {
                font = parse(readFont(family))
                loaded.set(family, font)
            }
            return font
        },
    }
    return (object: ProjectableObject, verifyRevision?: string): Projection => {
        // The caller has validated the id and canonical props with the tldraw schema.
        const shape = {
            ...object, typeName: 'shape', id: object.id as TLShapeId, parentId: 'page:root' as TLPageId,
            index: ZERO_INDEX_KEY, isLocked: false, opacity: 1, meta: {},
        } as TLShape
        const transform = Mat.Translate(shape.x, shape.y).rotate(shape.rotation)
        // Verify accepted pages with the original fill passes and label cuts.
        // Edits always project with current ink.
        let renderRevision = projectionRevision(shape.type, transform, shape.props)
        let legacyProjection: typeof legacyProjections[number] | undefined
        if (verifyRevision !== undefined && verifyRevision !== renderRevision) {
            legacyProjection = legacyProjections.find(mode =>
                verifyRevision === projectionRevision(shape.type, transform, shape.props, undefined, mode))
            if (legacyProjection) renderRevision = verifyRevision
        }
        let geometry: Geometry2d | undefined
        let label: ReturnType<typeof plainLabel> | undefined
        const projector = new ShapeInkProjector(transform, () => geometry ??= bodyGeometry(shape), {
            legacyProjection: legacyProjection ?? false,
            label: (s, text) => label ??= plainLabel(s, text, fonts.get(projectionFamily(s)), transform,
                !projectionMode(legacyProjection).letters),
        })
        const parts = projector.project(shape)
        if (!Array.isArray(parts)) throw Error('Cannot project this shape as native ink')
        return { parts, renderRevision }
    }
}
