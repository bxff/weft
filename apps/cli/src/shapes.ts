import { createHash } from 'node:crypto'
import { Schema as S } from 'effect'
import {
    ArrowShapeUtil, b64Vecs, createShapeId, DefaultColorStyle, DefaultFillStyle, DefaultSizeStyle,
    defaultGeoTypeDefinitions, getIndices, DrawShapeUtil, GeoShapeUtil, HighlightShapeUtil, isEqual, isShapeId,
    LineShapeUtil, NoteShapeUtil, T, TextShapeUtil, toRichText,
} from 'tldraw'
import { canonicalRichText, textFromNode } from '../../web/src/lib/tldraw/richtext-plain'
import { RM_SCALE } from '../../../packages/rm-ink/src/pen'
import { itemRefKey, type OverlayShape } from '../../../packages/sync-engine/src/types'
import type { Line } from '../../../packages/rm-format/src/index'
import { hashStrokes, matchesProjectedStroke, type LocalOp } from '../../../packages/sync-engine/src/apply-ops'
import { checkText } from '../../../packages/sync-engine/src/page-text'
import { InputError } from './planner'
import { projectObject } from './project'

const utils = {
    geo: GeoShapeUtil, line: LineShapeUtil, arrow: ArrowShapeUtil, note: NoteShapeUtil,
    text: TextShapeUtil, draw: DrawShapeUtil, highlight: HighlightShapeUtil,
}
type Kind = keyof typeof utils
const id = S.String.check(S.isBetweenLength(1, 128))
const bounded = (minimum: number, maximum: number) => S.Finite.check(S.isBetween({ minimum, maximum }))
const position = bounded(-100000, 100000)
const validPosition = S.is(position)
const dimension = bounded(8, 2500)
const offset = bounded(-2500, 2500)
const pair = S.Tuple([offset, offset])
const style = {
    rotation: S.optionalKey(bounded(-2 * Math.PI, 2 * Math.PI)),
    color: S.optionalKey(S.Literals(DefaultColorStyle.values)),
    size: S.optionalKey(S.Literals(DefaultSizeStyle.values)),
    text: S.optionalKey(S.String.check(S.isMaxLength(512))),
    font: S.optionalKey(S.Literals(['draw', 'mono', 'serif', 'sans'])),
    w: S.optionalKey(dimension), h: S.optionalKey(dimension),
    geo: S.optionalKey(S.Literals(Object.keys(defaultGeoTypeDefinitions))),
    fill: S.optionalKey(S.Literals(DefaultFillStyle.values)),
    dash: S.optionalKey(S.Literals(['solid', 'draw', 'dotted', 'dashed'])),
    points: S.optionalKey(S.Array(pair).check(S.isBetweenLength(2, 512))),
}
export const createShape = S.Struct({
    type: S.Literal('create_shape'), kind: S.Literals(Object.keys(utils) as Kind[]), layer: id, x: position, y: position, ...style,
}).annotate({ description: 'Editable tldraw object. Native origin x,y. Geo uses w,h. Line, arrow (two endpoints), draw and highlight take local points relative to origin. Text, note and labels use plain text. Rotation in radians.' })
export const updateShape = S.Struct({
    type: S.Literal('update_shape'), shapeId: id, x: S.optionalKey(position), y: S.optionalKey(position), ...style,
}).annotate({ description: 'Patch a shape marked editable. Supply only fields that change. A points array replaces the local path.' })
export const deleteShape = S.Struct({ type: S.Literal('delete_shape'), shapeId: id })

const allowed: Record<Kind, string[]> = {
    geo: ['geo', 'w', 'h', 'text', 'font', 'fill', 'dash'],
    text: ['text', 'font', 'w'], note: ['text', 'font'],
    arrow: ['points', 'text', 'font', 'dash'], line: ['points', 'dash'],
    draw: ['points'], highlight: ['points'],
}
type Edit = typeof createShape.Type | typeof updateShape.Type | typeof deleteShape.Type
type ShapeOp = Extract<LocalOp, { type: 'upsert-shape' | 'remove-shape' }>
type Props = Record<string, unknown>
const scale = (n: number) => n * RM_SCALE
function checkPath(points: readonly (readonly [number, number])[], kind: Kind) {
    if (kind === 'arrow' && points.length !== 2) throw new InputError('An arrow takes two endpoints.')
    let length = 0
    for (let i = 1; i < points.length; i++) {
        const [x, y] = points[i]!, [a, b] = points[i - 1]!
        const step = Math.hypot(x - a, y - b)
        if (step < 0.01) throw new InputError('Use distinct successive path points.')
        length += step
    }
    if (!(length <= 12000)) throw new InputError('Shorten the shape path.')
}

function propsFor(op: Exclude<Edit, typeof deleteShape.Type>, kind: Kind, prior?: OverlayShape) {
    for (const key of Object.keys(op)) {
        if (!['x', 'y', 'rotation', 'type', 'kind', 'layer', 'shapeId', 'size', 'color', ...allowed[kind]].includes(key))
            throw new InputError('Unsupported ' + kind + ' field ' + key)
    }
    // Use the installed SDK defaults, including new required fields on upgrades.
    const p: Props = { ...(prior ? prior.props as Props : utils[kind].prototype.getDefaultProps()) }
    if (!prior && 'dash' in p) p.dash = 'solid'
    for (const k of ['color', 'size', 'geo', 'font', 'fill', 'dash'] as const)
        if (op[k] !== undefined) p[k] = op[k]
    if (op.w !== undefined) {
        p.w = scale(op.w)
        if (kind === 'text') p.autoSize = false
    }
    if (op.h !== undefined) p.h = scale(op.h)
    if (op.text !== undefined) {
        checkText(op.text)
        p.richText = toRichText(op.text)
    }
    if (kind === 'text' && !textFromNode(p.richText).trim()) throw new InputError('Supply non-empty text.')
    if (!prior && allowed[kind].includes('points') && !op.points) throw new InputError('Supply local points for ' + kind)
    if (op.points) {
        checkPath(op.points, kind)
        const points = op.points.map(([x, y]) => ({ x: scale(x), y: scale(y) }))
        if (kind === 'arrow') [p.start, p.end] = points
        else if (kind === 'line') {
            const indices = getIndices(points.length - 1)
            p.points = Object.fromEntries(points.map((xy, i) => {
                const index = indices[i]!
                return [index, { id: index, index, ...xy }]
            }))
        } else {
            p.isComplete = true
            p.segments = [{ type: 'free', path: b64Vecs.encodePoints(points.map(pt => ({ ...pt, z: 0.5 }))) }]
        }
    }
    return p
}

function lineVertices(props: Props) {
    return Object.values(props.points as Record<string, { x: number, y: number, index: string }>)
        .sort((a, b) => a.index < b.index ? -1 : 1)
        .map(({ x, y }) => ({ x, y }))
}

// A copy has a new ID. Only copy objects whose full styling can be
// recreated from the exposed fields before any edits in this batch.
export function checkDuplicate(shape: typeof createShape.Type, prior: OverlayShape) {
    const copy = propsFor(shape, shape.kind)
    const original = { ...prior.props as Props }
    // Each line gets fresh handles. Only their order and coordinates matter.
    if (shape.kind === 'line') {
        copy.points = lineVertices(copy)
        original.points = lineVertices(original)
    }
    if ((prior.opacity ?? 1) !== 1 || !isEqual(copy, original))
        throw new InputError('This shape has additional styling that cannot be copied.')
}

const validators = Object.fromEntries(Object.entries(utils).map(([kind, util]) => [kind, T.object<{}>(util.props)]))
// Validate existing browser data before handing it to a projector. Unresolved
// bindings, styled spans and legacy transforms require the full editor.
export function shapeDetails(shape: Pick<OverlayShape, 'shapeId' | 'kind' | 'x' | 'y' | 'opacity' | 'parentId' | 'props'>) {
    if (shape.kind === 'group' || shape.parentId) return
    const kind = shape.kind === 'draw-native' ? 'draw' : shape.kind
    const p = shape.props
    if (!validPosition(shape.x / RM_SCALE) || !validPosition(shape.y / RM_SCALE) || shape.opacity === 0) return
    if (!isShapeId(shape.shapeId) || shape.shapeId.length > 128 || !validators[kind]?.isValid(p) ||
        !p || typeof p !== 'object' || !('scale' in p) || p.scale !== 1) return
    const props = p as Props
    if (props.flipX || props.flipY || props.bend || props.kind === 'elbow' || props.growY ||
        props.spline === 'cubic' || props.scaleX && props.scaleX !== 1 || props.scaleY && props.scaleY !== 1) return
    const fields: Props = {}
    for (const key of ['size', 'color', ...allowed[kind]]) {
        if (key === 'text') {
            const text = textFromNode(props.richText)
            if (text.length > 512 || !isEqual(canonicalRichText(props.richText), canonicalRichText(toRichText(text)))) return
            fields.text = text
        } else if (key === 'w' || key === 'h') {
            if (key === 'w' && props.autoSize) continue
            const value = Number(props[key]) / RM_SCALE
            if (!(value > 0 && value <= 2500)) return
            fields[key] = value
        } else if (key !== 'points') fields[key] = props[key]
    }
    if (allowed[kind].includes('points')) {
        let vertices: {x: number; y: number}[]
        if (kind === 'arrow') vertices = [props.start, props.end] as typeof vertices
        else if (kind === 'line') vertices = lineVertices(props)
        else {
            const segments = props.segments as { path: string }[]
            if (segments.length !== 1 || !segments[0]?.path || segments[0].path.length > 8192) return
            vertices = b64Vecs.decodePoints(segments[0].path)
        }
        const points = vertices.map(({ x, y }) => [x / RM_SCALE, y / RM_SCALE] as const)
        if (points.length < 2 || points.length > 512 || points.some(pt => pt.some(n => !(Math.abs(n) <= 2501)))) return
        checkPath(points, kind)
        fields.points = points
    }
    return fields
}

// A live ref can be stale if the tablet reused an item ID. Verify the
// stored part hashes against the projection, then compare actual native
// samples after the writer's two-decimal, float32 coordinate conversion.
export function matchesProjection(shape: OverlayShape, lineAt: (key: string) => Line | undefined) {
    if (shape.kind === 'group' || shape.parentId) return false
    const { parts, renderRevision } = projectObject({ id: shape.shapeId,
        type: shape.kind === 'draw-native' ? 'draw' : shape.kind, props: shape.props as Props,
        x: shape.x, y: shape.y, rotation: shape.rotation })
    return renderRevision === shape.renderRevision && parts.length === shape.rendered.length &&
        parts.every(({ partKey, strokes, sourceLength }, i) => {
            const part = shape.rendered[i]!
            return partKey === part.partKey && (sourceLength ?? 1) === (part.sourceLength ?? 1) &&
                hashStrokes(strokes) === part.contentHash &&
                strokes.length === part.items.length && strokes.every((stroke, j) => {
                    const line = lineAt(itemRefKey(part.items[j]!))
                    return line && matchesProjectedStroke(line, stroke)
                })
        })
}

function prepareShape(op: Edit, prior: OverlayShape | undefined, budget: { points: number }, seed?: string) {
    if (prior?.kind === 'group' || prior?.parentId) throw new InputError('Edit grouped objects in the browser.')
    if (op.type === 'delete_shape') return { shapeId: op.shapeId }
    // tldraw seeds clouds and sketch outlines from the ID. The CLI runs
    // preview and apply in separate processes, so bind creation to the save.
    const shapeId = op.type === 'create_shape'
        ? createShapeId(seed && createHash('sha256').update(seed).update(JSON.stringify(op)).digest('hex').slice(0, 32))
        : op.shapeId
    const kind = op.type === 'create_shape' ? op.kind : prior!.kind === 'draw-native' ? 'draw' : prior!.kind
    const x = op.x !== undefined ? scale(op.x) : prior!.x
    const y = op.y !== undefined ? scale(op.y) : prior!.y
    const rotation = op.rotation ?? prior?.rotation ?? 0
    const props = propsFor(op, kind, prior)
    const shape = { shapeId, props, kind: kind === 'draw' ? 'draw-native' as const : kind,
        x, y, rotation, coordinateSpace: 'page' as const }
    if (!shapeDetails(shape)) throw new InputError('Unsupported shape geometry or style.')
    const sameProps = prior && isEqual(prior.props, props)
    const samePose = prior && x === prior.x && y === prior.y && rotation === prior.rotation
    if (sameProps && samePose) throw new InputError('Supply a change to the shape.')
    let projection
    try { projection = projectObject({ id: shapeId, type: kind, props, x, y, rotation }) }
    catch { throw new InputError('Could not draw the complete shape using the bundled fonts. Try another font or use the browser.') }
    const { parts, renderRevision } = projection
    for (const part of parts) for (const stroke of part.strokes) {
        if (stroke.points.some(p => !validPosition(p.x) || !validPosition(p.y)))
            throw new InputError('Projected shape lies outside the coordinate range.')
        budget.points -= stroke.points.length
        if (budget.points < 0) throw new InputError('Too many projected samples. Split or simplify the shapes.')
    }
    if (!parts.length) throw new InputError('Shape has no visible change.')
    return { shapeId, parts, shape, renderRevision,
        propsVersion: sameProps ? prior.propsVersion ?? prior.version : undefined,
        poseVersion: samePose ? prior.poseVersion ?? prior.version : undefined }
}

// Canceled creations still have to project within the shared sample budget.
// The prospective ID seeds the sketch and checks for collisions only.
export function validateCreation(op: typeof createShape.Type, budget: { points: number }, seed?: string) {
    return prepareShape(op, undefined, budget, seed).shapeId
}

export function shapeEdit(op: Edit, prior: OverlayShape | undefined, budget: { points: number }, seed?: string): ShapeOp {
    const { shapeId, parts, shape, renderRevision, propsVersion, poseVersion } = prepareShape(op, prior, budget, seed)
    const ts = Math.max(Date.now(), (prior?.version.ts ?? 0) + 1)
    if (!Number.isSafeInteger(ts)) throw new InputError('Invalid browser version.')
    const version = { ts, actor: crypto.randomUUID() }
    if (!shape) return { type: 'remove-shape', shapeId, version }
    return { type: 'upsert-shape', exactProjection: true, parts, shape: { ...shape, version, renderRevision,
        propsVersion: propsVersion ?? version, poseVersion: poseVersion ?? version } }
}
