import {
    RmDocument,
    DataStream,
    TagType,
    writeBlocks,
    Pen,
    crdtId,
    crdtIdEquals,
    isEndMarker,
    crdtIdKey,
    lww,
    uuidToBytesLE,
    createRootText,
    insertText,
    insertFormatCode,
    deleteText,
    setParagraphStyle,
    type CrdtId,
    type Point,
    type Line,
    type Image,
    bytesToUuidLE,
    type SceneImageItemBlock,
    type SceneLineItemBlock,
    type SceneGroupItemBlock,
} from '@weft/rm-format'
import { tldrawColorToPenColor, type InkStroke } from '@weft/rm-ink/pure'
import { RefResolver } from './refs'
import { sameBytes } from './storage'
import { compareVersion, currentObjectVersion, mergeBrowserOrder, mergeShapeOpacity } from './ops'
import { itemRefKey, type ItemRef, type OpVersion, type OverlayDocument, type OverlayShape, type RenderedPart } from './types'

export interface ProjectedPart {
    partKey: string
    strokes: InkStroke[]
}

/** Stable cross-file layer address: author 0 (system) has no uuid. */
export interface LayerRef {
    authorUuid: string | null
    clock: number
}

export function layerRefToId(doc: RmDocument, ref: LayerRef): CrdtId | null {
    // An author and node record can outlive the layer's group membership.
    const slot = ref.authorUuid === null ? 0 : [...doc.authorTable()].find(
        ([, uuid]) => uuid.toLowerCase() === ref.authorUuid?.toLowerCase(),
    )?.[0]
    return doc.layers().find(({ nodeId }) => nodeId.part1 === slot && nodeId.part2 === ref.clock)?.nodeId ?? null
}

export function hasLayer(doc: RmDocument, ref: LayerRef) {
    return layerRefToId(doc, ref) !== null
}

export function layerIdToRef(doc: RmDocument, id: CrdtId): LayerRef {
    if (id.part1 === 0) return { authorUuid: null, clock: id.part2 }
    const uuid = doc.authorTable().get(id.part1)
    return { authorUuid: uuid?.toLowerCase() ?? null, clock: id.part2 }
}

export type LocalOp =
    | {
          type: 'upsert-shape'
          shape: Omit<OverlayShape, 'rendered' | 'state'>
          parts: ProjectedPart[]
          /** Target layer; omitted = the document's default (first) layer. */
          layer?: LayerRef
          onNewLayer?: true
          /** Check wire samples as well as the quantized part hash before reuse. */
          exactProjection?: true
      }
    | { type: 'set-opacity'; shapeId: string; opacity: number; version: OpVersion }
    | { type: 'set-browser-index'; shapeId: string; from?: string; index: string; version: OpVersion }
    | { type: 'remove-shape'; shapeId: string; version: OpVersion }
    | {
          /** Detached resolution: forget the overlay shape but KEEP its
           *  surviving strokes on the page as plain ink. */
          type: 'release-shape'
          shapeId: string
          version: OpVersion
      }
    | { type: 'paste-ink'; source: Line; onNewLayer?: true; layer?: LayerRef; argb?: number | undefined }
    | { type: 'restore-ink' | 'copy-ink'; item: ItemRef; source: Line | Image; argb?: number | undefined }
    | { type: 'remove-ink'; items: ItemRef[] }
    | {
          /** Native move: offset original samples for a translation, or use
           * baked points for a general transform. Both use native page units. */
          type: 'transform-ink'
          /** Preserve f32 translation even for imports with a newer minimum reader. */
          exactTranslation?: true
          items: { ref: ItemRef; points: Point[]; translation?: { x: number; y: number } }[]
      }
    | { type: 'create-layer'; label: string }
    | { type: 'set-layer-visible'; layer: LayerRef; visible: boolean }
    | {
          /** The notebook commits the image and its placement together. */
          type: 'insert-image'
          /** Canonical uuid string naming the asset. */
          assetUuid: string
          /** e.g. `${assetUuid}.png` — must exist in the page asset dir. */
          filename: string
          /** 4 corners x (x, y, u, v), ink units. */
          vertices: number[]
          /** Target layer; omitted = the document's default (first) layer. */
          layer?: LayerRef
      }
    | {
          /** Move/resize an embedded image: tombstone + re-append with new
           *  placement — the device-native move pattern (xochitl does the
           *  same; in-place value mutation of a CRDT item is not). */
          type: 'move-image'
          item: ItemRef
          /** 4 corners x (x, y, u, v), ink units. */
          vertices: number[]
      }
    | {
          type: 'edit-root-text'
          /** Create the column first (pages with no text; device defaults). */
          create?: { posX?: number; posY?: number; width?: number }
          /** Either a text run or a chain of inline format codes (1/2 bold
           *  on/off, 3/4 italic on/off) inserted after `afterKey`. */
          inserts?: { afterKey: string | null; text?: string; codes?: number[] }[]
          deleteKeys?: string[]
          /** [anchor char key, ParagraphStyle, wire extra bytes (size /
           *  indent property pairs) or undefined, native indent override?] LWW sets.
           * A persisted boolean uses the legacy clear-indent flag. */
          styles?: [anchor: string, style: number, extra?: number[] | undefined, indent?: number | null | boolean][]
      }

export type ImageMoveOp = Extract<LocalOp, { type: 'move-image' }>
export type NativePlacement = Extract<LocalOp, { type: 'restore-ink' | 'copy-ink' }>
export type NativeReplacement = ImageMoveOp | NativePlacement | Extract<LocalOp, { type: 'paste-ink' }>

export interface ApplyOptions {
    authorUuid: string
    /** On a fork the canvas planned new IDs for its previous writer. */
    plannedAuthor?: string
    pen?: Pen | undefined
}

export type InkTransform = Extract<LocalOp, { type: 'transform-ink' }>['items'][number]

export interface ApplyResult {
    nativeIds?: Map<NativeReplacement | InkTransform, ItemRef>
}

type Inputs = { doc: RmDocument; overlay: OverlayDocument }

/** An edit may span several objects, such as an arrow and the labels it
 * connects. Compare those objects and their native strokes as one set.
 * Mint new IDs only when applying the edit to the latest page. */
export function sameEditInputs(before: Inputs, after: Inputs, ops: LocalOp[]) {
    // A batch can refer to IDs that its first operation will allocate.
    // Use its exact starting page when a concurrent save could change them.
    if (ops.length > 1 && !ops.every(op => 'shapeId' in op || (op.type === 'upsert-shape' && !op.layer))) return false
    const ids = new Set<string>(), items = new Set<string>()
    for (const op of ops) {
        if (op.type === 'restore-ink' || op.type === 'copy-ink') return false
        if ('layer' in op && op.layer && !hasLayer(after.doc, op.layer)) return false
        if ('shapeId' in op) ids.add(op.shapeId)
        if (op.type === 'upsert-shape') {
            ids.add(op.shape.shapeId)
            const links = (op.shape.props as { weftArrowLinks?: { toId: string }[] })?.weftArrowLinks
            if (op.shape.kind === 'arrow' && Array.isArray(links)) for (const link of links) ids.add(link.toId)
        }
        if (op.type === 'remove-ink') for (const item of op.items) items.add(itemRefKey(item))
        if (op.type === 'transform-ink') for (const item of op.items) items.add(itemRefKey(item.ref))
    }
    // A peer can claim or release a line without changing its native bytes.
    // Include both owners before comparing the gesture's inputs.
    if (items.size) {
        for (const { overlay } of [before, after]) {
            for (const shape of overlay.shapes) {
                if (shape.rendered.some(part => part.items.some(ref => items.has(itemRefKey(ref))))) ids.add(shape.shapeId)
            }
        }
    }
    const objects = (overlay: OverlayDocument) => {
        const shapes = overlay.shapes.filter(s => ids.has(s.shapeId))
        for (const s of shapes) for (const part of s.rendered) for (const item of part.items) items.add(itemRefKey(item))
        return JSON.stringify([shapes, Array.from(ids, id => overlay.tombstones?.[id])])
    }
    if (objects(before.overlay) !== objects(after.overlay)) return false
    // Text anchors and layer IDs use the original numeric author slots.
    const authors = after.doc.authorTable()
    for (const [slot, uuid] of before.doc.authorTable()) if (authors.get(slot) !== uuid) return false
    const inputs = (doc: RmDocument) => {
        const refs = new RefResolver(doc)
        return writeBlocks(doc.blocks.filter(block => {
            if (block.type === 'authorIds') return false
            if (block.type !== 'sceneLineItem') return true
            const ref = refs.toRef(block.itemId)
            return !ref || items.has(itemRefKey(ref))
        }))
    }
    return sameBytes(inputs(before.doc), inputs(after.doc))
}

export function applyOps(
    doc: RmDocument,
    overlay: OverlayDocument,
    ops: LocalOp[],
    opts: ApplyOptions,
): ApplyResult {
    if (ops.length > 1) {
        const existing = new Set(overlay.shapes.map((shape) => shape.shapeId))
        const freshShapes = ops.every((op) => {
            if (op.type !== 'upsert-shape' || op.layer || existing.has(op.shape.shapeId)) return false
            existing.add(op.shape.shapeId)
            return true
        })
        const parent = freshShapes ? doc.defaultLayerId() : null
        if (parent) {
            return doc.withLineAppender(opts.authorUuid, (_append, appendBatch) =>
                applyLocalOps(doc, overlay, ops, opts, (lines) => appendBatch(lines, parent)))
        }
    }
    return applyLocalOps(doc, overlay, ops, opts)
}

function writeInkColor(block: SceneLineItemBlock, argb?: number) {
    if (argb === undefined) return
    const data = new DataStream()
    data.writeTag(8, TagType.Byte4)
    data.writeUint32(argb)
    block.extraValueData = data.getBytes()
}

type PaintItem = SceneLineItemBlock | SceneImageItemBlock

// Give each placement its own gap next to its tombstone.
// Adjacent strokes can then move independently, even if a tablet rewrites
// the file in author order. Only use a scene edge with direct origin proof.
function paintOrder(doc: RmDocument) {
    type Origin = PaintItem | SceneGroupItemBlock
    const ends = new Map<string, CrdtId>()
    const slots = new Map<string, Origin | null>()
    const after = new Set<string>()
    const rank = new Map<string, number>()
    const items = new Map<string, Origin | null>()
    let tree: ReturnType<RmDocument['tree']> | undefined

    function index(parentId: CrdtId, appended: PaintItem) {
        if (!tree) {
            const counts = new Map<string, number>()
            for (const block of doc.blocks) {
                if (!('itemId' in block)) continue
                const id = crdtIdKey(block.itemId)
                const parent = crdtIdKey(block.parentId)
                const prior = counts.get(parent) ?? 0
                rank.set(id, prior)
                if (!block.deletedLength) counts.set(parent, prior + 1)
                if (block.type === 'sceneTombstoneItem' && block.deletedLength) continue
                const paint = block.type === 'sceneLineItem' || block.type === 'sceneImageItem'
                const group = block.type === 'sceneGroupItem' && block.nodeId !== null && !block.deletedLength
                items.set(id, (paint || group) && !items.has(id) ? block : null)
            }
            tree = doc.tree()
        }
        const order = (tree.get(parentId)?.children.orderedIds() ?? [])
            .map(id => items.get(crdtIdKey(id))).filter(block => block !== appended && block !== undefined)
        if (order.length < 2) return
        const linked = (a: Origin, b: Origin) => crdtIdEquals(b.leftId, a.itemId) || crdtIdEquals(a.rightId, b.itemId)
        const run = order.filter(b => !b || b.deletedLength <= 1)
        const chain = run.every((b, i) => b && b.type !== 'sceneGroupItem' && (!i || linked(run[i - 1]!, b)))
        // An unknown first gap (for example a compact erase) cannot
        // prove a predecessor. Use the successor for the entire layer
        // so two adjacent moves never claim the same gap.
        const first = order[0]
        const forced = chain && run.length === order.length && first && isEndMarker(first.leftId)
        if (forced) slots.set(crdtIdKey(first.itemId), null)
        else {
            after.add(crdtIdKey(parentId))
            // A tablet sorting by writer can put a lower stroke last in the file.
            const last = run.at(-1)
            if (chain && last && isEndMarker(last.rightId)) slots.set(crdtIdKey(last.itemId), null)
        }
        const positions = chain ? run : order
        let next: Origin | null | undefined
        for (let i = positions.length - 1; i > 0; --i) {
            const left = positions[i - 1]
            let right = positions[i]
            if (!right?.deletedLength) next = right
            if (left && next && linked(left, next)) right = next
            if (!left || !right || left.type === 'sceneGroupItem' || left.deletedLength > 1 || !linked(left, right)) continue
            const to = crdtIdKey(right.itemId)
            const from = crdtIdKey(left.itemId)
            // Writer sorting can move a bounded placement away from the
            // record on its right. The stored split still proves the edge.
            const previous = items.get(crdtIdKey(left.leftId))
            const split = crdtIdEquals(left.rightId, right.itemId) && previous?.deletedLength === 1 &&
                crdtIdEquals(previous.parentId, parentId) && linked(previous, right)
            if (chain || split || rank.get(to) === rank.get(from)! + (left.deletedLength ? 0 : 1)) slots.set(forced ? to : from, forced ? left : right)
        }
    }

    return (erased: PaintItem, replacement: PaintItem) => {
        const parent = crdtIdKey(erased.parentId)
        // The batch allocator assumes every new item goes at the end.
        replacement.leftId = ends.get(parent) ?? replacement.leftId
        if (!ends.has(parent)) index(erased.parentId, replacement)
        const target = crdtIdKey(erased.itemId)
        const neighbor = slots.get(target)
        if (neighbor === undefined || doc.blocks.at(-1) !== replacement || erased.deletedLength !== 1) {
            ends.set(parent, replacement.itemId)
            return
        }
        if (neighbor === null && after.has(parent)) {
            replacement.leftId = erased.itemId
            ends.set(parent, replacement.itemId)
            slots.set(crdtIdKey(replacement.itemId), null)
            return
        }
        ends.set(parent, replacement.leftId)
        const right = after.has(parent) && neighbor ? neighbor : erased
        replacement.leftId = after.has(parent) ? erased.itemId : neighbor?.itemId ?? erased.leftId
        replacement.rightId = right.itemId
        slots.set(target, replacement)
        slots.set(crdtIdKey(replacement.itemId), neighbor)
        doc.blocks.pop()
        doc.blocks.splice(doc.blocks.indexOf(right), 0, replacement)
    }
}

function applyLocalOps(
    doc: RmDocument,
    overlay: OverlayDocument,
    ops: LocalOp[],
    opts: ApplyOptions,
    appendFresh?: (lines: Line[]) => SceneLineItemBlock[],
): ApplyResult {
    const result: ApplyResult = {}
    let newLayer: CrdtId | undefined
    let groups: Set<string> | undefined
    // The fork starts on the same page, so clocks are unchanged. Rebind
    // only references minted within this batch. Keep all older authors.
    const high = opts.plannedAuthor ? doc.maxClock() : Infinity
    const planned = opts.plannedAuthor && [...doc.authorTable()].find(([, name]) => name === opts.plannedAuthor)?.[0]
    const resolve = <T extends LayerRef>(ref: T) =>
        ref.clock > high && ref.authorUuid === opts.plannedAuthor ? { ...ref, authorUuid: opts.authorUuid } : ref
    const upsert = (shape: OverlayShape, existing: OverlayShape | undefined) => {
        if (existing) overlay.shapes = overlay.shapes.map(current => current === existing ? shape : current)
        else overlay.shapes.push(shape)
    }
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!
        switch (op.type) {
            case 'set-opacity':
            case 'set-browser-index': {
                const existing = overlay.shapes.find(shape => shape.shapeId === op.shapeId)
                if (!existing || ('from' in op && op.from !== undefined && existing.browserIndex !== op.from)) break
                const deleted = overlay.tombstones?.[op.shapeId]
                const next = op.type === 'set-opacity'
                    ? mergeShapeOpacity(existing, { kind: existing.kind, opacity: op.opacity, version: op.version }, deleted)
                    : mergeBrowserOrder(existing, { browserIndex: op.index, version: op.version }, deleted)
                if (next !== existing) upsert(next, existing)
                break
            }
            case 'upsert-shape': {
                const currentVersion = currentObjectVersion(overlay, op.shape.shapeId)
                const existing = overlay.shapes.find((s) => s.shapeId === op.shape.shapeId)
                const deletedAt = overlay.tombstones?.[op.shape.shapeId]
                if (currentVersion !== null && compareVersion(op.shape.version, currentVersion) <= 0) {
                    if (existing) {
                        const ordered = op.shape.browserIndexVersion ? mergeBrowserOrder(existing, op.shape, deletedAt) : existing
                        const next = mergeShapeOpacity(ordered, op.shape, deletedAt)
                        if (next !== existing) upsert(next, existing)
                    }
                    break
                }
                // A second projection would duplicate the ink. A detached
                // shape is being reattached and needs new native lines.
                if (
                    existing &&
                    existing.state !== 'detached' &&
                    !op.exactProjection && op.shape.renderRevision !== '' &&
                    existing.renderRevision === op.shape.renderRevision
                ) {
                    // Opacity affects the browser only. Keep the accepted native refs.
                    const edited = mergeShapeOpacity({ ...op.shape, rendered: existing.rendered, state: 'live' }, existing, deletedAt)
                    const opacityWritten = edited.opacity !== undefined && (existing.opacity === undefined ||
                        compareVersion(edited.opacityVersion ?? edited.version, existing.opacityVersion ?? existing.version) > 0)
                    // A later edit can return to this projection on another branch.
                    // Its declared field writers still win. Legacy projections
                    // from the same writer can remain a no-op.
                    if (edited.propsVersion || edited.poseVersion || opacityWritten ||
                        edited.coordinateSpace !== existing.coordinateSpace || edited.version.actor !== existing.version.actor) {
                        upsert(mergeBrowserOrder(edited, existing, deletedAt), existing)
                    } else {
                        const next = mergeBrowserOrder(existing, op.shape, deletedAt)
                        if (next !== existing && next.browserIndex !== existing.browserIndex) upsert(next, existing)
                    }
                    break
                }
                if (op.onNewLayer && (!newLayer || op.layer)) throw Error('Expected a layer created in this batch')
                const parentId = op.onNewLayer ? newLayer : op.layer ? (layerRefToId(doc, resolve(op.layer)) ?? undefined) : undefined
                // PER-PART incremental re-mint: a part
                // whose contentHash is unchanged REUSES its already-minted
                // strokes — no tombstone, no re-add — so a one-character text
                // edit costs ~one glyph, not the whole shape. Reuse requires:
                //   - same partKey with an equal contentHash (hash covers
                //     geometry AND style),
                //   - every existing item still LIVE in the doc (a device
                //     erase voids the part: reusing it would claim provenance
                //     the rm no longer has),
                //   - the same target layer (a layer move must re-mint so the
                //     strokes actually move).
                const reused = new Map<string, RenderedPart>()
                if (existing && existing.state !== 'detached') {
                    const resolver = new RefResolver(doc)
                    const incoming = new Map(op.parts.map(p => [p.partKey, p.strokes]))
                    const targetParent = parentId ?? doc.defaultLayerId()
                    for (const part of existing.rendered) {
                        if (part.contentHash === undefined) continue
                        const strokes = incoming.get(part.partKey)
                        if (!strokes || hashStrokes(strokes) !== part.contentHash) continue
                        if (op.exactProjection && strokes.length !== part.items.length) continue
                        let allLive = part.items.length > 0
                        let sameLayer = true
                        for (const [i, ref] of part.items.entries()) {
                            const id = resolver.toId(ref)
                            const block = id ? doc.findLineItem(id) : null
                            if (!block || block.deletedLength > 0 ||
                                (op.exactProjection && (!block.line || !matchesProjectedStroke(block.line, strokes[i]!, opts.pen)))) {
                                allLive = false
                                break
                            }
                            if (
                                targetParent &&
                                crdtIdKey(block.parentId) !== crdtIdKey(targetParent)
                            ) {
                                sameLayer = false
                                break
                            }
                        }
                        if (allLive && sameLayer) reused.set(part.partKey, part)
                    }
                    // PAINT ORDER (device = doc block order): fresh strokes
                    // append at the frontier, so a re-minted part would paint
                    // ABOVE any reused part that follows it in op.parts order
                    // (fill over contour, contour over label). Reuse therefore
                    // only a PREFIX of the paint-ordered parts: from the first
                    // changed part onward, everything re-mints, restoring the
                    // relative order. Typing (append at the end) keeps the
                    // full win; style edits on early parts fall back safely.
                    let prefixIntact = true
                    for (const part of op.parts) {
                        if (!reused.has(part.partKey)) prefixIntact = false
                        else if (!prefixIntact) reused.delete(part.partKey)
                    }
                }
                // Batch-mint the strokes of CHANGED/NEW parts in one append (one
                // clock+frontier computation, not one per stroke — the page
                // -build O(n^2) hot path). Remember each part's stroke count
                // so we can slice the minted blocks back per part.
                const freshParts = op.parts.filter((p) => !reused.has(p.partKey))
                // 2dp coords at the MINT: the float64 repr of projected
                // points carries ~17 digits of noise per axis (~100B/point on
                // the wire). 0.01 ink units is ~3µm on device; hashStrokes
                // quantizes at 0.1, so part-reuse hashes are unaffected.
                // Rounding is safe ONLY here, where the rounded value becomes
                // the item's canonical origin everywhere (2dp survives the
                // float32 store round-trip bit-exactly).
                const flatStrokes = freshParts
                    .flatMap((p) => p.strokes)
                    .map((s) => ({
                        ...s,
                        points: s.points.map((pt) => ({
                            ...pt,
                            x: Math.round(pt.x * 100) / 100,
                            y: Math.round(pt.y * 100) / 100,
                        })),
                    }))
                const lines = flatStrokes.map((stroke): Line => ({
                    kind: 'line' as const,
                    // per-stroke pen (e.g. highlighter) overrides the
                    // session default; both fall back to the marker
                    tool: stroke.pen ?? opts.pen ?? Pen.MARKER_2,
                    color: tldrawColorToPenColor(stroke.color),
                    thicknessScale: 2,
                    startingLength: 0,
                    timestamp: { part1: 0, part2: 1 }, // replaced by appendLines
                    moveId: null,
                    points: stroke.points,
                }))
                const blocks = appendFresh ? appendFresh(lines) : doc.appendLines(lines, {
                    authorUuid: opts.authorUuid, ...(parentId ? { parentId } : {}),
                })
                const resolver = new RefResolver(doc) // author table stable post-append
                if (existing) {
                    // Native Undo can free a clock still named by the old overlay.
                    const firstNew = blocks[0]?.itemId.part2 ?? Infinity
                    for (const part of existing.rendered) {
                        if (reused.has(part.partKey)) continue
                        for (const ref of part.items) {
                            const id = resolver.toId(ref)
                            if (id && id.part2 < firstNew) doc.tombstone(id)
                        }
                    }
                }
                const freshRendered = new Map<string, RenderedPart>()
                let cursor = 0
                for (const part of freshParts) {
                    const items: ItemRef[] = []
                    for (let i = 0; i < part.strokes.length; i++) {
                        const ref = resolver.toRef(blocks[cursor++]!.itemId)
                        if (ref) items.push(ref)
                    }
                    freshRendered.set(part.partKey, {
                        partKey: part.partKey,
                        items,
                        contentHash: hashStrokes(part.strokes),
                    })
                }
                // rendered follows op.parts order; reused parts carry their refs
                const rendered: RenderedPart[] = op.parts.map(
                    (p) => reused.get(p.partKey) ?? freshRendered.get(p.partKey)!,
                )
                const next = mergeBrowserOrder(mergeShapeOpacity({ ...op.shape, rendered, state: 'live' }, existing, deletedAt), existing, deletedAt)
                upsert(next, existing)
                break
            }
            case 'remove-shape':
            case 'release-shape': {
                const { shapeId, version } = op
                const previous = overlay.tombstones?.[shapeId]
                if (previous && compareVersion(version, previous) <= 0) break
                overlay.tombstones ??= {}
                overlay.tombstones[shapeId] = version
                const existing = overlay.shapes.find(s => s.shapeId === shapeId)
                if (!existing) break
                if (compareVersion(version, existing.version) < 0) {
                    // A late deletion ends the previous lifetime. Keep a
                    // newer shape but discard its inherited opacity and order.
                    const next = mergeBrowserOrder(mergeShapeOpacity(existing, undefined, version), undefined, version)
                    if (next !== existing) upsert(next, existing)
                    break
                }
                if (op.type === 'remove-shape') {
                    const resolver = new RefResolver(doc)
                    for (const part of existing.rendered) {
                        for (const ref of part.items) {
                            const id = resolver.toId(ref)
                            if (id) doc.tombstone(id)
                        }
                    }
                }
                overlay.shapes = overlay.shapes.filter(s => s !== existing)
                break
            }
            case 'insert-image': {
                let info = doc.blocks.find(b => b.type === 'sceneImageInfo')
                const registered = info?.images.some(img => img.uuid === op.assetUuid)
                const first = doc.nextId(opts.authorUuid, registered ? 1 : 2)
                if (!registered) {
                    if (!info) {
                        info = {
                            type: 'sceneImageInfo', version: { min: 3, current: 3 },
                            extraData: new Uint8Array(0), images: [],
                        }
                        doc.blocks.push(info)
                    }
                    info.images.push({
                        uuid: op.assetUuid,
                        filename: lww(first, op.filename),
                        flags: lww(first, new Uint8Array([17, 0])),
                    })
                }
                const placement = registered ? first : crdtId(first.part1, first.part2 + 1)
                doc.appendImage(
                    {
                        kind: 'image',
                        uuid: lww(placement, uuidToBytesLE(op.assetUuid)),
                        timestamp: crdtId(0, 0), // set by appendImage
                        vertices: [...op.vertices],
                        indices: [0, 1, 2, 2, 3, 0],
                        filename: op.filename,
                    },
                    (() => {
                        const parentId = op.layer ? layerRefToId(doc, resolve(op.layer)) : null
                        return { authorUuid: opts.authorUuid, ...(parentId ? { parentId } : {}) }
                    })(),
                )
                break
            }
            case 'paste-ink': {
                if (op.onNewLayer && (!newLayer || op.layer)) throw Error('Expected a layer created in this batch')
                const parentId = op.onNewLayer ? newLayer : op.layer && layerRefToId(doc, resolve(op.layer))
                if (op.layer && !parentId) break
                const line = doc.appendLine(op.source, { authorUuid: opts.authorUuid, ...(parentId && { parentId }) })
                writeInkColor(line, op.argb)
                result.nativeIds ??= new Map()
                result.nativeIds.set(op, { authorUuid: opts.authorUuid, clock: line.itemId.part2 })
                break
            }
            case 'copy-ink':
            case 'restore-ink':
            case 'move-image': {
                const resolver = new RefResolver(doc)
                const authorUuid = resolve(op.item).authorUuid.toLowerCase()
                const matches = doc.blocks.filter(block =>
                    'itemId' in block && block.itemId?.part2 === op.item.clock &&
                    resolver.toRef(block.itemId)?.authorUuid === authorUuid,
                )
                const [block] = matches
                if (op.type !== 'move-image') {
                    // Duplicate and Undo create independent placements in the
                    // original layer. Neither changes the previous item.
                    const { source } = op
                    if (matches.length !== 1 || !block || !('deletedLength' in block) ||
                        (op.type === 'restore-ink' && !block.deletedLength) ||
                        block.type !== (source.kind === 'line' ? 'sceneLineItem' : 'sceneImageItem')) break
                    groups ??= new Set([...doc.tree().walk()].flatMap(([, item]) =>
                        item.kind === 'group' ? [crdtIdKey(item.nodeId)] : []))
                    if (!groups.has(crdtIdKey(block.parentId))) break
                    if (source.kind === 'image' && !doc.blocks.some(b => b.type === 'sceneImageInfo' &&
                        b.images.some(i => i.uuid === bytesToUuidLE(source.uuid.value) && i.filename.value === source.filename))) break
                    const owner = { authorUuid: opts.authorUuid, parentId: block.parentId }
                    const restored = source.kind === 'line' ? doc.appendLine({ ...source, moveId: null }, owner)
                        : doc.appendImage(source, owner)
                    if (restored.type === 'sceneLineItem') writeInkColor(restored, op.argb)
                    if (op.type === 'restore-ink') paintOrder(doc)(block, restored)
                    result.nativeIds ??= new Map()
                    result.nativeIds.set(op, { authorUuid: opts.authorUuid, clock: restored.itemId.part2 })
                    break
                }
                if (matches.length !== 1 || block?.type !== 'sceneImageItem' || block.deletedLength || !block.image) break
                const image = block.image
                const moved = doc.appendImage(
                    { ...image, vertices: [...op.vertices] },
                    { authorUuid: opts.authorUuid, parentId: block.parentId },
                )
                doc.tombstone(block.itemId)
                paintOrder(doc)(block, moved)
                result.nativeIds ??= new Map()
                result.nativeIds.set(op, { authorUuid: opts.authorUuid, clock: moved.itemId.part2 })
                break
            }
            case 'edit-root-text': {
                const parseKey = (key: string): CrdtId => {
                    const [a, b] = key.split(':').map(Number)
                    return crdtId(b! > high && a === planned ? doc.resolveAuthor(opts.authorUuid) : a!, b!)
                }
                // Resolve every input against the starting view, before any
                // writes. Internally chained format codes mint their own ids.
                const anchors = op.inserts?.map(ins => ins.afterKey ? parseKey(ins.afterKey) : null)
                const deleted = op.deleteKeys?.map(key => parseKey(key))
                const styles = op.styles?.map(([key, ...style]) => [parseKey(key), ...style] as const)
                if (op.create && !doc.rootTextBlock) createRootText(doc, op.create)
                for (const [i, ins] of (op.inserts ?? []).entries()) {
                    let after = anchors![i]!
                    if (ins.text !== undefined) {
                        insertText(doc, after, ins.text, { authorUuid: opts.authorUuid })
                    }
                    for (const code of ins.codes ?? []) {
                        // chain: each code lands right after the previous one
                        after = insertFormatCode(doc, after, code, {
                            authorUuid: opts.authorUuid,
                        })
                    }
                }
                if (deleted?.length) deleteText(doc, deleted)
                for (const [key, style, extra, storedIndent] of styles ?? []) {
                    const indent = typeof storedIndent === 'boolean'
                        ? storedIndent ? null : undefined
                        : storedIndent
                    setParagraphStyle(doc, key, style, {
                        authorUuid: opts.authorUuid,
                        ...(extra?.length ? { extra: new Uint8Array(extra) } : {}),
                        ...(indent !== undefined ? { indent } : {}),
                    })
                }
                break
            }
            case 'create-layer': {
                newLayer = doc.createLayer(op.label, { authorUuid: opts.authorUuid })
                break
            }
            case 'set-layer-visible': {
                const id = layerRefToId(doc, resolve(op.layer))
                if (id) doc.setLayerVisible(id, op.visible, { authorUuid: opts.authorUuid })
                break
            }
            case 'remove-ink': {
                const resolver = new RefResolver(doc)
                for (const ref of op.items) {
                    const id = resolver.toId(resolve(ref))
                    if (id) doc.tombstone(id)
                }
                break
            }
            case 'transform-ink': {
                // Adjacent journal entries can share allocation. Other ops
                // can mint IDs or change the file-order frontier.
                const place = paintOrder(doc)
                let move = op
                let resolver = new RefResolver(doc)
                let registered = false
                doc.withLineAppender(opts.authorUuid, (append) => {
                    while (true) {
                        // Registration is visible to the next intent. The
                        // current intent keeps its starting author table.
                        const sourceRefs = resolver
                        for (const it of move.items) {
                            const id = sourceRefs.toId(resolve(it.ref))
                            if (!id) continue
                            const block = doc.findLineItem(id)
                            if (!block || block.deletedLength > 0 || !block.line) continue
                            const translation = (move.exactTranslation || block.version.min === 0) && block.version.current === 2 &&
                                block.extraData.length === 0 && (move.exactTranslation || block.extraValueData.length === 0) ? it.translation : undefined
                            const points = translation
                                ? block.line.points.map((point) => ({
                                    ...point,
                                    x: Math.fround(point.x + translation.x),
                                    y: Math.fround(point.y + translation.y),
                                }))
                                : it.points.map((point) => ({
                                    ...point,
                                    x: Math.round(point.x * 100) / 100,
                                    y: Math.round(point.y * 100) / 100,
                                }))
                            const line = { ...block.line, points, moveId: id }
                            const moved = append(line, block.parentId)
                            moved.extraValueData = block.extraValueData
                            doc.tombstone(id)
                            place(block, moved)
                            result.nativeIds ??= new Map()
                            result.nativeIds.set(it, { authorUuid: opts.authorUuid, clock: moved.itemId.part2 })
                            if (!registered) {
                                registered = true
                                resolver = new RefResolver(doc)
                            }
                        }
                        const next = ops[i + 1]
                        if (next?.type !== 'transform-ink') break
                        move = next
                        i++
                    }
                })
                break
            }
        }
    }
    return result
}

// Compare the native representation after coordinate rounding and v2 sample
// packing. A matching part hash alone cannot establish ownership or exactness.
export function matchesProjectedStroke(line: Line, stroke: InkStroke, pen = Pen.MARKER_2) {
    const stored = (n: number) => Math.fround(Math.round(n * 100) / 100)
    return line.tool === (stroke.pen ?? pen) && line.thicknessScale === 2 &&
        line.color === tldrawColorToPenColor(stroke.color) && line.points.length === stroke.points.length &&
        stroke.points.every((p, k) => {
            const q = line.points[k]!
            return Math.fround(q.x) === stored(p.x) && Math.fround(q.y) === stored(p.y) &&
                Math.trunc(q.width) === Math.trunc(p.width) && q.speed === p.speed &&
                q.direction === p.direction && q.pressure === p.pressure
        })
}

export function hashStrokes(strokes: InkStroke[]): string {
    let hash = 0x811c9dc5
    const mix = (n: number) => {
        hash ^= n & 0xff
        hash = Math.imul(hash, 0x01000193)
        hash ^= (n >> 8) & 0xff
        hash = Math.imul(hash, 0x01000193)
    }
    for (const stroke of strokes) {
        // style is content: a color/pen change with identical geometry must
        // produce a different hash, or per-part reuse would keep stale ink
        for (let i = 0; i < stroke.color.length; i++) mix(stroke.color.charCodeAt(i))
        mix(stroke.pen ?? -1)
        for (const p of stroke.points) {
            mix(Math.round(p.x * 10))
            mix(Math.round(p.y * 10))
            mix(p.width)
        }
    }
    return (hash >>> 0).toString(16)
}
