import { getArrowInfo, isEqual, isShapeId, type Editor, type TLBinding, type TLShape, type TLShapeId, type TLRichText } from 'tldraw'
import type { OverlayDocument } from '@weft/sync-engine'
import { arrowRecordProps } from './arrow-persistence'

type Field = 'pose' | 'props' | 'opacity' | 'index'
type Owners = Partial<Record<Field, number>>

// A peer edit ends the run of local gestures that Undo can cross for that
// field. The existing tldraw records carry these stamps through both stacks.
// A local Undo of a later gesture must never renew an older gesture's claim.
export class CanvasHistory {
    private generation = 0
    private readonly owners = new Map<string, Owners>()

    receive(editor: Editor, before: OverlayDocument, after: OverlayDocument) {
        if (before === after) return
        const old = new Map(before.shapes.map(s => [s.shapeId, s]))
        const next = new Map(after.shapes.map(s => [s.shapeId, s]))
        const ids = new Set([...old.keys(), ...next.keys(), ...Object.keys(before.tombstones ?? {}), ...Object.keys(after.tombstones ?? {})])
        const stamp = ++this.generation
        const parents = new Set<TLShape>()
        for (const id of ids) {
            const a = old.get(id), b = next.get(id)
            if (a?.state !== b?.state || !isEqual(before.tombstones?.[id], after.tombstones?.[id])) {
                this.owners.set(id, { pose: stamp, props: stamp, opacity: stamp, index: stamp })
            } else if (a && b) {
                // Tablet moves and erases can change the projection without
                // advancing the browser writer's clock.
                const changed: Owners = {}
                if (!isEqual(a.poseVersion ?? a.version, b.poseVersion ?? b.version) ||
                    a.x !== b.x || a.y !== b.y || a.rotation !== b.rotation || a.parentId !== b.parentId) changed.pose = stamp
                if (!isEqual(a.propsVersion ?? a.version, b.propsVersion ?? b.version) ||
                    !isEqual(a.props, b.props)) changed.props = stamp
                if (!isEqual(a.opacityVersion, b.opacityVersion) || a.opacity !== b.opacity) changed.opacity = stamp
                if (!isEqual(a.browserIndexVersion, b.browserIndexVersion) || a.browserIndex !== b.browserIndex ||
                    a.parentId !== b.parentId) changed.index = stamp
                if (Object.keys(changed).length) this.owners.set(id, { ...this.owners.get(id), ...changed })
            }
            // Groups live in the canvas. A group transform is one write to
            // the page coordinates of every descendant.
            if (this.owners.get(id)?.pose === stamp) {
                const child = editor.getShape(id as TLShapeId)
                if (child) for (const parent of editor.getShapeAncestors(child)) parents.add(parent)
            }
        }
        for (const parent of parents) {
            const owners = { ...this.owners.get(parent.id), pose: stamp }
            this.owners.set(parent.id, owners)
            editor.updateShape({ id: parent.id, type: parent.type, meta: { weftHistory: owners } })
        }
    }

    stamps(id: string) { return this.owners.get(id) ?? null }

    owns(shape: TLShape, field?: Field) {
        const now = this.owners.get(shape.id)
        if (!now) return true
        const then = shape.meta.weftHistory as Owners | null
        return field ? now[field] === then?.[field] : isEqual(now, then)
    }
}

type HistoryDiff = Parameters<Editor['store']['applyDiff']>[0]

// A local pose is meaningful only inside its recorded parent. A peer
// can ungroup that parent, or move one of its children, between the
// original edit and Undo. Never create an unreachable shape or a group
// which would be discarded as a singleton on the next open.
function filterReplayParents(editor: Editor, diff: HistoryDiff, preserved: Set<TLShapeId>) {
    const { added, updated, removed } = diff
    const shapes = new Map<TLShapeId, TLShape>()
    const counts = new Map<TLShapeId, number>()
    for (const target of [...Object.values(added), ...Object.values(updated).map(pair => pair[1])]) {
        if (target.typeName !== 'shape') continue
        shapes.set(target.id, target)
        if (isShapeId(target.parentId)) counts.set(target.parentId, (counts.get(target.parentId) ?? 0) + 1)
    }
    const invalid = new Set<TLShapeId>()
    const short = [...shapes.values()].filter(s => s.type === 'group' && added[s.id] && (counts.get(s.id) ?? 0) < 2)
    while (short.length) {
        const group = short.pop()!
        invalid.add(group.id)
        const parent = isShapeId(group.parentId) && shapes.get(group.parentId)
        if (!parent || parent.type !== 'group' || !added[parent.id]) continue
        const n = counts.get(parent.id)! - 1
        counts.set(parent.id, n)
        if (n === 1) short.push(parent)
    }
    const checked = new Set<TLShapeId>()
    for (const candidate of shapes.values()) {
        if (!isShapeId(candidate.parentId) || checked.has(candidate.id) || invalid.has(candidate.id)) continue
        let node = candidate
        const path = new Set([candidate.id])
        while (isShapeId(node.parentId) && !checked.has(node.parentId)) {
            const id = node.parentId
            const parent = shapes.get(id) ?? editor.getShape(id)
            if (parent?.type !== 'group' || invalid.has(id) || path.has(id) || removed[id]) {
                for (const child of path) invalid.add(child)
                break
            }
            path.add(id)
            node = parent
        }
        // Only the rest of the chain can be reused as a valid parent.
        if (candidate.type !== 'group') path.delete(candidate.id)
        for (const id of path) if (!invalid.has(id)) checked.add(id)
    }
    for (const id of invalid) {
        preserved.add(id)
        delete added[id]
        delete updated[id]
    }
}

/** Binding callbacks can move a restored arrow to another parent and
 * rewrite its sibling index, even dissolving a group. The SDK reports
 * these secondary changes as user edits during remote and history replay.
 * Preserve the accepted placement only while applying that transaction. */
export function replayPlacement(editor: Editor, run: () => void, diff?: HistoryDiff) {
    const release = editor.sideEffects.registerBeforeChangeHandler('shape', (before, after, source) => {
        if (source !== 'user' || before.type !== 'arrow' ||
            (before.parentId === after.parentId && before.index === after.index)) return after
        if (!diff) return before.meta.weft === true ? before : after
        // History writes also use the user source. Allow the placement
        // requested by the filtered diff, and escapes from deleted parents.
        const target = diff.updated[before.id]?.[1] ?? diff.added[before.id]
        if (target?.typeName === 'shape' && target.parentId === after.parentId && target.index === after.index) return after
        return diff.removed[before.parentId] ? after : before
    })
    try {
        run()
    } finally {
        release()
    }
}

// tldraw 5.7.0 implements this history check but omits it from its public types.
export function isReplayingHistory(editor: Editor): boolean {
    return (editor as Editor & { isReplayingHistory(): boolean }).isReplayingHistory()
}

// tldraw replays whole records, including fields the local gesture never
// touched. Apply only its own changes against a still-matching predecessor.
// In particular, Store.applyDiff would recreate a deleted shape on update.
export function guardHistory(editor: Editor, history: CanvasHistory, replayText: (from: TLRichText, to: TLRichText) => void) {
    const store = editor.store
    const apply = store.applyDiff
    // tldraw stores the position of a bound arrow end on the binding's
    // target. Keep its resolved point with the history record in case the
    // target disappears while the arrow is off the page.
    const endpoints = new WeakMap<TLBinding, { x: number; y: number }>()
    const unsubscribe = editor.sideEffects.registerBeforeDeleteHandler('binding', binding => {
        if (binding.type !== 'arrow') return
        const info = getArrowInfo(editor, binding.fromId)
        if (info?.isValid) {
            const { x, y } = info[binding.props.terminal].point
            endpoints.set(binding, { x, y })
        }
    })
    const pose = ({ x, y, rotation, parentId }: TLShape) => ({ x, y, rotation, parentId })
    // A refresh fills in fallback coordinates for bound arrow ends. Compare
    // the same resolved endpoints and links that the journal stores.
    const props = (shape: TLShape) => shape.type === 'arrow' ? arrowRecordProps(editor, shape) : shape.props
    const fields = (shape: TLShape) => ({ type: shape.type, ...pose(shape), props: props(shape), opacity: shape.opacity, index: shape.index })
    // The opposite replay may undo only the record this replay installed.
    // null means the gesture was skipped in full, including its bindings.
    const applied = new WeakMap<TLShape, ReturnType<typeof fields> | null>()
    const guarded: typeof apply = (diff, options) => {
        if (!isReplayingHistory(editor)) return apply.call(store, diff, options)
        const { added, updated, removed } = diff
        const preserved = new Set<TLShapeId>()
        const creating = Object.values(added).filter(record => record.typeName === 'shape')
        for (const next of creating) {
            if (applied.get(next) === null || !history.owns(next) || editor.getShape(next.id)) {
                preserved.add(next.id)
                delete added[next.id]
            }
        }
        for (const prior of Object.values(removed)) {
            if (prior.typeName !== 'shape') continue
            const live = editor.getShape(prior.id)
            const expected = applied.get(prior)
            if (!live || live.meta.detached || expected === null || !history.owns(prior) ||
                !isEqual(fields(live), expected ?? fields(prior))) {
                applied.set(prior, null)
                preserved.add(prior.id)
                delete removed[prior.id]
            }
        }
        for (const [from, to] of Object.values(updated)) {
            if (from.typeName !== 'shape' || to.typeName !== 'shape') continue
            const live = editor.getShape(from.id)
            if (!live || live.type !== from.type || live.meta.detached) {
                preserved.add(from.id)
                delete updated[from.id]
                continue
            }
            // Native geometry has its own anchor and source generation check.
            if (live.meta.rmBrush) continue
            // The column is a projection of the native text journal. Once
            // typing ends, never replace it with an earlier canvas snapshot.
            if (from.type === 'device-text' && to.type === 'device-text') {
                if (editor.getEditingShapeId() !== from.id) {
                    delete updated[from.id]
                    if (!isEqual(from.props.richText, to.props.richText)) replayText(from.props.richText, to.props.richText)
                }
                continue
            }
            const target = { ...live }
            if (history.owns(from, 'pose') && !isEqual(pose(from), pose(to)) && isEqual(pose(from), pose(live))) Object.assign(target, pose(to))
            if (history.owns(from, 'props') && !isEqual(from.props, to.props) && isEqual(props(from), props(live))) target.props = to.props
            for (const key of ['index', 'opacity', 'isLocked'] as const) {
                if (key !== 'isLocked' && !history.owns(from, key)) continue
                if (!isEqual(from[key], to[key]) && isEqual(from[key], live[key])) Object.assign(target, { [key]: to[key] })
            }
            if (!history.owns(from, 'props')) preserved.add(from.id)
            if (isEqual(target, live)) delete updated[from.id]
            else updated[from.id] = [live, target]
        }
        filterReplayParents(editor, diff, preserved)
        let removedChild = false
        // A restored link must have both ends in the resulting scene.
        for (const record of [...Object.values(added), ...Object.values(updated).map(pair => pair[1])]) {
            if (record.typeName !== 'binding' || record.type !== 'arrow' || added[record.toId] ||
                (!removed[record.toId] && editor.getShape(record.toId))) continue
            const id = record.fromId
            const shape = added[id]
            const point = endpoints.get(record)
            if (shape?.typeName === 'shape' && shape.type === 'arrow' && point) {
                added[id] = { ...shape, props: { ...shape.props, [record.props.terminal]: point } }
                delete added[record.id]
            } else {
                removedChild ||= !!(added[id] || updated[id])
                preserved.add(id)
                delete added[id]
                delete updated[id]
            }
        }
        // A vanished target can exclude an arrow that supplied the second
        // child of a group. Prune the now-incomplete branch before applying.
        if (removedChild) filterReplayParents(editor, diff, preserved)
        for (const records of [added, removed]) {
            for (const binding of Object.values(records)) {
                if (binding.typeName === 'binding' && preserved.has(binding.fromId)) delete records[binding.id]
            }
        }
        for (const [binding] of Object.values(updated)) {
            if (binding.typeName === 'binding' && preserved.has(binding.fromId)) delete updated[binding.id]
        }
        replayPlacement(editor, () => apply.call(store, diff, options), diff)
        for (const shape of creating) {
            const installed = added[shape.id] && editor.getShape(shape.id)
            applied.set(shape, installed ? fields(installed) : null)
        }
    }
    store.applyDiff = guarded
    return () => {
        unsubscribe()
        if (store.applyDiff === guarded) store.applyDiff = apply
    }
}
