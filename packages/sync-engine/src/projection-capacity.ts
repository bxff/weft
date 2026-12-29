import { crdtIdKey, type RmDocument } from '@weft/rm-format'
import { applyOps, checkImageEdits, type LocalOp } from './apply-ops'
import type { OverlayDocument } from './types'
import { RefResolver } from './refs'

/** A partial erase can expose the entire native stack as individually
 * addressable SDK records. createShapes rejects an oversized batch. */
export const EDITOR_SHAPE_LIMIT = 32_768
export class ProjectionCapacityError extends RangeError {}
const nativeBytes = 32 << 20
const nativeRecords = nativeBytes / 256 // device/revisions/src/ink/native.rs

/** Inspect the accepted snapshot before handing edits to an offline
 * journal. A failed commit would retry the same ops. At this point a
 * resize or Undo can still correct the pending batch.
 *
 * Reserve space for every submitted stroke (the writer may reuse a
 * prefix), frame headers, portable references and an author registration.
 * Replaced lines leave a tombstone but shed their packed point data. */
export function checkProjectionCapacity(doc: RmDocument, overlay: OverlayDocument, ops: LocalOp[]) {
    checkImageEdits(doc, ops)
    const changed = new Set<string>()
    const ordered = new Set<string>()
    let incoming = 0, sources = 0, history = 0, points = 0, extra = 0
    for (const op of ops) {
        switch (op.type) {
            case 'set-browser-index':
                ordered.add(op.shapeId)
                break
            case 'set-ink-index':
            case 'move-image':
                history++
                break
            case 'transform-ink':
                // Native moves retain their sample payload but mint a new
                // item and leave the old ID as a tombstone.
                history += op.items.length
                break
            case 'remove-shape':
                changed.add(op.shapeId)
                break
            case 'upsert-shape':
                changed.add(op.shape.shapeId)
                if (op.shape.kind === 'group') ordered.add(op.shape.shapeId)
                sources++
                for (const part of op.parts) {
                    incoming += part.strokes.length
                    for (const stroke of part.strokes) points += stroke.points.length
                }
                break
            case 'paste-ink':
            case 'copy-ink':
            case 'restore-ink':
                incoming++
                if (op.source.kind === 'line') points += op.source.points.length
                else extra += op.source.vertices.length * 4
                break
            case 'insert-image':
                incoming++
                history += 2
                extra += op.vertices.length * 4 + op.filename.length * 4
                break
            case 'create-layer':
                // Scene info can be created alongside the three layer blocks.
                history += 7
                extra += op.label.length * 4
                break
        }
    }
    if (!incoming && !sources && !history && !ordered.size) return
    if (ordered.size) {
        // A group occupies one slot but has no marks of its own. PaintEdit
        // may remint every live descendant that crosses a fixed neighbor.
        const parents = new Map(overlay.shapes.map(s => [s.shapeId, s.parentId]))
        for (const shape of overlay.shapes) {
            if (changed.has(shape.shapeId) || shape.state !== 'live') continue
            let id: string | undefined = shape.shapeId
            for (let depth = 0; id && depth <= parents.size; depth++) {
                if (ordered.has(id)) {
                    for (const part of shape.rendered) history += part.items.length
                    break
                }
                id = parents.get(id)
            }
        }
    }
    if (!incoming && !sources && !history) return
    let records = doc.blocks.length + incoming + history
    if (!doc.blocks.some(b => b.type === 'authorIds')) records++
    // Include the hidden source and reserve one slot for the native column.
    let shapes = sources + incoming + 1
    let bytes = 256 + (incoming + history) * 192 + points * 14 + extra
    const replacing = new Set<string>()
    if (!changed.size) shapes += overlay.shapes.length
    else {
        const refs = new RefResolver(doc)
        for (const shape of overlay.shapes) {
            if (!changed.has(shape.shapeId)) {
                shapes++
                continue
            }
            for (const part of shape.rendered) for (const item of part.items) {
                const id = refs.toId(item)
                if (id) replacing.add(crdtIdKey(id))
            }
        }
    }
    for (const b of doc.blocks) {
        if (b.type === 'rootText') records += b.textItems.length + b.text.styles.size
        if (b.type === 'sceneImageInfo') records += b.images.length
        if (b.type === 'treeNode') records += 3
        if (b.type === 'sceneLineItem' && !b.deletedLength && b.line) {
            if (replacing.size && replacing.has(crdtIdKey(b.itemId))) bytes -= 14 * b.line.points.length
            else shapes++
        }
        if (b.type === 'sceneImageItem' && !b.deletedLength && b.image) shapes++
        if (b.type === 'sceneGlyphItem' && !b.deletedLength && b.glyph) shapes++
    }
    if (shapes > EDITOR_SHAPE_LIMIT)
        throw new ProjectionCapacityError('Too many native marks to edit this page. Reduce the shape size, simplify the fill or use another page.')
    if (records <= nativeRecords && bytes <= nativeBytes &&
        bytes + (doc.sourceByteLength ?? doc.serialize().byteLength) <= nativeBytes) return
    // Undo can leave a pending order writer, opacity and a full projection
    // of the original state. Prove that this retry needs no new records
    // before refusing it. Never try to allocate a new page-sized repaint.
    const limit = records > nativeRecords ? 'history' : 'size'
    const message = `This edit could exceed the native page ${limit} limit. Simplify the shape or use another page.`
    if (!doc.readOnly && restoredPlacement(overlay, ops)) {
        const authorUuid = doc.authorTable().values().next().value
        if (authorUuid) {
            try {
                const trial = doc.forkForInkEdits()
                applyOps(trial, structuredClone(overlay), ops, { authorUuid })
                if (trial.blocks.length === doc.blocks.length) return
            } catch (cause) {
                throw new ProjectionCapacityError(message, { cause })
            }
        }
    }
    throw new ProjectionCapacityError(message)
}

function restoredPlacement(overlay: OverlayDocument, ops: LocalOp[]) {
    const prior = new Map(overlay.shapes.map(s => [s.shapeId, s]))
    return ops.every(op => {
        if (op.type === 'set-ink-index' || op.type === 'set-opacity') return true
        // Native order can assign a different display index on open. CLI
        // shapes may have no stored index. Only the trial can prove a gap.
        if (op.type === 'set-browser-index') return prior.has(op.shapeId)
        if (op.type !== 'upsert-shape' || op.onNewLayer || op.exactProjection) return false
        const shape = op.shape, saved = prior.get(shape.shapeId)
        return saved?.state === 'live' && saved.kind === shape.kind && saved.parentId === shape.parentId &&
            saved.x === shape.x && saved.y === shape.y && saved.rotation === shape.rotation &&
            !!shape.renderRevision && saved.renderRevision === shape.renderRevision &&
            saved.rendered.length === op.parts.length && op.parts.every((p, i) =>
                saved.rendered[i]!.partKey === p.partKey && saved.rendered[i]!.items.length === p.strokes.length)
    })
}
