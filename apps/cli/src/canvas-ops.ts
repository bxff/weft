import { Schema as S } from 'effect'
import { InputError } from './planner'
import { checkDuplicate, createShape, updateShape, deleteShape } from './shapes'
import type { scene } from './scene'

// The headless subset of tldraw's apply_ops. Use native page units throughout.
// A shape target never silently degrades to an unbound point.
const { layer, x, y, color, size, font, dash, fill, text, geo, w, h } = createShape.fields
const style = { color, size, font, dash, fill }
const point = S.Struct({ x, y })
const endpoint = S.Struct({ point })
const ref = S.Union([layer, S.Struct({ created: S.Union([S.Literal('last'), S.Int.check(S.isBetween({ minimum: 0, maximum: 31 }))]) })])
const targets = S.Array(ref).check(S.isBetweenLength(1, 32))
const creation = {
    id: S.optionalKey(S.String.check(S.isPattern(/^[A-Za-z0-9_-]{1,80}$/))),
    layer: S.optionalKey(layer),
}
const placement = {
    at: S.optionalKey(point), target: S.optionalKey(ref),
    relation: S.optionalKey(S.Literals(['left_of', 'right_of', 'above', 'below', 'centered_on'])),
    gap: S.optionalKey(S.Finite.check(S.isBetween({ minimum: 0, maximum: 10000 }))),
    align: S.optionalKey(S.Literals(['start', 'center', 'end'])),
}
const caption = S.String.check(S.isMaxLength(512))
export const canvasOps = [
    S.Struct({ op: S.Literal('add'), ...creation, ...placement, ...style, text, w, h, geo,
        kind: S.Literals(['label', 'note', 'box', 'ellipse', 'shape']) }),
    S.Struct({ op: S.Literal('place'), subject: ref, ...placement, ...style, text, w, h }),
    S.Struct({ op: S.Literal('rename'), target: ref, text: caption }),
    S.Struct({ op: S.Literal('resize'), target: ref, w, h, anchor: S.optionalKey(S.Literals(['center', 'top-left'])) }),
    S.Struct({ op: S.Literal('restyle'), targets, ...style }),
    S.Struct({ op: S.Literal('remove'), targets }),
    S.Struct({ op: S.Literal('duplicate'), ...creation, subject: ref, at: point, text }),
    S.Struct({ op: S.Literal('path'), ...creation, points: S.Array(point).check(S.isBetweenLength(2, 256)), color, size, dash }),
    S.Struct({ op: S.Literal('label'), ...creation, target: endpoint, text: caption, color, size }),
    S.Struct({ op: S.Literal('connect'), ...creation, from: endpoint, to: endpoint, text, color, size, dash }),
] as const

type Canvas = typeof canvasOps[number]['Type']
type Create = typeof createShape.Type
type Update = typeof updateShape.Type
type Change = Create | Update | typeof deleteShape.Type
type Draft = { shape: Create, change?: Create | Update, removed?: boolean, referenced?: boolean, shapeId?: string, original?: Create }
type Reference = typeof ref.Type
const decodeCreate = S.decodeUnknownSync(createShape, { onExcessProperty: 'error' })
function parseCreate(fields: object) {
    try { return decodeCreate(fields) }
    catch { throw new InputError('Use supported page coordinates and dimensions. Keep path offsets within 2500 units.') }
}
const parseUpdate = S.decodeUnknownSync(updateShape, { onExcessProperty: 'error' })

function box(shape: Create) {
    if (shape.kind !== 'geo' || shape.rotation || !shape.w || !shape.h)
        throw new InputError('Relative placement and center resizing require unrotated geometry with explicit w and h.')
    return { x: shape.x, y: shape.y, w: shape.w, h: shape.h }
}

function position(shape: Pick<Create, 'kind' | 'w' | 'h' | 'rotation'>, options: S.Struct.Type<typeof placement>, resolve: (r: Reference) => Draft) {
    const { at, target, relation, gap, align } = options
    if (!relation && !target && gap === undefined && !align) return at
    if (at || !target || !relation) throw new InputError('Use at or a relation and target together.')
    const a = box(resolve(target).shape)
    if (shape.kind !== 'geo' || shape.rotation || !shape.w || !shape.h)
        throw new InputError('Place unrotated geometry with explicit w and h relative to another shape.')
    const b = { w: shape.w, h: shape.h }
    if (relation === 'centered_on') {
        if (gap !== undefined || align) throw new InputError('Omit gap and align for centered_on.')
        return { x: a.x + (a.w - b.w) / 2, y: a.y + (a.h - b.h) / 2 }
    }
    const offset = gap ?? 0
    const factor = align === 'start' ? 0 : align === 'end' ? 1 : 0.5
    if (relation === 'above' || relation === 'below')
        return { x: a.x + (a.w - b.w) * factor, y: a.y + (relation === 'above' ? -b.h - offset : a.h + offset) }
    return { x: a.x + (relation === 'left_of' ? -b.w - offset : a.w + offset), y: a.y + (a.h - b.h) * factor }
}

export function shapeIdInUse(view: ReturnType<typeof scene>, id: string) {
    return view.reservedShapeIds.has(id) || Object.hasOwn(view.overlay.tombstones ?? {}, id)
}

// Fold repeated edits into one projection per object, retaining insertion order
// among newly created ink and shapes. Never mutate the live scene or the input.
export function expandCanvas<T extends { type: string }>(view: ReturnType<typeof scene>, operations: readonly (T | Canvas)[]) {
    const output: (T | Change)[] = []
    const drafts = new Map<string, Draft>()
    const created: Draft[] = []
    const canceled = new Set<Create>()
    const visible = view.layers.filter(l => l.editable && l.visible)
    const direct = new Set(operations.flatMap(op => 'shapeId' in op ? [op.shapeId] : []))
    function resolve(r: Reference): Draft {
        const draft = typeof r === 'string' ? drafts.get(r) : created[r.created === 'last' ? created.length - 1 : r.created]
        if (draft?.removed) throw new InputError('Shape already removed in this batch.')
        if (draft) return draft
        if (typeof r !== 'string' || direct.has(r)) throw new InputError('Choose an earlier canvas creation or an untouched shape ID.')
        const entry = view.shapes.find(s => s.shapeId === r)
        if (!entry?.editable) throw new InputError('Choose an editable tldraw shape or a prior canvas id.')
        const shape = parseCreate({ ...entry.fields, kind: entry.kind === 'draw-native' ? 'draw' : entry.kind,
            type: 'create_shape', layer: entry.layer, x: entry.x, y: entry.y, rotation: entry.rotation })
        const prior = { shape, shapeId: r, original: shape }
        drafts.set(r, prior)
        return prior
    }
    function dependency(r: Reference) {
        const draft = resolve(r)
        draft.referenced = true
        return draft
    }
    function add(op: S.Struct.Type<typeof creation>, fields: object) {
        if (op.id && (drafts.has(op.id) || direct.has(op.id) || shapeIdInUse(view, op.id)))
            throw new InputError('Canvas ids must be unique within a batch and distinct from saved IDs.')
        const layer = op.layer ?? (visible.length === 1 ? visible[0]!.id : undefined)
        if (!layer) throw new InputError('Specify the destination layer.')
        const change = parseCreate({ type: 'create_shape', layer, ...fields })
        const draft = { shape: change, change }
        created.push(draft)
        if (op.id) drafts.set(op.id, draft)
        output.push(change)
    }
    function patch(draft: Draft, fields: object) {
        if (!Object.keys(fields).length) throw new InputError('Supply fields to change.')
        draft.shape = parseCreate({ ...draft.shape, ...fields })
        if (!draft.change) {
            draft.change = parseUpdate({ type: 'update_shape', shapeId: draft.shapeId, ...fields })
            output.push(draft.change)
        } else Object.assign(draft.change, fields)
    }
    for (const item of operations) {
        if ('type' in item) { output.push(item); continue }
        const fields = Object.fromEntries(Object.entries(item).filter(([key]) =>
            Object.hasOwn(style, key) || key === 'w' || key === 'h' || key === 'text'))
        if (item.op === 'add') {
            const { kind, geo } = item
            if ((kind === 'shape') !== (geo !== undefined)) throw new InputError('Use geo only with kind shape.')
            const body = kind === 'box' || kind === 'ellipse' || kind === 'shape'
                ? { kind: 'geo' as const, geo: geo ?? (kind === 'box' ? 'rectangle' : 'ellipse') }
                : { kind: kind === 'label' ? 'text' as const : kind }
            const xy = position({ ...fields, ...body }, item, dependency)
            if (!xy) throw new InputError('Supply at or a relative position for add.')
            add(item, { ...body, ...fields, ...xy })
        } else if (item.op === 'place') {
            const draft = resolve(item.subject)
            patch(draft, { ...fields, ...position({ ...draft.shape, ...fields }, item, dependency) })
        } else if (item.op === 'duplicate') {
            const source = dependency(item.subject)
            if (source.shapeId) checkDuplicate(source.original!, view.overlay.shapes.find(s => s.shapeId === source.shapeId)!)
            const { layer, ...shape } = source.shape
            add({ ...item, layer: item.layer ?? layer }, { ...shape, ...item.at, ...fields })
        } else if (item.op === 'path' || item.op === 'connect') {
            const points = item.op === 'path' ? item.points : [item.from.point, item.to.point]
            const { x, y } = points[0]!
            add(item, { ...fields, kind: item.op === 'path' ? 'line' : 'arrow', x, y,
                points: points.map(p => [p.x - x, p.y - y]) })
        } else if (item.op === 'label') {
            add(item, { ...fields, ...item.target.point, kind: 'text' })
        } else if (item.op === 'rename') patch(resolve(item.target), fields)
        else if (item.op === 'resize') {
            const { target, anchor } = item
            const draft = resolve(target)
            const a = anchor === 'center' && box(draft.shape)
            if (!Object.keys(fields).length) throw new InputError('Supply w or h to resize.')
            patch(draft, { ...fields, ...(a && { x: a.x + (a.w - (item.w ?? a.w)) / 2, y: a.y + (a.h - (item.h ?? a.h)) / 2 }) })
        } else {
            const { op, targets } = item
            for (const ref of targets) {
                const draft = resolve(ref)
                if (op === 'restyle') patch(draft, fields)
                else {
                    if (draft.change?.type === 'create_shape') {
                        if (draft.referenced) throw new InputError('Cannot cancel a placement target or duplicate source.')
                        // Preserve creation slots and aliases, including "last". The
                        // compiler still validates the original operation in order.
                        canceled.add(draft.change)
                    } else {
                        if (!draft.shapeId || draft.change) throw new InputError('Remove only an unchanged existing shape.')
                        output.push({ type: 'delete_shape', shapeId: draft.shapeId })
                    }
                    draft.removed = true
                }
            }
        }
    }
    if (output.length > 32) throw new InputError('Limit the expanded batch to 32 operations.')
    return { output, canceled }
}
