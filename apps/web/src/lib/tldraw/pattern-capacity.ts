import type { RmDocument } from '@weft/rm-format'
import { checkProjectionCapacity, ProjectionCapacityError, type LocalOp, type OverlayDocument } from '@weft/sync-engine'

type Parts = Extract<LocalOp, { type: 'upsert-shape' }>['parts']
type Edges = { start: number; end: number; priorRevision: string }

// Only freshly projected parts have a choice of passes. Never infer
// optional strokes from a stored name or modify a journaled operation.
const optional = new WeakMap<Parts, Edges>()

export function rememberPatternEdges(parts: Parts, range: Edges) {
    optional.set(parts, range)
}

export function patternEdges(parts: Parts) {
    return optional.get(parts)
}

export function withoutPatternEdges<T extends LocalOp>(ops: T[]): T[] {
    let changed = false
    const reduced = ops.map(op => {
        if (op.type !== 'upsert-shape' || op.expectedDetached) return op
        const edges = patternEdges(op.parts)
        if (!edges) return op
        changed = true
        const parts = [...op.parts.slice(0, edges.start), ...op.parts.slice(edges.end)]
        return { ...op, parts, shape: { ...op.shape, renderRevision: edges.priorRevision } }
    })
    return changed ? reduced : ops
}

/** Keep the ordinary dashes and their earlier revision if the clipped ends
 * alone would make a page uneditable. Check the entire alternative batch
 * against the same native and editor limits before returning it. */
export function fitPatternCapacity<T extends LocalOp>(doc: RmDocument, overlay: OverlayDocument, ops: T[]): T[] {
    try {
        checkProjectionCapacity(doc, overlay, ops)
        return ops
    } catch (error) {
        if (!(error instanceof ProjectionCapacityError)) throw error
        const reduced = withoutPatternEdges(ops)
        if (reduced === ops) throw error
        checkProjectionCapacity(doc, overlay, reduced)
        return reduced
    }
}
