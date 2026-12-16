import { parse, type Font } from 'opentype.js'
import {
    defaultGeoTypeDefinitions, Edge2d, Mat, PathBuilder, Rectangle2d, sortByIndex,
    Vec, ZERO_INDEX_KEY, type Geometry2d, type TLShape, type TLShapeId, type TLPageId,
} from 'tldraw'
import type { LocalOp } from '@weft/sync-engine'
import { projectionRevision, ShapeInkProjector, STROKE_SIZES } from './shape-projection'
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

/** Project validated, unbound page shapes. Font outlines are read only on
 * first use, and plain paragraphs use the controller's non-DOM wrapping. */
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
    return (object: ProjectableObject): Projection => {
        // The caller has validated the id and canonical props with the tldraw schema.
        const shape = {
            ...object, typeName: 'shape', id: object.id as TLShapeId, parentId: 'page:root' as TLPageId,
            index: ZERO_INDEX_KEY, isLocked: false, opacity: 1, meta: {},
        } as TLShape
        const transform = Mat.Translate(shape.x, shape.y).rotate(shape.rotation)
        let geometry: Geometry2d | undefined
        const projector = new ShapeInkProjector(transform, () => geometry ??= bodyGeometry(shape), { fonts })
        const parts = projector.project(shape)
        if (!Array.isArray(parts)) throw Error('Cannot project this shape as native ink')
        return { parts, renderRevision: projectionRevision(shape.type, transform, shape.props) }
    }
}
