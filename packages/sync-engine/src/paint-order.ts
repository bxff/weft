import {
    END_MARKER, ROOT_ID, buildTree, crdtId, crdtIdEquals, crdtIdKey, imageMoveOrigin, isEndMarker, isGroup, tombstoneItem, withImageMoveOrigin,
    type CrdtId, type RmBlock, type RmDocument, type SceneImageItemBlock, type SceneLineItemBlock,
} from '@weft/rm-format'
import { RefResolver } from './refs'
import { itemRefKey, type ItemRef, type OverlayDocument, type OverlayShape, type PaintPosition } from './types'

type Item = Extract<RmBlock, { itemId: CrdtId }>
type Mark = SceneLineItemBlock | SceneImageItemBlock
type Change = { prior: OverlayShape | undefined; paint: PaintPosition | undefined }
type Run = {
    shape?: OverlayShape
    blocks: Mark[]
    paint?: PaintPosition | undefined
    prior?: Item | undefined
    rebind?: (item: ItemRef) => void
}

function compare(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0
}

/** Tldraw indices are local to a parent. A group's descendants occupy the
 * group's slot among the parent's siblings. */
function path(shape: OverlayShape, shapes: ReadonlyMap<string, OverlayShape>) {
    const result: string[] = []
    const seen = new Set<string>()
    for (;;) {
        if (seen.has(shape.shapeId)) throw Error('Cyclic canvas group')
        seen.add(shape.shapeId)
        result.push(shape.shapeId, shape.browserIndex ?? '')
        const parent = shape.parentId && shapes.get(shape.parentId)
        if (!parent || parent.kind !== 'group') return result.reverse()
        shape = parent
    }
}

function comparePath(a: string[], b: string[]) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const d = compare(a[i]!, b[i]!)
        if (d) return d
    }
    return a.length - b.length
}

/** Give each fresh record the adjacent origins it would have seen had the
 * batch been inserted one record at a time, in allocation order. The nearest
 * smaller clock on each side is already installed. No origin points into the
 * future, even for a reverse-order paste. */
function setOrigins(run: Mark[], left: CrdtId, right: CrdtId) {
    const stack: Mark[] = []
    const adjacent = (item: Mark) => {
        while (stack.length && stack.at(-1)!.itemId.part2 > item.itemId.part2) stack.pop()
        const neighbor = stack.at(-1)
        stack.push(item)
        return neighbor?.itemId
    }
    for (const item of run) item.leftId = adjacent(item) ?? left
    stack.length = 0
    for (let i = run.length - 1; i >= 0; i--) run[i]!.rightId = adjacent(run[i]!) ?? right
}

/** A user edit can move many projections and native marks together. Read the
 * original sequence once per parent and place the new records around fixed
 * neighbors. Nothing here runs when replaying or displaying an existing page. */
export class PaintEdit {
    private readonly changes = new Map<string, Change>()
    private readonly groups = new Set<string>()
    private readonly fresh = new Set<Mark>()
    private readonly native: Run[] = []

    projected(shape: OverlayShape, prior: OverlayShape | undefined, blocks: SceneLineItemBlock[], paint?: PaintPosition, review = false) {
        if (shape.state !== 'live' && !review) return
        if (shape.kind === 'group') {
            if (prior && (shape.browserIndex !== prior.browserIndex || shape.parentId !== prior.parentId)) {
                this.groups.add(shape.shapeId)
            }
            return
        }
        const change = this.changes.get(shape.shapeId)
        if (!blocks.length && !paint && shape.browserIndex === prior?.browserIndex && shape.parentId === prior?.parentId) return
        if (!prior && !shape.browserIndex && !paint && !change) return
        for (const block of blocks) this.fresh.add(block)
        if (!change) this.changes.set(shape.shapeId, { prior, paint })
        else if (paint) change.paint = paint
    }

    arranged(block: Mark, paint: PaintPosition, minted: boolean, rebind?: (item: ItemRef) => void) {
        if (minted) this.fresh.add(block)
        this.native.push({ blocks: [block], paint, ...(rebind && { rebind }) })
    }

    // The common case is one new pen stroke on top of a simple chain.
    // Prove that file order and sequence order agree without building a tree.
    private appended(doc: RmDocument, overlay: OverlayDocument) {
        if (this.native.length || this.groups.size || this.changes.size !== 1 || !this.fresh.size) return false
        const [id, change] = this.changes.entries().next().value!
        if (change.prior || change.paint?.before) return false
        const shape = overlay.shapes.at(-1)
        if (!shape || shape.shapeId !== id || shape.parentId) return false
        if (!change.paint && overlay.shapes.some(s => s !== shape && s.browserIndex && shape.browserIndex &&
            (s.browserIndex > shape.browserIndex || s.browserIndex === shape.browserIndex && s.shapeId > shape.shapeId))) return false
        const parent = this.fresh.values().next().value!.parentId
        let last = END_MARKER
        for (const block of doc.blocks) {
            if (!('itemId' in block) || !crdtIdEquals(block.parentId, parent)) continue
            if (!isEndMarker(block.rightId) || !crdtIdEquals(last, block.leftId) || block.deletedLength > 1) return false
            last = block.itemId
        }
        return true
    }

    apply(doc: RmDocument, overlay: OverlayDocument, authorUuid: string, shapes?: ReadonlyMap<string, OverlayShape>) {
        if (!this.changes.size && !this.native.length && !this.groups.size || this.appended(doc, overlay)) return
        shapes ??= new Map(overlay.shapes.map(shape => [shape.shapeId, shape]))
        if (this.groups.size) for (const shape of overlay.shapes) {
            if (!shape.parentId || shape.kind === 'group' || shape.state !== 'live' || this.changes.has(shape.shapeId)) continue
            if (path(shape, shapes).some((id, i) => i % 2 === 1 && this.groups.has(id))) {
                this.changes.set(shape.shapeId, { prior: undefined, paint: undefined })
            }
        }
        const refs = new RefResolver(doc)
        // These IDs never cross documents. Resolve portable references only
        // for requested marks, keeping the final row for each local ID.
        const ids = new Map<number, Map<number, Item>>()
        for (const block of doc.blocks) {
            if (!('itemId' in block)) continue
            const { part1, part2 } = block.itemId
            let items = ids.get(part1)
            if (!items) ids.set(part1, items = new Map())
            items.set(part2, block)
        }
        const layers = new Map<string, Run[]>()
        const enqueue = (run: Run) => {
            if (!run.blocks.length) return
            const key = crdtIdKey(run.blocks[0]!.parentId)
            if (run.blocks.some(b => crdtIdKey(b.parentId) !== key)) throw Error('Projection spans multiple native layers')
            const pending = layers.get(key)
            if (pending) pending.push(run)
            else layers.set(key, [run])
        }
        const find = (ref: ItemRef) => {
            const id = refs.toId(ref)
            return id && refs.toRef(id) ? ids.get(id.part1)?.get(id.part2) : undefined
        }
        const first = (shape: OverlayShape | undefined) => {
            for (const part of shape?.rendered ?? []) {
                if (part.items.length) return find(part.items[0]!)
            }
        }
        for (const [id, change] of this.changes) {
            const shape = shapes.get(id)
            if (!shape) continue
            const blocks = shape.rendered.flatMap(part => part.items.map(ref => {
                const item = find(ref)
                if (item?.type !== 'sceneLineItem' || !item.line || item.deletedLength) throw Error('Missing projected stroke')
                return item
            }))
            enqueue({ shape, blocks, paint: change.paint, prior: first(change.prior) })
        }
        for (const run of this.native) if (!run.blocks[0]!.deletedLength) enqueue(run)
        // Only the edited parents need sequence order. Keep group links,
        // cross-layer moves and page metadata for the usual tree resolution.
        // The full index above still resolves targets inside nested groups.
        if (!layers.size) return
        const parents = new Map<string, CrdtId>()
        const old = doc.blocks.filter(block => {
            if ('itemId' in block && this.fresh.has(block as Mark)) return false
            if (block.type === 'sceneGroupItem') parents.set(crdtIdKey(block.parentId), block.parentId)
            if (block.type !== 'sceneLineItem' || block.line?.moveId) return true
            return layers.has(crdtIdKey(block.parentId))
        })
        const tree = buildTree(old)

        const inserted = new Map<Item | undefined, Mark[]>()
        const placements: (() => void)[] = []
        const moves: { mark: Mark; moved: Mark; run: Run }[] = []
        const replaced = new Map<string, ItemRef>()
        const parentLink = new Map<string, Item>()
        // A group can have several insertion links. Use the membership
        // the reader actually displays, independent of physical file order.
        // All original links still occupy slots in orderedIds() below.
        for (const parent of parents.values()) {
            for (const [id, child] of tree.get(parent)!.children.entries()) {
                if (!isGroup(child)) continue
                const edge = ids.get(id.part1)?.get(id.part2)
                if (edge?.type !== 'sceneGroupItem' || !crdtIdEquals(edge.parentId, parent)) {
                    throw Error('Missing native group link')
                }
                parentLink.set(crdtIdKey(child.nodeId), edge)
            }
        }
        for (const [parent, runs] of layers) {
            const node = tree.get(runs[0]!.blocks[0]!.parentId)
            if (!node) throw Error('Missing native parent')
            const moving = new Set(runs.flatMap(run => run.blocks))
            const members = new Map<string, Item>()
            for (const block of old) if ('itemId' in block && crdtIdKey(block.parentId) === parent) {
                members.set(crdtIdKey(block.itemId), block)
            }
            // Each gap contains only marks involved in this edit. All other
            // marks, including unrelated pen strokes and photos, remain fixed.
            const fixed: Item[] = []
            const gaps = new Map<Item, number>()
            const left = new Map<Item | undefined, CrdtId>()
            const order = new Map<Item, number>()
            let frontier = END_MARKER
            for (const id of node.children.orderedIds()) {
                const item = members.get(crdtIdKey(id))!
                gaps.set(item, fixed.length)
                order.set(item, order.size)
                left.set(item, frontier)
                if (!item.deletedLength && !moving.has(item as Mark)) fixed.push(item)
                frontier = crdtId(id.part1, id.part2 + Math.max(1, item.deletedLength) - 1)
            }
            left.set(undefined, frontier)
            const member = (item: Item | undefined) => {
                const seen = new Set<Item>()
                while (item && !gaps.has(item)) {
                    if (seen.has(item)) return
                    seen.add(item)
                    item = parentLink.get(crdtIdKey(item.parentId))
                }
                return item
            }
            const target = (item: Item | undefined) => {
                const sibling = member(item)
                return sibling && gaps.get(sibling)
            }
            const paths = new Map<OverlayShape, string[]>()
            const key = (shape: OverlayShape) => {
                if (!paths.has(shape)) paths.set(shape, path(shape, shapes))
                return paths.get(shape)!
            }
            // The editor supplies exact neighbors, including loose ink. Other
            // callers can supply only fractional keys, as in older saved edits.
            let siblings: OverlayShape[] | undefined
            const gap = (run: Run) => {
                if (run.paint) {
                    if (!run.paint.before) return fixed.length
                    const before = member(find(run.paint.before))
                    if (before) {
                        const at = gaps.get(before)!
                        // An arrow outside a text anchor cannot split it.
                        // If both neighbors belong to that one group, the
                        // first representable slot above its target comes
                        // immediately after the group, even before empty ink.
                        if (run.shape?.kind === 'arrow' && run.paint.above &&
                            before.type === 'sceneGroupItem' && fixed[at] === before &&
                            member(find(run.paint.above)) === before) return at + 1
                        return at
                    }
                }
                const shape = run.shape
                const prior = shape && this.changes.get(shape.shapeId)?.prior
                const previous = target(run.prior)
                if (!shape || !shape.browserIndex ||
                    (prior?.browserIndex === shape.browserIndex && prior.parentId === shape.parentId)) {
                    return previous ?? fixed.length
                }
                siblings ??= overlay.shapes.filter(s => s.state === 'live' && s.browserIndex &&
                    !this.changes.has(s.shapeId) && target(first(s)) !== undefined)
                    .sort((a, b) => comparePath(key(a), key(b)))
                const next = siblings.find(s => comparePath(key(shape), key(s)) < 0)
                return next ? target(first(next))! : siblings.length === 0 && previous !== undefined ? previous : fixed.length
            }
            const slots = new Map<number, Run[]>()
            for (const run of runs) {
                const at = gap(run)
                const same = slots.get(at)
                if (same) same.push(run)
                else slots.set(at, [run])
            }
            // Reuse every untouched mark that is still in its intended slot.
            // A crossing requires a new insertion and explicit predecessor
            // deletion. Moving a key within its existing gap costs no ink.
            for (const [at, slot] of slots) {
                slot.sort((a, b) => (a.paint?.rank ?? Infinity) - (b.paint?.rank ?? Infinity) ||
                    (a.shape && b.shape ? comparePath(key(a.shape), key(b.shape)) : 0))
                // A redraw can replace several adjacent projections in one
                // gap. Preserve their native sequence even if they have no
                // browser indices, or competing inserts share the same key.
                // Explicit placement and changed group slots still take priority.
                if (slot.length > 1) {
                    const fixedSlots: number[] = []
                    const redraws: { run: Run; rank: number }[] = []
                    for (const [i, run] of slot.entries()) {
                        if (run.paint || !run.shape || !run.prior) continue
                        const prior = this.changes.get(run.shape.shapeId)?.prior
                        const rank = order.get(run.prior)
                        if (rank === undefined || !prior || prior.browserIndex !== run.shape.browserIndex ||
                            prior.parentId !== run.shape.parentId ||
                            (this.groups.size && key(run.shape).some((id, j) => j % 2 === 1 && this.groups.has(id)))) continue
                        fixedSlots.push(i)
                        redraws.push({ run, rank })
                    }
                    redraws.sort((a, b) => a.rank - b.rank)
                    for (const [i, { run }] of redraws.entries()) slot[fixedSlots[i]!] = run
                }
                let last = -1
                let pending: Mark[] = []
                const flush = (before?: Item) => {
                    if (!pending.length) return
                    const batch = pending
                    placements.push(() => setOrigins(batch, left.get(before)!, before?.itemId ?? END_MARKER))
                    const others = inserted.get(before)
                    if (others) others.push(...pending)
                    else inserted.set(before, pending)
                    pending = []
                }
                for (const run of slot) {
                    for (const mark of run.blocks) {
                        if (this.fresh.has(mark)) {
                            pending.push(mark)
                        } else if (gaps.get(mark) === at && order.get(mark)! > last) {
                            flush(mark)
                            last = order.get(mark)!
                            run.rebind?.(refs.toRef(mark.itemId)!)
                        } else {
                            const moved = copyForMove(mark)
                            moves.push({ mark, moved, run })
                            pending.push(moved)
                        }
                    }
                }
                flush(fixed[at])
            }
        }
        if (moves.length) {
            // Allocate once, before erasing anything, even for a label with
            // thousands of strokes or a page nearing the reserved clocks.
            const first = doc.nextId(authorUuid, moves.length)
            for (const [i, { mark, moved, run }] of moves.entries()) {
                const id = crdtId(first.part1, first.part2 + i)
                moved.itemId = id
                if (moved.type === 'sceneImageItem') moved.image!.timestamp = id
                else moved.line!.timestamp = id
                const ref = { authorUuid: authorUuid.toLowerCase(), clock: id.part2 }
                replaced.set(itemRefKey(refs.toRef(mark.itemId)!), ref)
                run.rebind?.(ref)
                tombstoneItem(mark)
            }
        }
        for (const place of placements) place()
        if (replaced.size) {
            for (const shape of overlay.shapes) {
                if (!this.changes.has(shape.shapeId)) continue
                shape.rendered = shape.rendered.map(part => ({
                    ...part, items: part.items.map(ref => replaced.get(itemRefKey(ref)) ?? ref),
                }))
            }
        }
        if (!inserted.size) return
        // Replay emits items by parent. Match that layout for a single
        // fresh projection without changing its origins or the relative
        // file order of any existing records.
        const tail = inserted.get(undefined)
        const change = this.changes.size === 1 && this.changes.values().next().value
        if (tail && inserted.size === 1 && change && !change.prior && change.paint?.before === null &&
            !this.native.length && !this.groups.size && !moves.length && tail.length === this.fresh.size) {
            const before = nextParentItem(doc.blocks, tail, parentLink)
            if (before) {
                inserted.delete(undefined)
                inserted.set(before, tail)
            }
        }
        // Keep old file blocks in exactly their prior order. Leave the file
        // frontier usable for subsequent native append operations.
        const placed = new Set([...inserted.values()].flat())
        const ordered: RmBlock[] = []
        for (const block of doc.blocks) {
            if ('itemId' in block) {
                if (placed.has(block as Mark)) continue
                for (const added of inserted.get(block) ?? []) ordered.push(added)
            }
            ordered.push(block)
        }
        for (const added of inserted.get(undefined) ?? []) ordered.push(added)
        doc.blocks.length = 0
        for (const block of ordered) doc.blocks.push(block)
    }
}

function nextParentItem(blocks: RmBlock[], tail: Mark[], parents: ReadonlyMap<string, Item>): Item | undefined {
    const first = tail[0]!
    const start = blocks.length - tail.length
    if (!tail.every((row, i) => blocks[start + i] === row && row.type === 'sceneLineItem' &&
        row.line && !row.line.moveId && !row.deletedLength && crdtIdEquals(row.parentId, first.parentId) &&
        isEndMarker(row.rightId))) return
    let next: Item | undefined
    for (let i = start - 1; i >= 0; i--) {
        const row = blocks[i]!
        // Keep unknown anchors and image registries adjacent. Historical
        // moves compete only with other moves of the same origin. Fresh
        // unlinked IDs are allocated above every old ID and move origin.
        if (row.type === 'sceneGroupItem') {
            // Leave each membership and its descendants in their original
            // order. Never step ahead of the target layer's own membership.
            if (row.version.min !== 1 || row.version.current !== 1) return
            if (!crdtIdEquals(row.parentId, ROOT_ID) && !parents.has(crdtIdKey(row.parentId))) return
            const node = row.nodeId
            if (node === null) {
                if (!row.deletedLength) return
            } else if (row.deletedLength || isEndMarker(node) || crdtIdEquals(node, ROOT_ID) ||
                crdtIdEquals(node, row.parentId) || crdtIdEquals(node, first.parentId)) return
        } else if (row.type === 'sceneLineItem') {
            if (row.version.current > 2) return
        } else if (row.type !== 'sceneTombstoneItem' || row.__wireType !== undefined || row.version.current > 1) return
        if (row.version.min > row.version.current || row.headerExtension?.length ||
            row.extraData.length || row.extraValueData.length) return
        if (crdtIdEquals(row.parentId, first.parentId)) {
            if (row.type === 'sceneLineItem' && row.line && !row.line.moveId &&
                !row.deletedLength && crdtIdEquals(row.itemId, first.leftId)) return next
            return
        }
        next = row
    }
}

function copyForMove(block: Mark): Mark {
    if (block.type === 'sceneImageItem') {
        const origin = imageMoveOrigin(block.extraValueData) ?? block.itemId
        const extra = withImageMoveOrigin(block.extraValueData, origin)
        return { ...block, image: { ...block.image! }, extraValueData: extra }
    }
    return { ...block, line: { ...block.line!, moveId: block.line!.moveId ?? block.itemId } }
}
