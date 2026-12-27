import { canvasOps, expandCanvas } from './canvas-ops'
import { Schema as S } from 'effect'
import { itemRefKey } from '../../../packages/sync-engine/src/types'
import { guardFoldedMoves, type applyOps, type ApplyResult } from '../../../packages/sync-engine/src/apply-ops'
import { checkText } from '../../../packages/sync-engine/src/page-text'
import { RefResolver } from '../../../packages/sync-engine/src/refs'
import type { Notebook } from '../../../device/revisions/client'
import { drawingBudget, compileDrawing, draw, InputError, raw } from './planner'
import { createShape, updateShape, deleteShape, shapeEdit } from './shapes'
import type { scene } from './scene'

const id = S.String.check(S.isBetweenLength(1, 80))
const ids = S.Array(id).check(S.isBetweenLength(1, 256))
const limit = 100000
const delta = S.Finite.check(S.isBetween({ minimum: -limit, maximum: limit }))
const inRange = (x: number, y: number) => Math.abs(x) <= limit && Math.abs(y) <= limit
export const name = S.String.check(S.isBetweenLength(1, 128), S.isTrimmed())
const operation = S.Union([
    draw, raw, createShape, updateShape, deleteShape,
    S.Struct({ type: S.Literal('move'), ids, dx: delta, dy: delta }),
    S.Struct({ type: S.Literal('erase'), ids }),
    S.Struct({ type: S.Literal('add_layer'), name }),
    S.Struct({ type: S.Literal('visibility'), layer: id, visible: S.Boolean }),
])
export const ops = S.Array(S.Union([operation, ...canvasOps])).check(S.isBetweenLength(1, 32)).annotate({
    description: 'One atomic batch. Use layer "$new" after add_layer. For tldraw use op (add, place, rename, resize, duplicate, restyle, remove, label, path, connect). Refer to earlier creations by id within this batch. Use native page units. For pen input see get_brushes.',
})
type Scene = ReturnType<typeof scene>
type Edits = Parameters<Notebook['updateInk']>[2]

export function edits(view: Scene, operations: typeof ops.Type, seed?: string): Edits {
    if (view.ambiguous) throw new InputError('Cannot edit ink on a page with duplicate author or item IDs.')
    const result: Edits = []
    const strokes = new Map(view.strokes.map(s => [s.id, s]))
    const run = privateMoves(operations)
    if (run) {
        const stroke = strokes.get(run.id)
        if (!stroke?.editable || !stroke.ref || itemRefKey(stroke.ref) !== run.id ||
            !view.repeatable.has(run.id) || view.overlay.shapes.length)
            throw new InputError('Save moves separately for this stroke.')
        const edit = foldMoves(stroke, run.steps)
        operations = edit ? [edit] : []
        // A final erase consumes no clock. Even a cancellation must pass
        // the writer's reservation check for every original move.
        guardFoldedMoves(result, run.steps.length - (edit?.type === 'erase' ? 1 : 0))
    }
    const touched = new Set<string>()
    const toggled = new Set<string>()
    const modified = new Set<string>()
    const budget = drawingBudget()
    const projectionBudget = { points: 150000 }
    const touchedShapes = new Set<string>()
    let added = false
    for (const op of expandCanvas<typeof operation.Type>(view, operations)) {
        if (op.type === 'add_layer') {
            if (added) throw new InputError('Add at most one layer per batch.')
            checkText(op.name)
            result.push({ type: 'create-layer', label: op.name })
            added = true
        } else if (op.type === 'visibility') {
            const target = view.layers.find(l => l.id === op.layer)
            if (!target?.editable || !target.ref || toggled.has(op.layer)) throw new InputError('Choose an editable layer once per batch.')
            toggled.add(op.layer)
            result.push({ type: 'set-layer-visible', layer: target.ref, visible: op.visible })
        } else if (op.type === 'update_shape' || op.type === 'delete_shape') {
            const entry = view.shapes.find(s => s.shapeId === op.shapeId)
            const target = view.layers.find(l => l.id === entry?.layer)
            if (!entry?.editable || !target?.ref || touchedShapes.has(op.shapeId))
                throw new InputError('Choose an editable browser shape once per batch.')
            touchedShapes.add(op.shapeId)
            modified.add(target.id)
            const edit = shapeEdit(op, view.overlay.shapes.find(s => s.shapeId === op.shapeId), projectionBudget)
            if (edit.type === 'upsert-shape') edit.layer = target.ref
            result.push(edit)
        } else if (op.type === 'draw' || op.type === 'raw' || op.type === 'create_shape') {
            const target = view.layers.find(l => l.id === op.layer)
            const layer = op.layer === '$new' && added ? { onNewLayer: true as const }
                : target?.visible && target.editable && target.ref ? { layer: target.ref } : null
            if (!layer) throw new InputError('Choose a visible editable layer or add a layer first and use "$new".')
            modified.add(op.layer)
            if (op.type === 'create_shape') {
                const edit = shapeEdit(op, undefined, projectionBudget, seed && seed + ':' + result.length)
                if (edit.type !== 'upsert-shape') throw new InputError('Invalid shape.')
                if (view.overlay.tombstones?.[edit.shape.shapeId] || view.shapes.some(s => s.shapeId === edit.shape.shapeId))
                    throw new InputError('Shape ID already in use. Read the page again.')
                result.push({ ...edit, ...layer })
            } else for (const stroke of compileDrawing(op, budget)) {
                result.push({ type: 'paste-ink', ...layer, ...stroke })
            }
        } else {
            const items = op.ids.map(id => {
                if (touched.has(id)) throw new InputError('Edit each stroke only once per batch.')
                touched.add(id)
                const entry = strokes.get(id)
                if (!entry?.editable || !entry.ref) throw new InputError('Choose visible, editable native strokes from this revision.')
                modified.add(entry.layer)
                if (touched.size > 256) throw new InputError('Move or erase at most 256 marks per batch.')
                return { ref: entry.ref, points: entry.line.points }
            })
            if (op.type === 'erase') result.push({ type: 'remove-ink', items: items.map(i => i.ref) })
            else {
                if (!op.dx && !op.dy) throw new InputError('Supply a nonzero move.')
                result.push({ type: 'transform-ink', exactTranslation: true, items: items.map(({ ref, points }) => ({
                    ref, translation: { x: op.dx, y: op.dy },
                    points: points.map(p => {
                        const x = p.x + op.dx, y = p.y + op.dy
                        if (!inRange(x, y)) throw new InputError('Move outside coordinate range.')
                        return { ...p, x, y }
                    }),
                })) })
            }
        }
    }
    for (const layer of toggled) {
        if (modified.has(layer)) throw new InputError('Change visibility separately from editing ink on the same layer.')
    }
    return result
}

// Resolve the actual CRDT references allocated by the writer. Never guess IDs
// from array positions or expose preview IDs as addresses for later edits.
export function changes(doc: Parameters<typeof applyOps>[0], batch: Edits, bindings: ApplyResult) {
    const refs = new RefResolver(doc)
    const created: string[] = []
    const moved: Record<string, string> = {}
    for (const op of batch) {
        const entries = op.type === 'paste-ink' ? [op] : op.type === 'transform-ink' ? op.items : []
        for (const entry of entries) {
            const ref = bindings.nativeIds?.get(entry)
            const id = ref && refs.toId(ref)
            if (!ref || !id || !doc.findLineItem(id)?.line) throw new InputError('Check the page again. Could not resolve a saved mark.')
            if ('ref' in entry) moved[itemRefKey(entry.ref)] = itemRefKey(ref)
            else created.push(itemRefKey(ref))
        }
    }
    const shapes = batch.flatMap(op => op.type === 'upsert-shape' ? [op.shape.shapeId] : [])
    const removedShapes = batch.flatMap(op => op.type === 'remove-shape' ? [op.shapeId] : [])
    return { created, moved, shapes, removedShapes }
}

type MarkEdit = Extract<typeof operation.Type, { type: 'move' | 'erase' }>

// Only relax the once-per-stroke rule when the entire original batch
// is one private sequence. Inspect it before expanding canvas commands,
// which may combine or remove commands that would break the sequence.
function privateMoves(operations: typeof ops.Type) {
    const first = operations[0]
    if (operations.length < 2 || !first || !('ids' in first) || first.type !== 'move') return
    const id = first.ids[0]
    if (!id || !operations.every((op, index): op is MarkEdit =>
        'ids' in op && op.ids.length === 1 && op.ids[0] === id &&
        (op.type === 'move' || index === operations.length - 1))) return
    if (operations.length > 32) throw new InputError('Limit the batch to 32 operations.')
    return { id, steps: operations }
}

// A lost low bit can change whether we keep the original ID. Both
// operands must survive subtraction before using the summed intent.
function exactSum(a: number, b: number) {
    const sum = a + b
    if (sum - a !== b || sum - b !== a)
        throw new InputError('Cannot add these moves exactly. Save them separately.')
    return sum
}

function foldMoves(stroke: Scene['strokes'][number], run: readonly MarkEdit[]): MarkEdit | undefined {
    if (!stroke.line.points.length) throw new InputError('Edit each stroke only once per batch.')
    const last = run.at(-1)!
    const moves = run.filter(step => step.type === 'move')
    let dx = 0, dy = 0
    for (const step of moves) {
        if (!step.dx && !step.dy) throw new InputError('Supply a nonzero move.')
        if (!inRange(step.dx, step.dy)) throw new InputError('Move outside coordinate range.')
        dx = exactSum(dx, step.dx)
        dy = exactSum(dy, step.dy)
    }
    // The native writer rounds each translated sample once. Only use its
    // existing translation path if it reproduces the stepwise Float32 result.
    const cancels = dx === 0 && dy === 0
    for (const p of stroke.line.points) {
        let x = p.x, y = p.y
        for (const step of moves) {
            x += step.dx
            y += step.dy
            if (!inRange(x, y) || !inRange(p.x + step.dx, p.y + step.dy))
                throw new InputError('Move outside coordinate range.')
            x = Math.fround(x)
            y = Math.fround(y)
        }
        if (last.type !== 'erase' && (!Object.is(x, cancels ? p.x : Math.fround(p.x + dx)) ||
            !Object.is(y, cancels ? p.y : Math.fround(p.y + dy))))
            throw new InputError('These moves round differently. Save them separately.')
    }
    if (last.type === 'erase') return last
    if (!inRange(dx, dy)) throw new InputError('Move outside coordinate range.')
    return cancels ? undefined : { ...last, dx, dy }
}
