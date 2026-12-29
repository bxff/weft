import {
    RmDocument,
    DataStream,
    TagType,
    writeBlocks,
    Pen,
    PenColor,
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
    imageCorners,
    imageMoveOrigin,
    withImageMoveOrigin,
    type SceneImageItemBlock,
    type SceneLineItemBlock,
    type SceneGroupItemBlock,
    type SceneGlyphItemBlock,
    type RmBlock,
    tombstoneItem,
} from '@weft/rm-format'
import { projectedColor, projectedLine, projectedThickness, type InkStroke } from '@weft/rm-ink/pure'
import { layerKey, RefResolver } from './refs'
import { PaintEdit } from './paint-order'
import { validPlacement, imageIndices } from './image-publication'
import { sameBytes } from './storage'
import { compareVersion, currentObjectVersion, mergeBrowserOrder, mergeShapeOpacity } from './ops'
import { itemRefKey, type ItemRef, type LayerRef, type OpVersion, type OverlayDocument, type OverlayShape, type PaintPosition, type RenderedPart } from './types'
export type { LayerRef } from './types'

export interface ProjectedPart {
    partKey: string
    sourceLength?: number
    strokes: InkStroke[]
}

const missingLayerAuthor = 'This layer has a missing or ambiguous author. Reopen the page after syncing.'

export function hasUnresolvedLayer(doc: RmDocument): boolean {
    const refs = new RefResolver(doc)
    return doc.layers().some(({ nodeId }) => !refs.toLayerRef(nodeId))
}

function liveLayer(doc: RmDocument, id: CrdtId) {
    return doc.layers().find(({ nodeId }) => crdtIdEquals(nodeId, id))?.nodeId ?? null
}

export function layerRefToId(doc: RmDocument, ref: LayerRef): CrdtId | null {
    // A missing membership can mean a peer retired the layer. Only
    // a known owner can take that path and redirect a new drawing.
    const id = new RefResolver(doc).toLayerId(ref)
    if (!id) throw Error(missingLayerAuthor)
    return liveLayer(doc, id)
}

export function hasLayer(doc: RmDocument, ref: LayerRef) {
    const id = new RefResolver(doc).toLayerId(ref)
    return !!id && !!liveLayer(doc, id)
}

export function layerIdToRef(doc: RmDocument, id: CrdtId): LayerRef {
    const ref = new RefResolver(doc).toLayerRef(id)
    if (!ref) throw Error(missingLayerAuthor)
    return ref
}

type CanvasPlacement = {
    /** A transient browser ID joins a new pasted mark to its group in the same edit. */
    editorId?: string
    paint?: PaintPosition
}

export type LocalOp =
    | {
          type: 'upsert-shape'
          shape: Omit<OverlayShape, 'rendered' | 'state'>
          /** The precise detached source approved in the preview. */
          expectedDetached?: OverlayShape
          parts: ProjectedPart[]
          paint?: PaintPosition
          inkChildren?: { shapeId: string; index: string; item?: ItemRef }[]
          inkTargets?: { shapeId: string; item?: ItemRef }[]
          /** Target layer; omitted = the document's default (first) layer. */
          layer?: LayerRef
          /** Most recently created layer in this batch. Mutually exclusive with layer. */
          onNewLayer?: true
          /** Check packed samples in addition to the part hash. */
          exactProjection?: true
      }
    | { type: 'set-opacity'; shapeId: string; opacity: number; version: OpVersion }
    | { type: 'set-browser-index'; shapeId: string; from?: string; index: string; version: OpVersion; paint?: PaintPosition }
    | { type: 'remove-shape'; shapeId: string; version: OpVersion }
    | {
          /** Detached resolution: forget the overlay shape but KEEP its
           *  surviving strokes on the page as plain ink. */
          type: 'release-shape'
          shapeId: string
          expectedDetached?: OverlayShape
          version: OpVersion
      }
    | ({ type: 'paste-ink'; source: Line; onNewLayer?: true; layer?: LayerRef; argb?: number | undefined } & CanvasPlacement)
    | ({ type: 'restore-ink' | 'copy-ink'; item: ItemRef; source: Line | Image; argb?: number | undefined } & CanvasPlacement)
    | ({ type: 'set-ink-index'; item: ItemRef; paint: PaintPosition } & CanvasPlacement)
    | { type: 'remove-ink'; items: ItemRef[] }
    | {
          /** Native move: offset original samples for a translation, or use
           * baked points for a general transform. Both use native page units. */
          type: 'transform-ink'
          exactTranslation?: true
          items: ({ ref: ItemRef; points: Point[]; translation?: { x: number; y: number } } & CanvasPlacement)[]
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
    | (CanvasPlacement & {
          /** Move/resize an embedded image: tombstone + re-append with new
           *  placement — the device-native move pattern (xochitl does the
           *  same; in-place value mutation of a CRDT item is not). */
          type: 'move-image'
          item: ItemRef
          /** One (x, y, u, v) per existing vertex. The native indices stay in place. */
          vertices: number[]
      })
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
export type NativeReplacement = ImageMoveOp | NativePlacement | Extract<LocalOp, { type: 'paste-ink' | 'set-ink-index' }>

export interface ApplyOptions {
    authorUuid: string
    /** On a fork the canvas planned new IDs for its previous writer. */
    plannedAuthor?: string
    /** Highest native clock already reserved for this writer and page lifetime. */
    clockFloor?: number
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
            if (op.shape.parentId || op.inkChildren?.length || op.inkTargets?.length) return false
            const links = (op.shape.props as { weftArrowLinks?: { toId: string }[] })?.weftArrowLinks
            if (op.shape.kind === 'arrow' && Array.isArray(links)) for (const link of links) ids.add(link.toId)
        }
        if ('item' in op) items.add(itemRefKey(op.item))
        if ('paint' in op && op.paint?.before) items.add(itemRefKey(op.paint.before))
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
    doc.assertWritable()
    for (const op of ops) {
        if (op.type === 'upsert-shape' && op.parts.length > 1 &&
            new Set(op.parts.map(p => p.partKey)).size !== op.parts.length) throw Error('Duplicate projected part key')
    }
    const usesDefault = ops.some(op => (op.type === 'upsert-shape' || op.type === 'paste-ink' ||
        op.type === 'insert-image') && !op.layer && !('onNewLayer' in op && op.onNewLayer))
    const parent = usesDefault ? doc.defaultLayerId() : null
    if (parent) layerIdToRef(doc, parent)
    if (ops.length > 1 && parent) {
        const existing = new Set(overlay.shapes.map((shape) => shape.shapeId))
        const freshShapes = ops.every((op) => {
            if (op.type !== 'upsert-shape' || op.layer || existing.has(op.shape.shapeId)) return false
            existing.add(op.shape.shapeId)
            return true
        })
        if (freshShapes) {
            return doc.withLineAppender(opts.authorUuid, (_append, appendBatch) =>
                applyLocalOps(doc, overlay, ops, opts, (lines) => appendBatch(lines, parent)))
        }
    }
    return applyLocalOps(doc, overlay, ops, opts)
}

function inkColorBytes(argb: number) {
    const data = new DataStream()
    data.writeTag(8, TagType.Byte4)
    data.writeUint32(argb)
    return data.getBytes()
}

/** All bytes that a new v2 line can reproduce. Protect an unknown
 * extension before attempting either reuse or replacement. */
export function knownLineEncoding(block: SceneLineItemBlock): boolean {
    const extra = block.extraValueData
    return block.version.current === 2 && block.version.min <= 2 && !block.headerExtension && !block.extraData.length &&
        (block.line?.color === PenColor.HIGHLIGHT
            ? extra.length === 6 && extra[0] === 0x84 && extra[1] === 0x01
            : !extra.length)
}

function writeInkColor(block: SceneLineItemBlock, argb?: number) {
    if (argb !== undefined) block.extraValueData = inkColorBytes(argb)
}

function requireImageQuad(vertices: number[], indices: number[]) {
    if (!imageCorners(vertices, indices)) throw new RangeError('Invalid image placement')
}

/** Check photo edits while a failed projection can still be corrected.
 * A journal retains failed writes for retry, including their native IDs.
 * Return true when only replay can resolve a same-batch move target. */
export function checkImageEdits(doc: RmDocument, ops: LocalOp[]) {
    let replay = false
    let refs: RefResolver | undefined
    let items: EditItems | undefined
    for (const op of ops) {
        if (op.type === 'insert-image') {
            if (!validPlacement(op)) throw new RangeError('Invalid image placement. Resize, move or undo the photo.')
        } else if (op.type === 'move-image') {
            const id = (refs ??= new RefResolver(doc)).toId(op.item)
            const matches = id ? (items ??= new EditItems(doc)).get(id) : []
            const [block] = matches
            // A peer may have removed the original, or an earlier operation
            // in this batch may create it. Only the latter can fail on write.
            if (!matches.length && op !== ops[0]) replay = true
            if (matches.length !== 1 || block?.type !== 'sceneImageItem' || block.deletedLength || !block.image) continue
            requireImageQuad(block.image.vertices, block.image.indices)
            requireImageQuad(op.vertices, block.image.indices)
        } else if ((op.type === 'copy-ink' || op.type === 'restore-ink') && op.source.kind === 'image') {
            if (op.source.unsupportedAsset) throw new RangeError('Cannot copy a photo with unsupported native settings.')
            requireImageQuad(op.source.vertices, op.source.indices)
        }
    }
    return replay
}

function keepImageFields(to: SceneImageItemBlock, from: SceneImageItemBlock, extra: Uint8Array) {
    to.version = from.version
    if (from.headerExtension) to.headerExtension = from.headerExtension
    to.extraData = from.extraData
    to.extraValueData = extra
}

type PaintItem = SceneLineItemBlock | SceneImageItemBlock

/** Build the lookup only for gestures that touch existing items. Native
 * drags and glyph edits can each operate on thousands of line records. */
class EditItems {
    private byId?: Map<string, Extract<RmBlock, { itemId: CrdtId }>[]>
    constructor(private readonly doc: RmDocument) {}

    added(block: RmBlock) {
        if (!this.byId || !('itemId' in block)) return
        const key = crdtIdKey(block.itemId)
        const matches = this.byId.get(key)
        if (matches) matches.push(block)
        else this.byId.set(key, [block])
    }

    get(id: CrdtId) {
        if (!this.byId) {
            this.byId = new Map()
            for (const block of this.doc.blocks) this.added(block)
        }
        return this.byId.get(crdtIdKey(id)) ?? []
    }

    line(id: CrdtId) {
        return this.get(id).find(block => block.type === 'sceneLineItem')
    }

    erase(id: CrdtId) {
        for (const block of this.get(id)) {
            if (block.type === 'sceneLineItem' || block.type === 'sceneImageItem' || block.type === 'sceneGlyphItem') {
                tombstoneItem(block)
            }
        }
    }
}

// A replacement can only retain a prefix. If two writers retire
// different parts of the same source, both projections could lose ink
// when those erases meet. An insertion that keeps *every* previous
// mark adds no erases. Check the actual saved bytes, not just hashes.
function insertionOnly(
    doc: RmDocument, layer: CrdtId, existing: OverlayShape, resolver: RefResolver, items: EditItems,
    incoming: ReadonlyMap<string, ProjectedPart>, pen?: Pen,
) {
    const order: CrdtId[] = []
    for (const part of existing.rendered) {
        const next = incoming.get(part.partKey)!
        for (const [i, ref] of part.items.entries()) {
            const id = resolver.toId(ref)
            if (!id) return false
            const records = items.get(id)
            const block = records[0]
            if (records.length !== 1 || block?.type !== 'sceneLineItem' || !block.line ||
                !knownLineEncoding(block) || !matchesProjectedStroke(block.line, next.strokes[i]!, pen, block.extraValueData)) return false
            order.push(id)
        }
    }
    // PaintEdit inserts before fixed neighbors. Check that they denote
    // the same slot in the file and the scene, with no loose pen inside.
    const live = doc.tree().get(layer)?.children.entries()
    if (!live?.length) return false
    let index = 0, matched = 0
    for (const block of doc.blocks) {
        if (!('itemId' in block) || block.deletedLength || !crdtIdEquals(block.parentId, layer)) continue
        if (index >= live.length || !crdtIdEquals(live[index++]![0], block.itemId)) return false
        if (matched < order.length && crdtIdEquals(block.itemId, order[matched]!)) matched++
        else if (matched && matched < order.length) return false
    }
    return index === live.length && matched === order.length
}

// Give each placement its own gap next to its tombstone.
// Adjacent strokes can then move independently, even if a tablet rewrites
// the file in author order. Only use a scene edge with direct origin proof.
function paintOrder(doc: RmDocument) {
    // PDF text highlights are fixed neighbors for moves and Undo.
    type Origin = PaintItem | SceneGroupItemBlock | SceneGlyphItemBlock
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
                const paint = block.type === 'sceneLineItem' || block.type === 'sceneImageItem' ||
                    block.type === 'sceneGlyphItem'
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
        // Concurrent copies in the same gap name its two bounds, not one
        // another. Require all named bounds around this pair in this
        // layer, a known start and no compact erasures.
        const first = order[0]
        const anchored = run.length === order.length && first && isEndMarker(first.leftId)
        let bounds: Map<string, number> | undefined
        let writers: Map<number, string> | undefined
        const siblings = (a: Origin, b: Origin, i: number) => {
            if (!anchored || !crdtIdEquals(a.leftId, b.leftId) || !crdtIdEquals(a.rightId, b.rightId)) return false
            // On an empty layer both origins are zero. Only accept a
            // tied initial clock from two distinct registered writers.
            if (isEndMarker(a.leftId) && isEndMarker(a.rightId)) {
                if (a.itemId.part2 !== b.itemId.part2) return false
                writers ??= doc.authorTable()
                const x = writers.get(a.itemId.part1)
                const y = writers.get(b.itemId.part1)
                return x !== undefined && y !== undefined && x !== y
            }
            if (!bounds) {
                bounds = new Map()
                for (const [j, item] of run.entries()) if (item) bounds.set(crdtIdKey(item.itemId), j)
            }
            const left = isEndMarker(a.leftId) ? -1 : bounds.get(crdtIdKey(a.leftId))
            const right = isEndMarker(a.rightId) ? run.length : bounds.get(crdtIdKey(a.rightId))
            return left !== undefined && right !== undefined && left < i - 1 && right > i
        }
        const chain = run.every((b, i) => b && b.type !== 'sceneGroupItem' &&
            (!i || linked(run[i - 1]!, b) || siblings(run[i - 1]!, b, i)))
        // An unknown first gap (for example a compact erase) cannot
        // prove a predecessor. Use the successor for the entire layer
        // so two adjacent moves never claim the same gap.
        const forced = chain && anchored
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
            // When inserting before each tombstone, keep its immediate predecessor.
            // A new copy can sit between two records that still link to each other.
            if (!forced && left && next && linked(left, next)) right = next
            if (!left || !right || left.type === 'sceneGroupItem' || left.deletedLength > 1 || (!forced && !linked(left, right))) continue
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
    const paint = new PaintEdit()
    const items = new EditItems(doc)
    const children = new Map<string, NonNullable<Extract<LocalOp, { type: 'upsert-shape' }>['inkChildren']>>()
    const targets = new Map<string, NonNullable<Extract<LocalOp, { type: 'upsert-shape' }>['inkTargets']>>()
    // A pending edit can reach a different page after the journal rebases.
    // Only explicit approval of this exact source may replace detached ink.
    const approved = (existing: OverlayShape | undefined, expected?: OverlayShape) => expected
        ? expected.state === 'detached' && JSON.stringify(expected) === JSON.stringify(existing)
        : existing?.state !== 'detached'
    let groups: Set<string> | undefined
    // A provisional edit can reference IDs minted earlier in this batch.
    // Concurrent reservations move the entire allocation, including implicit
    // character clocks. Older references keep their original identities.
    const plannedAuthor = (opts.plannedAuthor ?? opts.authorUuid).toLowerCase()
    const high = opts.plannedAuthor || opts.clockFloor ? doc.maxClock() : Infinity
    const offset = Math.max(0, (opts.clockFloor ?? 0) - high)
    if (opts.clockFloor !== undefined) doc.reserveThrough(opts.clockFloor)
    // A new author has no slot on the starting page. Determine the slot
    // used by the provisional layout without adding that author to the file.
    const plannedSlot = Number.isFinite(high) && ops.some(op => op.type === 'edit-root-text')
        ? doc.forkForInkEdits().resolveAuthor(plannedAuthor) : undefined
    const resolve = <T extends LayerRef>(ref: T) => ref.clock > high && ref.authorUuid?.toLowerCase() === plannedAuthor
        ? { ...ref, authorUuid: opts.authorUuid, clock: ref.clock + offset } : ref
    const position = (value: PaintPosition | undefined) =>
        value?.before ? { ...value, before: resolve(value.before) } : value
    const bind = (op: InkTransform | NativeReplacement, block: PaintItem) => {
        result.nativeIds ??= new Map()
        const ref = { authorUuid: opts.authorUuid.toLowerCase(), clock: block.itemId.part2 }
        result.nativeIds.set(op, ref)
        items.added(block)
        if (op.paint) paint.arranged(block, position(op.paint)!, true)
    }
    const upsert = (shape: OverlayShape, existing: OverlayShape | undefined, blocks: SceneLineItemBlock[] = [], at?: PaintPosition) => {
        paint.projected(shape, existing, blocks, position(at))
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
                    : mergeBrowserOrder(existing, { ...existing, browserIndex: op.index, browserIndexVersion: op.version }, deleted)
                if (next !== existing) upsert(next, existing, [], op.type === 'set-browser-index' ? op.paint : undefined)
                break
            }
            case 'upsert-shape': {
                const currentVersion = currentObjectVersion(overlay, op.shape.shapeId)
                const existing = overlay.shapes.find((s) => s.shapeId === op.shape.shapeId)
                if (!approved(existing, op.expectedDetached)) break
                const deletedAt = overlay.tombstones?.[op.shape.shapeId]
                if (currentVersion !== null && compareVersion(op.shape.version, currentVersion) <= 0) {
                    if (existing) {
                        const ordered = op.shape.browserIndexVersion ? mergeBrowserOrder(existing, op.shape, deletedAt) : existing
                        const next = mergeShapeOpacity(ordered, op.shape, deletedAt)
                        if (next !== existing) upsert(next, existing, [], ordered !== existing ? op.paint : undefined)
                    }
                    break
                }
                if (existing && op.exactProjection) {
                    const refs = new RefResolver(doc)
                    for (const part of existing.rendered) for (const ref of part.items) {
                        const id = refs.toId(ref)
                        const block = id && items.line(id)
                        if (!block?.line || block.deletedLength || !knownLineEncoding(block)) {
                            throw Error('A native mark in this shape has a missing or unsupported encoding')
                        }
                    }
                }
                if (op.onNewLayer && (!newLayer || op.layer)) throw Error('Expected a layer created in this batch')
                const layer = op.onNewLayer ? layerIdToRef(doc, newLayer!) : op.layer ? resolve(op.layer) : existing?.layer
                // A peer can retire the selected layer before a *new* pen
                // mark lands. Keep it reachable on the current default and
                // persist that placement. Never relocate an existing object.
                const target = layer && (layerRefToId(doc, layer) ?? (!existing ? doc.defaultLayerId() : null))
                const parentId = target ?? undefined
                if (layer && !parentId) throw Error('The selected layer is no longer available')
                const placed = target ? { ...op.shape, layer: layerIdToRef(doc, target) } : op.shape
                const projection = (next: OverlayShape, blocks: SceneLineItemBlock[] = []) =>
                    upsert(next, existing, blocks, op.shape.browserIndexVersion && op.shape.browserIndex !== next.browserIndex
                        ? undefined : op.paint)
                if (op.inkChildren && op.shape.kind === 'group') children.set(op.shape.shapeId, op.inkChildren)
                if (op.inkTargets && op.shape.kind === 'arrow') targets.set(op.shape.shapeId, op.inkTargets)
                // A second projection would duplicate the ink. A detached
                // shape is being reattached and needs new native lines.
                if (
                    existing &&
                    (!op.layer || (existing.layer && layer && layerKey(existing.layer) === layerKey(layer))) &&
                    existing.state !== 'detached' &&
                    !op.exactProjection && !op.onNewLayer && op.shape.renderRevision !== '' &&
                    existing.renderRevision === op.shape.renderRevision
                ) {
                    // Opacity affects the browser only. Keep the accepted native refs.
                    const edited = mergeShapeOpacity({ ...placed, rendered: existing.rendered, state: 'live' }, existing, deletedAt)
                    const opacityWritten = edited.opacity !== undefined && (existing.opacity === undefined ||
                        compareVersion(edited.opacityVersion ?? edited.version, existing.opacityVersion ?? existing.version) > 0)
                    // A later edit can return to this projection on another branch.
                    // Its declared field writers still win. Legacy projections
                    // from the same writer can remain a no-op.
                    if (edited.propsVersion || edited.poseVersion || opacityWritten ||
                        edited.coordinateSpace !== existing.coordinateSpace || edited.version.actor !== existing.version.actor) {
                        projection(mergeBrowserOrder(edited, existing, deletedAt))
                    } else {
                        const next = mergeBrowserOrder(existing, op.shape, deletedAt)
                        if (next !== existing && next.browserIndex !== existing.browserIndex) projection(next)
                    }
                    break
                }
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
                    const incoming = new Map(op.parts.map(p => [p.partKey, p]))
                    const targetParent = parentId ?? doc.defaultLayerId()
                    for (const part of existing.rendered) {
                        if (part.contentHash === undefined) continue
                        const next = incoming.get(part.partKey)
                        if (!next || next.sourceLength !== part.sourceLength || next.strokes.length !== part.items.length) continue
                        if (hashStrokes(next.strokes, opts.pen) !== part.contentHash) continue
                        let allLive = part.items.length > 0
                        let sameLayer = true
                        for (const [i, ref] of part.items.entries()) {
                            const id = resolver.toId(ref)
                            const block = id ? items.line(id) : null
                            if (!block || !block.line || block.deletedLength > 0 ||
                                (op.exactProjection && !matchesProjectedStroke(block.line, next.strokes[i]!, opts.pen, block.extraValueData))) {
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
                    // A later removal must preserve a prefix of the OLD
                    // order too. Skipping a deleted part here could let two
                    // concurrent writers retire each other's retained ink.
                    let prefix = 0
                    while (prefix < op.parts.length && op.parts[prefix]!.partKey === existing.rendered[prefix]?.partKey &&
                        reused.has(op.parts[prefix]!.partKey)) prefix++
                    // Keep mixed batches on the original allocation path.
                    // A retry can refer to provisional IDs from an earlier
                    // paste or move, even when it also erases a held mark.
                    const inserted = ops.length === 1 && !op.paint && !op.onNewLayer && targetParent &&
                        prefix < reused.size && reused.size === existing.rendered.length && op.parts.length > reused.size &&
                        existing.kind === op.shape.kind && existing.kind !== 'group' &&
                        existing.parentId === op.shape.parentId &&
                        (op.shape.browserIndex === undefined || op.shape.browserIndex === existing.browserIndex) &&
                        op.parts.filter(p => reused.has(p.partKey)).every((p, j) => p.partKey === existing.rendered[j]!.partKey) &&
                        insertionOnly(doc, targetParent, existing, resolver, items, incoming, opts.pen)
                    if (!inserted) {
                        for (let j = prefix; j < op.parts.length; j++) reused.delete(op.parts[j]!.partKey)
                    }
                }
                // Batch-mint the strokes of CHANGED/NEW parts in one append (one
                // clock+frontier computation, not one per stroke — the page
                // -build O(n^2) hot path). Remember each part's stroke count
                // so we can slice the minted blocks back per part.
                const freshParts = op.parts.filter((p) => !reused.has(p.partKey))
                // 2dp coords at the MINT: the float64 repr of projected
                // points carries ~17 digits of noise per axis (~100B/point on
                // the wire). 0.01 ink units is ~3µm on device. hashStrokes
                // uses exactly the same rounding before the float32 store.
                // Rounding is safe ONLY here, where the rounded value becomes
                // the item's canonical origin everywhere (2dp survives the
                // float32 store round-trip bit-exactly).
                const flatStrokes = freshParts.flatMap(part => part.strokes)
                const lines = flatStrokes.map(stroke => projectedLine(stroke, opts.pen))
                const blocks = appendFresh ? appendFresh(lines) : doc.appendLines(lines, {
                    authorUuid: opts.authorUuid, ...(parentId ? { parentId } : {}),
                })
                for (const [i, block] of blocks.entries()) {
                    writeInkColor(block, flatStrokes[i]!.argb)
                    items.added(block)
                }
                const resolver = new RefResolver(doc) // author table stable post-append
                if (existing) {
                    // Native Undo can free a clock still named by the old overlay.
                    const firstNew = blocks[0]?.itemId.part2 ?? Infinity
                    for (const part of existing.rendered) {
                        if (reused.has(part.partKey)) continue
                        for (const ref of part.items) {
                            const id = resolver.toId(ref)
                            if (id && id.part2 < firstNew) items.erase(id)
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
                        ...(part.sourceLength !== undefined && { sourceLength: part.sourceLength }),
                        items,
                        contentHash: hashStrokes(part.strokes, opts.pen),
                    })
                }
                // rendered follows op.parts order; reused parts carry their refs
                const rendered: RenderedPart[] = op.parts.map(
                    (p) => reused.get(p.partKey) ?? freshRendered.get(p.partKey)!,
                )
                const next = mergeBrowserOrder(mergeShapeOpacity({ ...placed, rendered, state: 'live' }, existing, deletedAt), existing, deletedAt)
                projection(next, blocks)
                break
            }
            case 'remove-shape':
            case 'release-shape': {
                const { shapeId, version } = op
                const existing = overlay.shapes.find(s => s.shapeId === shapeId)
                if (!approved(existing, op.type === 'release-shape' ? op.expectedDetached : undefined)) break
                const previous = overlay.tombstones?.[shapeId]
                if (previous && compareVersion(version, previous) <= 0) break
                overlay.tombstones ??= {}
                overlay.tombstones[shapeId] = version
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
                            if (id) items.erase(id)
                        }
                    }
                }
                overlay.shapes = overlay.shapes.filter(s => s !== existing)
                break
            }
            case 'insert-image': {
                const indices = imageIndices.slice()
                requireImageQuad(op.vertices, indices)
                const parentId = op.layer && layerRefToId(doc, resolve(op.layer))
                if (op.layer && !parentId) throw Error('The selected layer is no longer available')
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
                items.added(doc.appendImage(
                    {
                        kind: 'image',
                        uuid: lww(placement, uuidToBytesLE(op.assetUuid)),
                        timestamp: crdtId(0, 0), // set by appendImage
                        vertices: [...op.vertices],
                        indices,
                        filename: op.filename,
                    },
                    { authorUuid: opts.authorUuid, ...(parentId && { parentId }) },
                ))
                break
            }
            case 'paste-ink': {
                // A paste run only appends. A following layer or ordering
                // operation can change both the destination and its frontier.
                // Keep the original owner distinct from any string a caller
                // can supply, including the display key for a system layer.
                const layers = new Map<LayerRef['authorUuid'], Map<number, CrdtId>>()
                let fallback: CrdtId | undefined
                let mark = op
                doc.withLineAppender(opts.authorUuid, append => {
                    while (true) {
                        let parentId: CrdtId
                        if (mark.onNewLayer) {
                            if (!newLayer || mark.layer) throw Error('Expected a layer created in this batch')
                            parentId = newLayer
                        } else if (mark.layer) {
                            const target = resolve(mark.layer)
                            const byClock = layers.get(target.authorUuid) ?? new Map<number, CrdtId>()
                            const layer = byClock.get(target.clock) ?? layerRefToId(doc, target)
                            if (!layer) throw Error('The selected layer is no longer available')
                            byClock.set(target.clock, layer)
                            layers.set(target.authorUuid, byClock)
                            parentId = layer
                        } else {
                            const layer = fallback ?? doc.defaultLayerId()
                            if (!layer) throw Error('document has no layer group to append into')
                            parentId = fallback = layer
                        }
                        const line = append({ ...mark.source, moveId: null }, parentId)
                        writeInkColor(line, mark.argb)
                        bind(mark, line)
                        const next = ops[i + 1]
                        if (next?.type !== 'paste-ink') break
                        mark = next
                        i++
                    }
                })
                break
            }
            case 'set-ink-index':
            case 'copy-ink':
            case 'restore-ink':
            case 'move-image': {
                const resolver = new RefResolver(doc)
                const item = resolve(op.item)
                const id = resolver.toId(item)
                const matches = id ? items.get(id) : []
                const [block] = matches
                if (op.type === 'set-ink-index') {
                    if (matches.length !== 1 || !block || !('deletedLength' in block) || block.deletedLength ||
                        !(block.type === 'sceneImageItem' && block.image || block.type === 'sceneLineItem' && block.line) ||
                        overlay.shapes.some(shape => shape.rendered.some(part =>
                            part.items.some(ref => itemRefKey(ref) === itemRefKey(item))))) break
                    paint.arranged(block, position(op.paint)!, false, ref => {
                        result.nativeIds ??= new Map()
                        result.nativeIds.set(op, ref)
                    })
                    break
                }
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
                    if (source.kind === 'image') requireImageQuad(source.vertices, source.indices)
                    const extra = block.type === 'sceneImageItem' && source.kind === 'image'
                        ? withImageMoveOrigin(block.extraValueData, null) : undefined
                    const owner = { authorUuid: opts.authorUuid, parentId: block.parentId }
                    const restored = source.kind === 'line' ? doc.appendLine({ ...source, moveId: null }, owner)
                        : doc.appendImage(source, owner)
                    if (restored.type === 'sceneLineItem') writeInkColor(restored, op.argb)
                    else if (block.type === 'sceneImageItem' && extra) keepImageFields(restored, block, extra)
                    if (op.type === 'restore-ink' && !op.paint) paintOrder(doc)(block, restored)
                    bind(op, restored)
                    break
                }
                if (matches.length !== 1 || block?.type !== 'sceneImageItem' || block.deletedLength || !block.image) break
                const image = block.image
                requireImageQuad(image.vertices, image.indices)
                requireImageQuad(op.vertices, image.indices)
                // A move competes with all other drags of the first placement.
                // A copy of the same photo has its own placement and no link.
                const origin = imageMoveOrigin(block.extraValueData) ?? block.itemId
                const extra = withImageMoveOrigin(block.extraValueData, origin)
                const moved = doc.appendImage(
                    { ...image, vertices: [...op.vertices] },
                    { authorUuid: opts.authorUuid, parentId: block.parentId },
                )
                keepImageFields(moved, block, extra)
                tombstoneItem(block)
                if (!op.paint) paintOrder(doc)(block, moved)
                bind(op, moved)
                break
            }
            case 'edit-root-text': {
                const parseKey = (key: string): CrdtId => {
                    const [a, b] = key.split(':').map(Number)
                    return b! > high && a === plannedSlot
                        ? crdtId(doc.resolveAuthor(opts.authorUuid), b! + offset)
                        : crdtId(a!, b!)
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
                    if (id) items.erase(id)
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
                            const block = items.line(id)
                            if (!block || block.deletedLength > 0 || !block.line) continue
                            const translation = block.version.current === 2 && !block.extraData.length &&
                                (move.exactTranslation || block.version.min === 0 && !block.extraValueData.length) ? it.translation : undefined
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
                            const line = { ...block.line, points, moveId: block.line.moveId ?? id }
                            const moved = append(line, block.parentId)
                            moved.version = block.version
                            if (block.headerExtension) moved.headerExtension = block.headerExtension
                            moved.extraData = block.extraData
                            moved.extraValueData = block.extraValueData
                            items.erase(id)
                            if (!it.paint) place(block, moved)
                            bind(it, moved)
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
    paint.apply(doc, overlay, opts.authorUuid)
    if (children.size || targets.size || result.nativeIds?.size) {
        const byId = new Map<string, ItemRef>()
        for (const [op, ref] of result.nativeIds ?? []) if (op.editorId) byId.set(op.editorId, ref)
        for (const group of overlay.shapes) {
            if (group.kind === 'arrow') {
                const requested = targets.get(group.shapeId)
                const links = requested ?? group.inkTargets
                if (links) {
                    group.inkTargets = links.flatMap(({ shapeId, item }) => {
                        const ref = byId.get(shapeId) ?? (item && (requested ? resolve(item) : item))
                        return ref ? [{ shapeId, item: ref }] : []
                    })
                }
            }
            if (group.kind !== 'group') continue
            const requested = children.get(group.shapeId)
            const members = requested ?? group.inkChildren
            if (!members) continue
            group.inkChildren = members.flatMap(({ shapeId, index, item }) => {
                const ref = byId.get(shapeId) ?? (item && (requested ? resolve(item) : item))
                return ref ? [{ shapeId, index, item: ref }] : []
            })
        }
    }
    return result
}

// Compare the native representation after coordinate rounding and v2 sample
// packing. A matching part hash alone cannot establish ownership or exactness.
export function matchesProjectedStroke(line: Line, stroke: InkStroke, pen = Pen.MARKER_2, extra?: Uint8Array) {
    const stored = (n: number) => Math.fround(Math.round(n * 100) / 100)
    return line.tool === (stroke.pen ?? pen) && line.thicknessScale === projectedThickness(stroke, pen) &&
        line.startingLength === 0 && line.color === projectedColor(stroke) &&
        (stroke.argb === undefined ? !extra?.length : !!extra && sameBytes(extra, inkColorBytes(stroke.argb))) &&
        line.points.length === stroke.points.length &&
        stroke.points.every((p, k) => {
            const q = line.points[k]!
            return Math.fround(q.x) === stored(p.x) && Math.fround(q.y) === stored(p.y) &&
                Math.trunc(q.width) === Math.trunc(p.width) && q.speed === p.speed &&
                q.direction === p.direction && q.pressure === p.pressure
        })
}

/** Hash the values actually minted, including stroke boundaries, pen and
 * all six sample fields. Keep old hashes recognizable on saved pages, but
 * don't reuse a prefix from the earlier lower-precision format. */
export function hashStrokes(strokes: InkStroke[], pen: Pen = Pen.MARKER_2): string {
    const f32 = new Float32Array(1)
    const bits = new Uint32Array(f32.buffer)
    let hash = 0x811c9dc5
    const mix = (n: number) => { hash = Math.imul(hash ^ n, 0x01000193) }
    const coord = (n: number) => {
        f32[0] = Math.round(n * 100) / 100
        mix(bits[0]!)
    }
    mix(strokes.length)
    for (const stroke of strokes) {
        mix(projectedColor(stroke))
        mix(stroke.pen ?? pen)
        // Keep accepted palette strokes compatible with the original v2 hash.
        if (stroke.argb !== undefined) mix(stroke.argb)
        const thickness = projectedThickness(stroke, pen)
        if (thickness !== 2) mix(thickness)
        mix(stroke.points.length)
        for (const p of stroke.points) {
            coord(p.x)
            coord(p.y)
            mix(p.width)
            mix(p.speed)
            mix(p.direction)
            mix(p.pressure)
        }
    }
    return '2:' + (hash >>> 0).toString(16)
}
