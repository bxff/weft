/**
 * The device bridge core.
 *
 * The tablet daemon is codec-dumb and speaks whole-`.rm` blobs; web clients
 * speak commutative ops. The cloud (which has the codec) bridges the two for the
 * device peer — running the merge engine SERVER-SIDE for that one peer while web
 * clients still merge client-side:
 *
 *   - reconstructRm(snapshot, ops)  — materialize the current `.rm` from the op
 *     log so the daemon can push it to xochitl (the daemon's GET /rm).
 *   - diffToOps(prevRm, nextRm)     — turn xochitl's merged `.rm` (the daemon's
 *     PUT /rm) back into the deltas it introduced, to append to the op log.
 *
 * Both are pure. Because every `.rm` item carries a stable CRDT id, a round-trip
 * (ops → reconstruct → xochitl merge → diff → ops) never re-adds or duplicates
 * web items: they keep their ids on both sides, so the diff only surfaces the
 * NEW tablet items (and tombstones xochitl made).
 */

import {
    BlockType, RmDocument, bytesToUuidLE, crdtId, crdtIdEquals, crdtIdKey, isEndMarker, mergeNativePages, mergeLegacyRootTextInto, mergeRootTextInto,
    rootTextStateKey, rootTextUnresolvedMergeSlots, verifyOpaqueRootText, writeBlocks, type CrdtId, type ImageInfoEntry, type RmBlock,
    type SceneImageInfoBlock, type SceneImageItemBlock, type SceneLineItemBlock,
    type SceneTombstoneItemBlock, type TreeNodeBlock, type RootTextMergeLineage,
} from '@weft/rm-format'
import {
    applyInkDeltas,
    InkDeltaApplier,
    idToOpRef,
    deadLineBlockToAddOp,
    lineBlockToAddOp,
    type AddItemOp,
    type Op,
    type OpRef,
    type TombstoneOp,
} from './ops'

/** Materialize the current `.rm` bytes from a snapshot (its `.rm` layer, or an
 *  empty doc) plus the ink ops layered after it. Non-ink ops (overlay objects)
 *  are ignored — they don't belong in the device `.rm`. `authorUuid` seeds the
 *  empty doc when there's no snapshot. */
export function reconstructRm(
    snapshotRm: Uint8Array | null,
    ops: Op[],
    authorUuid: string,
    checkpointErases?: readonly OpRef[],
): Uint8Array {
    return reconstructInkState(snapshotRm, ops, authorUuid, checkpointErases).rm
}

/** Fold native ink and return unmatched erases that the native bytes cannot store. */
export function reconstructInkState(
    snapshotRm: Uint8Array | null,
    ops: Op[],
    authorUuid: string,
    checkpointErases: readonly OpRef[] = [],
): { rm: Uint8Array; unmatchedErases: OpRef[] } {
    const doc = snapshotRm ? RmDocument.parse(snapshotRm) : RmDocument.empty(authorUuid)
    const inkOps = ops.filter((o): o is AddItemOp | TombstoneOp => o.op === 'add' || o.op === 'tombstone')
    if (snapshotRm && inkOps.length === 0) {
        return { rm: snapshotRm.slice(), unmatchedErases: [...checkpointErases] }
    }
    const applier = new InkDeltaApplier(doc, undefined, checkpointErases)
    for (const op of inkOps) applier.apply(op)
    return { rm: doc.serialize(), unmatchedErases: applier.unmatchedErases() }
}

interface LineState {
    block: SceneLineItemBlock
    dead: boolean
}

function knownInkKey(id: CrdtId, authors: ReadonlyMap<number, string>): string | undefined {
    if (id.part1 === 0) return `sys:${id.part2}`
    const author = authors.get(id.part1)?.toLowerCase()
    return author === undefined ? undefined : `${author}:${id.part2}`
}

/** A native erase may be stored as a scene tombstone instead of a dead line. */
function isSceneErase(block: RmBlock): block is SceneTombstoneItemBlock {
    // The codec uses the same discriminant for scene text with a wire-type override.
    return block.type === 'sceneTombstoneItem' && block.deletedLength > 0 && !('__wireType' in block)
}

function isValuelessLineErase(block: RmBlock): block is SceneLineItemBlock {
    return block.type === 'sceneLineItem' && block.deletedLength > 0 && block.line === null
}

function sceneTombstones(doc: RmDocument, authors = doc.authorTable()): Map<string, SceneTombstoneItemBlock> {
    const result = new Map<string, SceneTombstoneItemBlock>()
    for (const block of doc.blocks) {
        if (!isSceneErase(block)) continue
        const key = knownInkKey(block.itemId, authors)
        if (key !== undefined) result.set(key, block)
    }
    return result
}

function inkPlacement(
    block: SceneLineItemBlock | SceneTombstoneItemBlock,
    authors: ReadonlyMap<number, string>,
): string | undefined {
    const item = knownInkKey(block.itemId, authors)
    const parent = knownInkKey(block.parentId, authors)
    return item === undefined || parent === undefined ? undefined : `${parent}/${item}`
}

function inkErasePlacements(doc: RmDocument, includeSceneErasures = false): Set<string> {
    const authors = doc.authorTable()
    const erased = new Set<string>()
    for (const block of doc.blocks) {
        if (!isValuelessLineErase(block) && !(includeSceneErasures && isSceneErase(block))) continue
        const key = inkPlacement(block, authors)
        if (key !== undefined) erased.add(key)
    }
    return erased
}

function isLiveLine(block: RmBlock): block is SceneLineItemBlock {
    return block.type === 'sceneLineItem' && block.deletedLength === 0 && block.line !== null
}

/** Index a doc's scene LINE items by portable id key. */
function lineItems(doc: RmDocument, erased = sceneTombstones(doc)): Map<string, LineState> {
    const authors = doc.authorTable()
    const out = new Map<string, LineState>()
    for (const block of doc.blocks) {
        if (block.type !== 'sceneLineItem') continue
        const ref = idToOpRef(doc, block.itemId, authors)
        const key = `${ref.author ?? 'sys'}:${ref.clock}`
        const known = knownInkKey(block.itemId, authors)
        const dead = block.deletedLength > 0 || (known !== undefined && erased.has(known))
        if (dead || !out.get(key)?.dead) out.set(key, { block, dead })
    }
    return out
}

/** Portable-id keys of glyph/image items — the bridge does NOT diff these. */
function unsupportedKeys(doc: RmDocument): Set<string> {
    const out = new Set<string>()
    for (const b of doc.blocks) {
        if (b.type !== 'sceneGlyphItem' && b.type !== 'sceneImageItem') continue
        const ref = idToOpRef(doc, (b as unknown as { itemId: CrdtId }).itemId)
        out.add(`${ref.author ?? 'sys'}:${ref.clock}`)
    }
    return out
}

/**
 * Stable fingerprint of everything the LINE diff cannot represent: the root
 * TEXT (items, styles, position), the scene-tree structure (tree edges,
 * group items) and treeNode metadata including text ANCHORS. If any of it
 * changed between prev and next, the op diff is incomplete and the caller
 * must snapshot — before this existed, a tablet TEXT edit on an op-mode
 * page produced zero ops, `complete: true`, no snapshot, and the next
 * reconstruction silently reverted the tablet's typing.
 */
function structureFingerprint(doc: RmDocument): string {
    const k = (id: CrdtId | null | undefined) => (id ? `${id.part1}:${id.part2}` : '-')
    const parts: string[] = []
    const authors = doc.authorTable()
    for (const b of doc.blocks) {
        switch (b.type) {
            case 'rootText': {
                for (const it of b.textItems) {
                    parts.push(
                        `t ${k(it.itemId)} ${k(it.leftId)} ${k(it.rightId)} ${it.deletedLength} ${JSON.stringify(it.value ?? null)}`,
                    )
                }
                const styles = [...b.text.styles.entries()].sort((a, z) => (a[0] < z[0] ? -1 : 1))
                for (const [key, sv] of styles) parts.push(`s ${key} ${k(sv.timestamp)} ${sv.value}`)
                parts.push(`p ${b.text.posX} ${b.text.posY} ${b.text.width}`)
                const width = b.widthData?.register
                if (width) {
                    const slot = width.timestamp.part1
                    const author = slot === 0 ? 'sys' : (authors.get(slot)?.toLowerCase() ?? k(width.timestamp))
                    parts.push(`w ${author} ${width.timestamp.part2} ${width.value}`)
                }
                break
            }
            case 'treeNode':
                parts.push(
                    `n ${k(b.nodeId)} ${JSON.stringify(b.label.value)} ${b.visible.value} ` +
                        `${b.anchorId ? k(b.anchorId.value) : '-'} ${b.anchorOriginX?.value ?? '-'}`,
                )
                break
            case 'sceneTree':
                parts.push(`e ${k(b.treeId)} ${k(b.nodeId)} ${k(b.parentId)}`)
                break
            case 'sceneGroupItem':
                parts.push(`g ${k(b.itemId)} ${k(b.parentId)} ${k(b.nodeId)} ${b.deletedLength}`)
                break
            // Glyph/image items are not line-diffed either, and the key-set
            // check above only catches NEW ids: a live->dead flip or an
            // in-place value change (image re-placement) kept `complete`
            // true and silently reverted the tablet's edit on the next
            // reconstruction — the same class as the root-text hole this
            // fingerprint exists to close.
            case 'sceneGlyphItem':
                parts.push(
                    `y ${k(b.itemId)} ${b.deletedLength} ` +
                        (b.glyph
                            ? `${b.glyph.start ?? '-'} ${b.glyph.length} ${b.glyph.color} ${JSON.stringify(b.glyph.text ?? '')}`
                            : '-'),
                )
                break
            case 'sceneImageItem':
                parts.push(
                    `im ${k(b.itemId)} ${b.deletedLength} ` +
                        (b.image
                            ? `${b.image.vertices.map((v) => Math.fround(v)).join(',')} ${b.image.filename ?? '-'}`
                            : '-'),
                )
                break
        }
    }
    return parts.sort().join('\n')
}

export interface DiffResult {
    ops: Op[]
    /**
     * False when `next` introduces items the op diff can't represent — new
     * glyph (typed text) or image items the tablet created that aren't in
     * `prev`. The caller MUST then publish a full snapshot instead of trusting
     * these ops alone, so the op channel can't silently drop on-device typed
     * text / images (mirrors applyOps's `complete`). True ⇒ the ops fully
     * capture the change.
     */
    complete: boolean
}

/**
 * Diff two `.rm` documents into the ops that turn `prev` into `next`:
 *   - a live line item present in `next` but absent in `prev`  -> addItem
 *   - an item live in `prev` but tombstoned in `next`          -> tombstone
 *
 * Items present (with the same PORTABLE id) in both are untouched — this is what
 * keeps a round-trip idempotent: web items the daemon merely carried through
 * keep their ids and produce no ops. `prev` is the cloud's reconstructed current
 * state; `next` is xochitl's freshly-merged file from the daemon's PUT.
 *
 * Scope: only `sceneLineItem` is diffed. New glyph/image items (typed text,
 * images created on the tablet) are NOT representable as line deltas yet, so
 * `complete` goes false and the caller snapshots — they are never silently
 * dropped (see §13).
 */
export function diffToOps(prevRm: Uint8Array | null, nextRm: Uint8Array): DiffResult {
    return diffDocuments(prevRm ? RmDocument.parse(prevRm) : null, RmDocument.parse(nextRm))
}

export function diffDocuments(prevDoc: RmDocument | null, nextDoc: RmDocument): DiffResult {
    const prevErased = prevDoc ? sceneTombstones(prevDoc) : new Map<string, SceneTombstoneItemBlock>()
    const nextErased = sceneTombstones(nextDoc)
    const prev = prevDoc ? lineItems(prevDoc, prevErased) : new Map<string, LineState>()
    const next = lineItems(nextDoc, nextErased)
    const ops: Op[] = []
    for (const [key, state] of next) {
        if (prevErased.has(key)) continue
        const before = prev.get(key)
        if (!before) {
            // brand-new item. If it arrived already-dead (drawn+erased between
            // pushes), emit add then tombstone so peers converge to dead.
            // xochitl drops the value on erase, so the dead block is usually
            // VALUELESS — a lone tombstone can't materialize it on a replica
            // (the block, hence the bytes, went missing: 2026-07-16 finding
            // on a real mid-storm snapshot pair), so a header-only add rides
            // along and the pair reproduces the dead block byte-exactly.
            if (!state.dead && state.block.line) {
                ops.push(lineBlockToAddOp(nextDoc, state.block))
            } else if (state.dead) {
                ops.push(
                    state.block.line
                        ? lineBlockToAddOp(nextDoc, state.block)
                        : deadLineBlockToAddOp(nextDoc, state.block),
                )
                ops.push({ op: 'tombstone', id: idToOpRef(nextDoc, state.block.itemId) })
            }
        } else if (!before.dead && state.dead) {
            // xochitl erased an item we already knew live
            ops.push({ op: 'tombstone', id: idToOpRef(nextDoc, state.block.itemId) })
        }
    }
    for (const [key, block] of nextErased) {
        if (!next.has(key) && prev.has(key) && !prev.get(key)!.dead) {
            ops.push({ op: 'tombstone', id: idToOpRef(nextDoc, block.itemId) })
        }
    }
    // Anything the LINE diff can't represent must flag incompleteness so
    // the caller snapshots instead of dropping it: new glyph/image items,
    // AND any change to the root text / scene-tree structure / anchors.
    const prevUnsupported = prevDoc ? unsupportedKeys(prevDoc) : new Set<string>()
    // Ink ops can erase a known line. Preserve a new standalone erase block
    // in a checkpoint when the previous state had no such line or marker.
    let complete = [...nextErased.keys()].every(key => prev.has(key) || prevErased.has(key))
    for (const key of unsupportedKeys(nextDoc)) {
        if (!prevUnsupported.has(key)) {
            complete = false
            break
        }
    }
    if (complete) {
        const prevFp = prevDoc ? structureFingerprint(prevDoc) : ''
        if (structureFingerprint(nextDoc) !== prevFp ||
            (prevDoc && changedLayerVisibilityRegister(prevDoc, nextDoc))) complete = false
    }
    return { ops, complete }
}

/**
 * Tombstones for strokes the CLOUD has live but the tablet (authoritative for
 * its own ink) no longer has AT ALL. xochitl's undo removes a block outright
 * (not a tombstone), so diffToOps never saw the deletion and the stroke lived
 * on in the cloud forever, so the tablet and cloud never converged.
 *
 * Deciding "absence = deletion" has two regimes, best first:
 *
 *  - CAUSAL BASE (`causalBaseRm`, the reconstruction at the daemon's
 *    x-base-revision — the exact state its file descends from): an item is a
 *    device deletion iff it was LIVE AT THE BASE and is absent from the
 *    device file. Items the cloud gained after the base (concurrent web ink,
 *    a revert resurrecting old-clock items, a late-flushed op from another
 *    session of the same author) are never touched. This is exact — no
 *    inference.
 *  - VERSION VECTOR (fallback when the base can't be reconstructed, e.g. its
 *    snapshot was pruned): the tablet has SEEN past this item's clock for its
 *    author, so its absence is treated as observed-and-removed. Heuristic: a
 *    same-author item that arrives out of clock order (two sessions sharing
 *    an author id, or a revert) can be falsely tombstoned — which is exactly
 *    why the causal base is preferred.
 *
 * USE ONLY in the device-authoritative direction (deviceRm is the source of
 * truth) — never to reconcile two peers, where absence is ambiguous.
 */
export function deviceRemovedTombstones(
    cloudRm: Uint8Array | null,
    deviceRm: Uint8Array,
    causalBaseRm?: Uint8Array | null,
): TombstoneOp[] {
    if (!cloudRm) return []
    const cloudDoc = RmDocument.parse(cloudRm)
    const deviceDoc = RmDocument.parse(deviceRm)
    const cloud = lineItems(cloudDoc)
    const erased = sceneTombstones(deviceDoc)
    const device = lineItems(deviceDoc, erased)
    if (causalBaseRm) {
        // keys lowercased throughout this branch: base, cloud and device files
        // may register the same author uuid with different casing in their
        // author tables, and a case mismatch here would fabricate a tombstone
        const liveAtBase = liveLineKeys(causalBaseRm)
        const onDevice = new Set([...device.keys(), ...sceneTombstones(deviceDoc).keys()])
        const out: TombstoneOp[] = []
        for (const [key, state] of cloud) {
            if (state.dead || !state.block.line || onDevice.has(key.toLowerCase())) continue
            if (liveAtBase.has(key.toLowerCase())) {
                out.push({ op: 'tombstone', id: idToOpRef(cloudDoc, state.block.itemId) })
            }
        }
        return out
    }
    const seen = deviceSeenClocks(deviceDoc)
    const out: TombstoneOp[] = []
    for (const [key, state] of cloud) {
        if (state.dead || !state.block.line || device.has(key) || erased.has(key)) continue
        const ref = idToOpRef(cloudDoc, state.block.itemId)
        const a = ref.author?.toLowerCase()
        if (!a) continue
        const max = seen.get(a)
        if (max !== undefined && ref.clock <= max) out.push({ op: 'tombstone', id: ref })
    }
    return out
}

/** Per-author max clock observed anywhere in a device file (anchor sentinels
 *  excluded) — the version vector both fallback paths share. */
function deviceSeenClocks(deviceDoc: RmDocument): Map<string, number> {
    const seen = new Map<string, number>()
    const SENTINEL = 2 ** 48
    for (const b of deviceDoc.blocks) {
        const id = (b as { itemId?: CrdtId }).itemId
        if (!id || id.part1 === 0 || id.part2 >= SENTINEL) continue
        const uuid = deviceDoc.authorTable().get(id.part1)?.toLowerCase()
        if (!uuid) continue
        if (id.part2 > (seen.get(uuid) ?? 0)) seen.set(uuid, id.part2)
    }
    return seen
}

/**
 * How to interpret an item that the PUBLISHER's file lacks entirely:
 *  - 'never': the publisher keeps tombstones for everything it deletes (our
 *    web client), so absence only ever means "never seen" — always re-add.
 *  - {base}: absence is a deletion iff the item was LIVE in the exact state
 *    the publisher's file descends from (the daemon's x-base-revision
 *    reconstruction) — exact, never drops a late-flushed or revert-restored
 *    item.
 *  - 'vector': legacy per-author max-clock heuristic (fallback when the base
 *    cannot be rebuilt); can falsely treat out-of-clock-order arrivals as
 *    deletions.
 *  - {browserBaseRm}: browser omissions still mean "never seen", but the relay
 *    can tell which ink it removed since the browser's confirmed checkpoint.
 */
export type AbsencePolicy = 'never' | 'vector' | { baseRm: Uint8Array } | { browserBaseRm: Uint8Array }

/** Lowercased `${authorUuid}:${clock}` keys of LIVE line items — author
 *  tables may register the same uuid with different casing across files. */
function liveLineKeys(rm: Uint8Array | RmDocument): Set<string> {
    const doc = rm instanceof RmDocument ? rm : RmDocument.parse(rm)
    const authors = doc.authorTable()
    const live = new Set<string>()
    for (const { block, dead } of lineItems(doc).values()) {
        const key = knownInkKey(block.itemId, authors)
        if (!dead && key !== undefined) live.add(key)
    }
    return live
}

/** Compare decoded line values with portable author references across files. */
function lineValue(d: RmDocument, b: SceneLineItemBlock): string {
    return JSON.stringify({
        dead: b.deletedLength,
        parent: idToOpRef(d, b.parentId),
        left: idToOpRef(d, b.leftId),
        right: idToOpRef(d, b.rightId),
        line: b.line
            ? {
                  tool: b.line.tool,
                  color: b.line.color,
                  thicknessScale: b.line.thicknessScale,
                  startingLength: b.line.startingLength,
                  timestamp: idToOpRef(d, b.line.timestamp),
                  moveId: b.line.moveId ? idToOpRef(d, b.line.moveId) : null,
                  points: b.line.points,
              }
            : null,
    })
}

function sameLineExtension(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, index) => byte === b[index])
}

function sameInkLine(base: RmDocument, before: SceneLineItemBlock, branch: RmDocument, after: SceneLineItemBlock): boolean {
    return lineValue(base, before) === lineValue(branch, after)
        && sameLineExtension(before.extraData, after.extraData)
        && sameLineExtension(before.extraValueData, after.extraValueData)
}

export class InkIdentityConflict extends Error {}

function erasedInkIdentities(doc: RmDocument): Set<string> {
    const authors = doc.authorTable()
    const erased = new Set<string>()
    for (const block of doc.blocks) {
        if (!isValuelessLineErase(block) && !isSceneErase(block)) continue
        const key = knownInkKey(block.itemId, authors)
        if (key !== undefined) erased.add(key)
    }
    return erased
}

function inkLineRefsAreKnown(block: SceneLineItemBlock, authors: ReadonlyMap<number, string>): boolean {
    const refs = [block.parentId, block.leftId, block.rightId, block.line?.timestamp, block.line?.moveId]
    return refs.every(ref => !ref || knownInkKey(ref, authors) !== undefined)
}

/** A valueless erase cannot prove the contents of a live duplicate. Use
 * the confirmed file to distinguish an old duplicate from unseen ink. */
export function verifyRetainedInkErase(base: RmDocument, head: RmDocument, branch: RmDocument): void {
    const erasedAtBase = erasedInkIdentities(base)
    if (!erasedAtBase.size) return
    const erasedAtHead = head === base ? erasedAtBase : erasedInkIdentities(head)
    const erasedOnBranch = erasedInkIdentities(branch)
    const retained = new Set([...erasedAtBase].filter(key => erasedAtHead.has(key) && erasedOnBranch.has(key)))
    if (!retained.size) return

    const baseAuthors = base.authorTable()
    const prior = new Map<string, SceneLineItemBlock[]>()
    for (const block of base.blocks) {
        if (!isLiveLine(block)) continue
        const key = knownInkKey(block.itemId, baseAuthors)
        if (key === undefined || !retained.has(key) || !inkLineRefsAreKnown(block, baseAuthors)) continue
        const records = prior.get(key)
        if (records) records.push(block)
        else prior.set(key, [block])
    }
    const branchAuthors = branch.authorTable()
    for (const block of branch.blocks) {
        if (!isLiveLine(block)) continue
        const key = knownInkKey(block.itemId, branchAuthors)
        if (key === undefined || !retained.has(key)) continue
        if (!inkLineRefsAreKnown(block, branchAuthors)
            || !prior.get(key)?.some(previous => sameInkLine(base, previous, branch, block))) {
            throw new InkIdentityConflict('A retained stroke erase accompanies unverified live ink')
        }
    }
}

/** An older branch may reuse the ID of a concurrently removed stroke for
 * fresh ink. Only matching content can be suppressed as carry-through. */
export function verifyRemovedInkIdentity(base: RmDocument, head: RmDocument, branch: RmDocument): void {
    const live = liveLineKeys(head)
    const liveAtBase = liveLineKeys(base)
    const baseAuthors = base.authorTable()
    const removed = new Map<string, SceneLineItemBlock[]>()
    for (const block of base.blocks) {
        if (!isLiveLine(block)) continue
        const key = knownInkKey(block.itemId, baseAuthors)
        if (key === undefined || !liveAtBase.has(key) || live.has(key)) continue
        const records = removed.get(key)
        if (records) records.push(block)
        else removed.set(key, [block])
    }
    if (!removed.size) return
    const branchAuthors = branch.authorTable()
    // Raw records can include a different stroke followed by a carry-through
    // block with the same identity. Canonicalizing first would hide that edit.
    for (const block of branch.blocks) {
        if (!isLiveLine(block)) continue
        const key = knownInkKey(block.itemId, branchAuthors)
        const prior = key === undefined ? undefined : removed.get(key)
        if (prior?.some(before => !sameInkLine(base, before, branch, block))) {
            throw new InkIdentityConflict('A removed stroke ID was reused for different ink')
        }
    }
}

/** A tablet may still carry a live stroke it observed before a sibling
 * removed it. Native undo can leave no dead block at the relay's head, so
 * diffing directly against that head would misread the old stroke as new.
 * Carry the deletion forward as a tombstone, keeping any anchors that point
 * at it. A stroke not live in the exact base is never changed here.
 * Return null if a restored/undone allocation reused the ID for a different
 * stroke: acknowledging it as deleted would overwrite a real local edit. */
export function preserveSharedInkDeletes(
    baseRm: Uint8Array, headRm: Uint8Array, deviceRm: Uint8Array,
): Uint8Array | null {
    const base = RmDocument.parse(baseRm)
    const current = liveLineKeys(headRm)
    const removed = new Map([...lineItems(base)].filter(([key, state]) =>
        !state.dead && !current.has(key.toLowerCase()),
    ).map(([key, state]) => [key.toLowerCase(), state.block]))
    if (!removed.size) return deviceRm
    const device = RmDocument.parse(deviceRm)
    let changed = false
    for (const [key, state] of lineItems(device)) {
        if (state.dead) continue
        const previouslyObserved = removed.get(key.toLowerCase())
        if (!previouslyObserved) continue
        // An unknown extension may also carry a real ink edit. Do not
        // silently normalize away bytes this codec cannot compare semantically.
        if (!sameInkLine(base, previouslyObserved, device, state.block)) return null
        state.block.deletedLength = 1
        state.block.line = null
        state.block.extraValueData = new Uint8Array()
        changed = true
    }
    return changed ? device.serialize() : deviceRm
}

/**
 * Does `cloudRm` hold content that `pusherRm` lacks? Backs the `merged` flag:
 * a pusher whose file misses any of the stored state must pull it back or its
 * replica silently diverges. Three superset signals:
 *  - items live in cloud but ABSENT from the pusher (diffToOps add ops),
 *  - structure/text differences (diffToOps fingerprint incompleteness),
 *  - items live in cloud but TOMBSTONED in the pusher — the restore case: a
 *    web revert resurrects an item the device still carries as dead; the
 *    plain diff is blind to dead→live, and without this signal the device
 *    would never learn its deletion was overridden.
 */
export function contentBeyond(pusherRm: Uint8Array, cloudRm: Uint8Array): boolean {
    const pusherDoc = RmDocument.parse(pusherRm)
    const cloudDoc = RmDocument.parse(cloudRm)
    const back = diffDocuments(pusherDoc, cloudDoc)
    if (back.ops.length > 0 || !back.complete) return true
    const pusher = lineItems(pusherDoc)
    const pusherDead = new Set([...sceneTombstones(pusherDoc).keys(), ...[...pusher]
        .filter(([, state]) => state.dead).map(([key]) => key)])
    for (const [key, s] of lineItems(cloudDoc)) {
        if (!s.dead && s.block.line && pusherDead.has(key.toLowerCase())) return true
    }
    // Canonical line state hides a stale live copy carried beside its erase.
    // A publisher needs the corrected snapshot when that raw copy is removed.
    const erased = inkErasePlacements(cloudDoc, true)
    if (!erased.size) return false
    const cloudAuthors = cloudDoc.authorTable()
    for (const block of cloudDoc.blocks) {
        if (isLiveLine(block)) {
            const key = inkPlacement(block, cloudAuthors)
            if (key !== undefined) erased.delete(key)
        }
    }
    const pusherAuthors = pusherDoc.authorTable()
    return pusherDoc.blocks.some(block => {
        if (!isLiveLine(block)) return false
        const key = inkPlacement(block, pusherAuthors)
        return key !== undefined && erased.has(key)
    })
}

/**
 * Every line item in `deviceRm` reproduced value-faithfully (verbatim points,
 * liveness, refs) in `reconRm`. The runtime byte-equality guard's
 * discriminator: a sha mismatch with all device items reproduced is the cloud
 * holding EXTRA content (web edits the tablet hasn't pulled — intended, the
 * merged pullback delivers it); any device item missing or altered is a diff
 * vocabulary gap that must demote the push to a snapshot.
 */
export function deviceLinesReproduced(deviceRm: Uint8Array, reconRm: Uint8Array): boolean {
    const dev = RmDocument.parse(deviceRm)
    const rec = RmDocument.parse(reconRm)
    const keyOf = (d: RmDocument, id: CrdtId) => {
        const r = idToOpRef(d, id)
        return `${r.author ?? 'sys'}:${r.clock}`
    }
    const got = new Map<string, string>()
    for (const b of rec.blocks) {
        if (b.type !== 'sceneLineItem') continue
        const blk = b as SceneLineItemBlock
        got.set(keyOf(rec, blk.itemId), lineValue(rec, blk))
    }
    for (const b of dev.blocks) {
        if (b.type !== 'sceneLineItem') continue
        const blk = b as SceneLineItemBlock
        if (got.get(keyOf(dev, blk.itemId)) !== lineValue(dev, blk)) return false
    }
    return true
}

/**
 * Keep only ink mutations since the tablet's confirmed base. An apparent
 * add for ink already live at the base carries a stroke the relay removed.
 * A lone tombstone already dead at the base must not undo a later restore.
 * Without a verified base the original operations pass through.
 */
export function gateTabletInkByBase(
    ops: Op[],
    causalBaseRm: Uint8Array | null,
): { ops: Op[]; rejectedAdd: boolean } {
    if (!causalBaseRm) return { ops, rejectedAdd: false }
    const liveAtBase = liveLineKeys(causalBaseRm)
    const keyOf = (id: { author?: string | null; clock: number }) =>
        `${id.author?.toLowerCase() ?? 'sys'}:${id.clock}`
    // An op with no author can also come from an unresolved author slot.
    // Do not use that fallback ID to prove that an addition is an old stroke.
    const carriedAdd = (id: AddItemOp['id']) => id.author !== null && liveAtBase.has(keyOf(id))
    // A brand-new-dead PAIR (add+tombstone, id unknown at base) passes
    // through whole: it is a new deletion of new content, and no web restore
    // can reference an id the cloud never saw. Dropping the pair as
    // "render-identical to absent" (pre-2026-07-16) broke BYTE equality —
    // the device file keeps the valueless dead block, the reconstruction
    // lacked it, and the daemon's sha-compare rewrote the page under the
    // pen. Only a LONE tombstone for an id not live at base is old news the
    // device carried through — dropping it is what protects a web restore.
    const paired = new Set<string>()
    for (const o of ops) {
        if (o.op === 'add') paired.add(keyOf(o.id))
    }
    let rejectedAdd = false
    const accepted = ops.filter((o) => {
        if (o.op === 'add') {
            if (!carriedAdd(o.id)) return true
            rejectedAdd = true
            return false
        }
        if (o.op === 'tombstone') {
            const key = keyOf(o.id)
            return paired.has(key) ? !carriedAdd(o.id) : liveAtBase.has(key)
        }
        return true
    })
    return { ops: accepted, rejectedAdd }
}

/** The native author number is only meaningful in its own file. */
function portableId(id: CrdtId, authors: ReadonlyMap<number, string>): string | undefined {
    if (id.part1 === 0) return `system:${id.part2}`
    const uuid = authors.get(id.part1)
    return uuid ? `${uuid.toLowerCase()}:${id.part2}` : undefined
}

function layerVisibilityRecords(doc: RmDocument, authors: ReadonlyMap<number, string>) {
    const layers = new Set(doc.layers().map(({ nodeId }) => `${nodeId.part1}:${nodeId.part2}`))
    const records = new Map<string, TreeNodeBlock | null>()
    for (const block of doc.blocks) {
        if (block.type !== 'treeNode' || !layers.has(`${block.nodeId.part1}:${block.nodeId.part2}`)) continue
        const key = portableId(block.nodeId, authors)
        if (key) records.set(key, records.has(key) ? null : block)
    }
    return records
}

function visibilityRegister(block: TreeNodeBlock, authors: ReadonlyMap<number, string>) {
    const timestamp = portableId(block.visible.timestamp, authors)
    return timestamp === undefined ? undefined : `${timestamp}:${block.visible.value}`
}

/** Layer visibility isn't carried by native ink deltas. Even an unchanged
 * boolean can bear a new write and must then take the snapshot path. */
function changedLayerVisibilityRegister(before: RmDocument, after: RmDocument): boolean {
    const beforeAuthors = before.authorTable()
    const afterAuthors = after.authorTable()
    const beforeLayers = layerVisibilityRecords(before, beforeAuthors)
    for (const [key, current] of layerVisibilityRecords(after, afterAuthors)) {
        const prior = beforeLayers.get(key)
        if (!current || !prior) continue
        const next = visibilityRegister(current, afterAuthors)
        const previous = visibilityRegister(prior, beforeAuthors)
        if (next !== undefined && previous !== undefined && next !== previous) return true
    }
    return false
}

/** Don't bind unmapped native references to a newly imported visibility author. */
function reservedAuthorSlots(doc: RmDocument, authors: ReadonlyMap<number, string>): Set<number> {
    const slots = new Set<number>()
    const visit = (value: unknown): void => {
        if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return
        if ('part1' in value && 'part2' in value && typeof value.part1 === 'number') {
            if (value.part1 !== 0 && !authors.has(value.part1)) slots.add(value.part1)
            return
        }
        if (value instanceof Map) {
            for (const item of value.values()) visit(item)
        } else {
            for (const item of Object.values(value)) visit(item)
        }
    }
    for (const block of doc.blocks) {
        visit(block)
        if (block.type !== 'rootText') continue
        for (const key of block.text.styles.keys()) {
            const slot = Number(key.split(':')[0])
            if (slot > 0 && !authors.has(slot)) slots.add(slot)
        }
    }
    return slots
}

/** Keep a relay visibility write that the tablet's file only carries through
 * from its known ancestor. An actual tablet edit keeps publisher precedence.
 * Scope this to matched, unambiguous existing layers; don't merge topology. */
function keepUnchangedLayerVisibility(incoming: RmDocument, cloud: RmDocument, ancestor: RmDocument): void {
    const inputAuthors = incoming.authorTable()
    const cloudAuthors = cloud.authorTable()
    const ancestorAuthors = ancestor.authorTable()
    const inputLayers = layerVisibilityRecords(incoming, inputAuthors)
    const cloudLayers = layerVisibilityRecords(cloud, cloudAuthors)
    const ancestorLayers = layerVisibilityRecords(ancestor, ancestorAuthors)
    let reserved: Set<number> | undefined
    for (const [key, input] of inputLayers) {
        const prior = ancestorLayers.get(key)
        const current = cloudLayers.get(key)
        if (!input || !prior || !current) continue
        const original = visibilityRegister(prior, ancestorAuthors)
        const received = visibilityRegister(input, inputAuthors)
        const latest = visibilityRegister(current, cloudAuthors)
        if (original === undefined || received !== original || latest === undefined || latest === original) continue
        const { timestamp, value } = current.visible
        const uuid = timestamp.part1 === 0 ? undefined : cloudAuthors.get(timestamp.part1)
        const part1 = uuid === undefined ? 0 : incoming.resolveAuthor(uuid, reserved ??= reservedAuthorSlots(incoming, inputAuthors))
        input.visible = { timestamp: { part1, part2: timestamp.part2 }, value }
    }
}

function sceneItemRecords(doc: RmDocument, authors: ReadonlyMap<number, string>) {
    const records = new Map<string, Extract<RmBlock, { itemId: CrdtId }> | null>()
    for (const block of doc.blocks) {
        if (!('itemId' in block)) continue
        const key = portableId(block.itemId, authors)
        if (key) records.set(key, records.has(key) ? null : block)
    }
    return records
}

function placementAsset(block: RmBlock): string | undefined {
    if (block.type === 'sceneImageItem' && block.image?.uuid.value.length === 16) {
        return bytesToUuidLE(block.image.uuid.value).toLowerCase()
    }
}

type ImageRegistration = { block: SceneImageInfoBlock; entry: ImageInfoEntry }

function imageRegistrations(doc: RmDocument): Map<string, ImageRegistration | null> {
    const registrations = new Map<string, ImageRegistration | null>()
    for (const block of doc.blocks) {
        if (block.type !== 'sceneImageInfo') continue
        for (const entry of block.images) {
            const uuid = entry.uuid.toLowerCase()
            registrations.set(uuid, registrations.has(uuid) ? null : { block, entry })
        }
    }
    return registrations
}

function countImagePlacements(doc: RmDocument): Map<string, number> {
    const counts = new Map<string, number>()
    for (const block of doc.blocks) {
        const uuid = placementAsset(block)
        if (uuid) counts.set(uuid, (counts.get(uuid) ?? 0) + 1)
    }
    return counts
}

function sameImageRef(a: CrdtId, aa: ReadonlyMap<number, string>, b: CrdtId, ba: ReadonlyMap<number, string>): boolean {
    const key = portableId(a, aa)
    return key !== undefined && key === portableId(b, ba)
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, index) => byte === b[index])
}

function sameImagePlacement(
    a: SceneImageItemBlock, aa: ReadonlyMap<number, string>,
    b: SceneImageItemBlock, ba: ReadonlyMap<number, string>,
): boolean {
    if (!a.image || !b.image || a.extraData.length || b.extraData.length ||
        a.extraValueData.length || b.extraValueData.length) return false
    const refs: [CrdtId, CrdtId][] = [[a.itemId, b.itemId], [a.parentId, b.parentId],
        [a.leftId, b.leftId], [a.rightId, b.rightId], [a.image.timestamp, b.image.timestamp],
        [a.image.uuid.timestamp, b.image.uuid.timestamp]]
    if (!refs.every(([x, y]) => sameImageRef(x, aa, y, ba))) return false
    return sameBytes(writeBlocks([a]), writeBlocks([{
        ...b, itemId: a.itemId, parentId: a.parentId, leftId: a.leftId, rightId: a.rightId,
        image: {
            ...b.image, timestamp: a.image.timestamp,
            uuid: { ...b.image.uuid, timestamp: a.image.uuid.timestamp },
        },
    }]))
}

function sameImageRegistration(
    a: ImageRegistration, aa: ReadonlyMap<number, string>,
    b: ImageRegistration, ba: ReadonlyMap<number, string>,
): boolean {
    return !a.block.extraData.length && !b.block.extraData.length &&
        a.block.version.min === b.block.version.min && a.block.version.current === b.block.version.current &&
        a.entry.filename.value === b.entry.filename.value && sameBytes(a.entry.flags.value, b.entry.flags.value) &&
        sameImageRef(a.entry.filename.timestamp, aa, b.entry.filename.timestamp, ba) &&
        sameImageRef(a.entry.flags.timestamp, aa, b.entry.flags.timestamp, ba)
}

function sameLineOrigin(
    a: SceneLineItemBlock, aa: ReadonlyMap<number, string>,
    b: SceneLineItemBlock, ba: ReadonlyMap<number, string>,
): boolean {
    if (!a.line || !b.line || a.deletedLength || b.deletedLength ||
        a.extraData.length || b.extraData.length || a.extraValueData.length || b.extraValueData.length) return false
    const refs: [CrdtId, CrdtId][] = [[a.itemId, b.itemId], [a.parentId, b.parentId],
        [a.leftId, b.leftId], [a.rightId, b.rightId], [a.line.timestamp, b.line.timestamp]]
    if (a.line.moveId && b.line.moveId) refs.push([a.line.moveId, b.line.moveId])
    else if (a.line.moveId || b.line.moveId) return false
    if (!refs.every(([x, y]) => sameImageRef(x, aa, y, ba))) return false
    return sameBytes(writeBlocks([a]), writeBlocks([{
        ...b, itemId: a.itemId, parentId: a.parentId, leftId: a.leftId, rightId: a.rightId,
        line: { ...b.line, timestamp: a.line.timestamp, moveId: a.line.moveId },
    }]))
}

export class SnapshotImageConflict extends Error {}

/** Preserve a fresh relay image and its registration on a shared layer.
 * Exact ancestry distinguishes a concurrent addition from a native removal.
 * A known addition that cannot be carried holds both versions in place. */
function keepConcurrentImageAdditions(
    incoming: RmDocument, cloud: RmDocument, ancestor: RmDocument,
    originalAuthors: ReadonlyMap<number, string>, replayedLines: ReadonlySet<string>,
): void {
    const relayImages = cloud.blocks.flatMap((block) => {
        if (block.type !== 'sceneImageItem' || !block.image || block.deletedLength) return []
        const asset = placementAsset(block)
        return asset ? [{ block, asset, image: block.image }] : []
    })
    if (relayImages.length === 0) return
    const baseRegistrations = imageRegistrations(ancestor)
    const basePlacements = countImagePlacements(ancestor)
    const images = relayImages.filter(({ asset }) => !baseRegistrations.has(asset) && !basePlacements.has(asset))
    if (images.length === 0) return
    const structuralTypes = new Set<number>([
        BlockType.AuthorIds, BlockType.TreeNode, BlockType.SceneTree, BlockType.SceneGroupItem,
        BlockType.SceneGlyphItem, BlockType.SceneLineItem, BlockType.SceneTextItem, BlockType.SceneTombstoneItem,
        BlockType.SceneImageInfo, BlockType.SceneImageItem, BlockType.RootText, BlockType.SceneInfo,
    ])
    if ([incoming, cloud, ancestor].some((doc) => doc.blocks.some((block) =>
        block.type === 'raw' && structuralTypes.has(block.blockType)))) {
        throw new SnapshotImageConflict('An opaque scene record prevents merging the image')
    }

    const inputAuthors = incoming.authorTable()
    const cloudAuthors = cloud.authorTable()
    const ancestorAuthors = ancestor.authorTable()
    // Appends use clocks beyond their left origins. This lets a newly
    // imported image also serve as an origin even if block order differs.
    images.sort(({ block: a }, { block: b }) => {
        const byClock = a.itemId.part2 - b.itemId.part2
        if (byClock) return byClock
        const left = portableId(a.itemId, cloudAuthors) ?? ''
        const right = portableId(b.itemId, cloudAuthors) ?? ''
        return left < right ? -1 : left > right ? 1 : 0
    })
    const inputLayers = layerVisibilityRecords(incoming, inputAuthors)
    const cloudLayers = layerVisibilityRecords(cloud, cloudAuthors)
    const ancestorLayers = layerVisibilityRecords(ancestor, ancestorAuthors)
    const inputItems = sceneItemRecords(incoming, inputAuthors)
    const cloudItems = sceneItemRecords(cloud, cloudAuthors)
    const ancestorItems = sceneItemRecords(ancestor, ancestorAuthors)
    const deletedRanges = incoming.blocks.flatMap((block) =>
        'itemId' in block && block.deletedLength > 1 ? [block] : [])
    const inputRegistrations = imageRegistrations(incoming)
    const inputPlacements = countImagePlacements(incoming)
    const cloudRegistrations = imageRegistrations(cloud)
    const cloudPlacements = countImagePlacements(cloud)
    const opaqueAuthorRefs = incoming.blocks.some((block) => block.type === 'raw' || block.extraData.length > 0 ||
        ('extraValueData' in block && block.extraValueData.length > 0))
    if (opaqueAuthorRefs && [...inputAuthors].some(([slot, uuid]) => originalAuthors.get(slot) !== uuid)) {
        throw new SnapshotImageConflict('The merged page introduced an author slot beside opaque records')
    }
    const retained = new Set<string>()
    const ancestorClock = ancestor.maxClock()
    const reserved = reservedAuthorSlots(incoming, inputAuthors)
    const authorSlots = new Map<string, number>()
    for (const [slot, author] of inputAuthors) {
        const uuid = author.toLowerCase()
        if (slot > 0 && !authorSlots.has(uuid)) authorSlots.set(uuid, slot)
    }
    let freeSlots = 0
    for (let slot = 1; slot <= 255; slot++) {
        if (!inputAuthors.has(slot) && !reserved.has(slot)) freeSlots++
    }

    for (const { block, image, asset } of images) {
        const registration = cloudRegistrations.get(asset)
        const id = portableId(block.itemId, cloudAuthors)
        if (!registration || registration.block.extraData.length || !id || cloudItems.get(id) !== block ||
            cloudPlacements.get(asset) !== 1) {
            throw new SnapshotImageConflict('The relay image placement or registry is ambiguous')
        }
        const current = inputItems.get(id)
        const registered = inputRegistrations.get(asset)
        if (current?.type === 'sceneImageItem' && registered && inputPlacements.get(asset) === 1 &&
            sameImagePlacement(current, inputAuthors, block, cloudAuthors) &&
            sameImageRegistration(registered, inputAuthors, registration, cloudAuthors)) {
            retained.add(id)
            continue
        }
        if (inputItems.has(id) || inputRegistrations.has(asset) || inputPlacements.has(asset) ||
            block.extraData.length || block.extraValueData.length || block.itemId.part1 === 0 ||
            !isEndMarker(block.rightId) || block.itemId.part2 <= ancestorClock) {
            throw new SnapshotImageConflict('An incompatible image placement or registration must be retained separately')
        }
        const clock = block.itemId.part2
        if (deletedRanges.some(({ itemId, deletedLength }) => clock >= itemId.part2 &&
            clock < itemId.part2 + deletedLength && portableId(crdtId(itemId.part1, clock), inputAuthors) === id)) {
            throw new SnapshotImageConflict('The image identity overlaps a removed item range')
        }
        const layer = portableId(block.parentId, cloudAuthors)
        const sourceLayer = layer && cloudLayers.get(layer)
        const targetLayer = layer && inputLayers.get(layer)
        const baseLayer = layer && ancestorLayers.get(layer)
        if (!sourceLayer || !targetLayer || !baseLayer || !crdtIdEquals(block.parentId, sourceLayer.nodeId)) {
            throw new SnapshotImageConflict('The image layer is not shared by both versions')
        }

        let leftId = block.leftId
        if (!isEndMarker(leftId)) {
            const key = portableId(leftId, cloudAuthors)
            if (!key || leftId.part2 >= block.itemId.part2) throw new SnapshotImageConflict('The image origin is not resolvable')
            const old = ancestorItems.get(key)
            const current = inputItems.get(key)
            const source = cloudItems.get(key)
            const commonOrigin = old && crdtIdEquals(old.parentId, baseLayer.nodeId)
            const replayedOrigin = replayedLines.has(key) && current?.type === 'sceneLineItem' &&
                source?.type === 'sceneLineItem' && sameLineOrigin(current, inputAuthors, source, cloudAuthors)
            if (!current || !source || !crdtIdEquals(leftId, source.itemId) ||
                !crdtIdEquals(source.parentId, sourceLayer.nodeId) ||
                !crdtIdEquals(current.parentId, targetLayer.nodeId) ||
                (!commonOrigin && !retained.has(key) && !replayedOrigin)) {
                throw new SnapshotImageConflict('The image origin is not shared')
            }
            leftId = current.itemId
        }

        const { entry, block: sourceRegistry } = registration
        const references = [block.itemId, image.timestamp, image.uuid.timestamp, entry.filename.timestamp, entry.flags.timestamp]
        if (references.some((ref) => ref.part1 > 0 && !cloudAuthors.has(ref.part1))) {
            throw new SnapshotImageConflict('The image refers to an unresolved author')
        }
        const newAuthors = new Set(references.filter((ref) => ref.part1 > 0)
            .map((ref) => cloudAuthors.get(ref.part1)!.toLowerCase()).filter((uuid) => !authorSlots.has(uuid)))
        if (newAuthors.size > freeSlots || (newAuthors.size > 0 && opaqueAuthorRefs)) {
            throw new SnapshotImageConflict('The image requires an author slot whose use is not safe')
        }
        const remap = (ref: CrdtId): CrdtId => {
            if (ref.part1 === 0) return ref
            const uuid = cloudAuthors.get(ref.part1)!
            const key = uuid.toLowerCase()
            let slot = authorSlots.get(key)
            if (slot === undefined) {
                slot = incoming.resolveAuthor(uuid, reserved)
                authorSlots.set(key, slot)
                freeSlots--
            }
            return crdtId(slot, ref.part2)
        }
        const importedEntry = {
            ...entry,
            filename: { ...entry.filename, timestamp: remap(entry.filename.timestamp) },
            flags: { ...entry.flags, timestamp: remap(entry.flags.timestamp) },
        }
        const registry = incoming.blocks.find((candidate) => candidate.type === 'sceneImageInfo' &&
            candidate.extraData.length === 0 && candidate.version.min === sourceRegistry.version.min &&
            candidate.version.current === sourceRegistry.version.current)
        if (registry?.type === 'sceneImageInfo') registry.images.push(importedEntry)
        else incoming.blocks.push({ ...sourceRegistry, images: [importedEntry] })

        const placement = {
            ...block, itemId: remap(block.itemId), parentId: targetLayer.nodeId, leftId,
            image: { ...image, timestamp: remap(image.timestamp),
                uuid: { ...image.uuid, timestamp: remap(image.uuid.timestamp) } },
        }
        incoming.blocks.push(placement)
        inputItems.set(id, placement)
        retained.add(id)
    }

    // Preserve a relay erase accompanying an addition only when the tablet
    // kept the exact ancestral image. A move or competing edit is ambiguous.
    for (const tombstone of cloud.blocks) {
        if (tombstone.type !== 'sceneImageItem' || tombstone.deletedLength !== 1 || tombstone.image) continue
        const id = portableId(tombstone.itemId, cloudAuthors)
        if (!id || cloudItems.get(id) !== tombstone) {
            throw new SnapshotImageConflict('The erased image has an unresolved identity')
        }
        const original = ancestorItems.get(id)
        if (!original || original.type !== 'sceneImageItem' || original.deletedLength) continue
        const asset = placementAsset(original)
        if (!asset || cloudPlacements.has(asset)) {
            throw new SnapshotImageConflict('A replacement placement cannot be merged as an image erase')
        }
        const current = inputItems.get(id)
        if (!inputItems.has(id) && !inputPlacements.has(asset)) continue
        if (current?.deletedLength && !inputPlacements.has(asset)) continue
        const priorRegistration = baseRegistrations.get(asset)
        const currentRegistration = inputRegistrations.get(asset)
        if (
            !current || current.type !== 'sceneImageItem' || !priorRegistration || !currentRegistration ||
            tombstone.extraData.length || tombstone.extraValueData.length ||
            inputPlacements.get(asset) !== 1 || basePlacements.get(asset) !== 1 ||
            !sameImageRef(original.parentId, ancestorAuthors, tombstone.parentId, cloudAuthors) ||
            !sameImageRef(original.leftId, ancestorAuthors, tombstone.leftId, cloudAuthors) ||
            !sameImageRef(original.rightId, ancestorAuthors, tombstone.rightId, cloudAuthors) ||
            !sameImagePlacement(original, ancestorAuthors, current, inputAuthors) ||
            !sameImageRegistration(priorRegistration, ancestorAuthors, currentRegistration, inputAuthors)
        ) throw new SnapshotImageConflict('The image was erased and changed on separate versions')
        incoming.tombstone(current.itemId)
    }
}

// A stroke replay alone cannot distinguish an erased layer from an absent
// parent. Resolve the membership in the tablet's author slots before applying
// the snapshot's independent ink, text and image policies.
function keepEditedLayerLinks(
    tablet: RmDocument, relay: RmDocument, ancestor: RmDocument,
    base: Uint8Array, cloud: Uint8Array, incoming: Uint8Array,
) {
    const before = ancestor.authorTable()
    const groups = new Set(ancestor.blocks.flatMap(b => b.type === 'sceneGroupItem' && b.nodeId && !b.deletedLength
        ? [portableId(b.itemId, before)] : []))
    const erased = new Set<string>()
    for (const doc of [tablet, relay]) {
        const authors = doc.authorTable()
        for (const item of doc.blocks) {
            if (item.type !== 'sceneGroupItem' || !item.deletedLength) continue
            const key = portableId(item.itemId, authors)
            if (key && groups.has(key)) erased.add(key)
        }
    }
    if (!erased.size) return
    const result = mergeNativePages(base, cloud, incoming)
    if (!result.ok) throw new InkIdentityConflict(result.reason)
    const links = new Map(RmDocument.parse(result.bytes).blocks.flatMap(b =>
        b.type === 'sceneGroupItem' ? [[crdtIdKey(b.itemId), b] as const] : []))
    const authors = tablet.authorTable()
    for (const [index, item] of tablet.blocks.entries()) {
        if (item.type !== 'sceneGroupItem' || !erased.has(portableId(item.itemId, authors) ?? '')) continue
        const link = links.get(crdtIdKey(item.itemId))
        if (!link || ![link.parentId, link.nodeId, link.leftId, link.rightId].every(ref => !ref || portableId(ref, authors))) {
            throw new InkIdentityConflict('Unknown layer membership author')
        }
        tablet.blocks[index] = link
    }
}

/**
 * CRDT-merge for snapshot publication: union `other` (the server's current
 * reconstruction — edits the publisher may not have seen) INTO `base` (the
 * incoming bytes). Ink unions by item id with deleted-wins (via the same
 * diff the device path uses); root text unions per character id with
 * deleted-wins and LWW styles; the publisher's tree/anchor structure wins.
 * For a tablet with a known ancestor, carry forward a relay visibility
 * change where the tablet did not edit that existing layer register.
 * Lines whose parent group does not exist in `base` reparent to the first
 * layer instead of orphaning invisibly.
 *
 * Before this existed a snapshot stored the publisher's bytes VERBATIM: a
 * web edit landing between the tablet's pull and push (or tablet typing
 * landing before a web snapshot) was silently clobbered.
 */
export function mergeForSnapshot(
    baseRm: Uint8Array,
    otherRm: Uint8Array | null,
    absence: AbsencePolicy = 'vector',
    textLineage?: RootTextMergeLineage,
): Uint8Array {
    if (!otherRm || (baseRm.length === otherRm.length && baseRm.every((byte, i) => byte === otherRm[i]))) {
        if (textLineage) textLineage.result = textLineage.relay ?? textLineage.publisher
        return baseRm
    }
    const baseDoc = RmDocument.parse(baseRm)
    const otherDoc = RmDocument.parse(otherRm)
    const tabletBase = typeof absence === 'object' && 'baseRm' in absence ? absence.baseRm : null
    // Only a tablet editing the exact accepted native bytes can replace an unknown text block.
    if (tabletBase !== otherRm) verifyOpaqueRootText(baseDoc, otherDoc)
    const originalAuthors = tabletBase && tabletBase !== otherRm &&
        otherDoc.blocks.some((block) => block.type === 'sceneImageItem' && block.image && !block.deletedLength)
        ? baseDoc.authorTable()
        : undefined
    const replayedLines = originalAuthors ? new Set<string>() : undefined
    rootTextUnresolvedMergeSlots(baseDoc, otherDoc)
    const browserBase = typeof absence === 'object' && 'browserBaseRm' in absence ? absence.browserBaseRm : null
    const ancestor = tabletBase ?? browserBase
    const ancestorDoc = ancestor && RmDocument.parse(ancestor)
    const liveAtBase = ancestorDoc && liveLineKeys(ancestorDoc)
    if (ancestorDoc && liveAtBase) {
        verifyRemovedInkIdentity(ancestorDoc, otherDoc, baseDoc)
        if (tabletBase) keepRestoredInk(baseDoc, otherDoc, liveAtBase)
        keepPhysicalInkRemovals(baseDoc, otherDoc, liveAtBase)
    }
    if (tabletBase && ancestorDoc && tabletBase !== otherRm) {
        keepEditedLayerLinks(baseDoc, otherDoc, ancestorDoc, tabletBase, otherRm, baseRm)
    }
    mergeSceneErasures(baseDoc, otherDoc)
    removeDuplicateLiveInk(baseDoc, otherDoc)
    const { ops } = diffDocuments(baseDoc, otherDoc)
    if (ops.length > 0) {
        // The union re-adds strokes `otherRm` has that `baseRm` lacks, to protect
        // CONCURRENT edits the base hasn't pulled yet. But "absent" is ambiguous:
        // a stroke the publisher AUTHORED and then DELETED (xochitl's undo
        // removes the block outright) is also absent — re-adding it resurrects
        // a phantom. The AbsencePolicy decides.
        const seen = absence === 'vector' ? deviceSeenClocks(baseDoc) : null
        const inkOps = ops
            .filter((o): o is AddItemOp | TombstoneOp => o.op === 'add' || o.op === 'tombstone')
            .filter((o) => {
                if (o.op === 'tombstone') return true // deletions always apply
                if (absence === 'never' || browserBase) return true
                const a = o.id.author?.toLowerCase()
                if (!a) return true // system author: keep
                if (liveAtBase) return !liveAtBase.has(`${a}:${o.id.clock}`)
                const max = seen!.get(a)
                return max === undefined || o.id.clock > max
            })
        applyInkDeltas(baseDoc, inkOps)
        if (replayedLines) {
            for (const op of inkOps) {
                if (op.op === 'add' && op.payload.kind === 'line') {
                    replayedLines.add(`${op.id.author ?? 'system'}:${op.id.clock}`)
                }
            }
        }
        // A detached layer still owns its old strokes. Moving them to the
        // first visible layer would bring back deliberately hidden ink.
        const validParents = new Set<string>()
        for (const b of baseDoc.blocks) {
            if ((b.type === 'sceneGroupItem' || (tabletBase && b.type === 'treeNode')) && b.nodeId) {
                validParents.add(`${b.nodeId.part1}:${b.nodeId.part2}`)
            }
        }
        validParents.add('0:1')
        const firstLayer = baseDoc.layers()[0]?.nodeId
        if (firstLayer) {
            for (const b of baseDoc.blocks) {
                if (b.type !== 'sceneLineItem') continue
                const key = `${b.parentId.part1}:${b.parentId.part2}`
                if (!validParents.has(key)) b.parentId = firstLayer
            }
        }
    }
    if (textLineage) mergeRootTextInto(baseDoc, otherDoc, textLineage)
    else mergeLegacyRootTextInto(baseDoc, otherDoc)
    if (tabletBase) {
        const previous = RmDocument.parse(tabletBase)
        keepUnchangedLayerVisibility(baseDoc, otherDoc, previous)
        if (originalAuthors && replayedLines) {
            keepConcurrentImageAdditions(baseDoc, otherDoc, previous, originalAuthors, replayedLines)
        }
    }
    if (textLineage?.relay && sameNonTextWire(baseDoc, otherDoc)
        && rootTextStateKey(baseDoc, textLineage.result) === rootTextStateKey(otherDoc, textLineage.relay)) {
        textLineage.result = textLineage.relay
        return otherRm
    }
    return baseDoc.serialize()
}

/** A replay may only freshen root text clocks. Keep the current projection
 *  if every other block is byte-identical and its author references retain
 *  their meaning. Opaque references require the entire author table to match.
 *  A caller comparing scene structure can exclude separately merged ink. */
export function sameNonTextWire(a: RmDocument, b: RmDocument, { ignoreInk = false } = {}): boolean {
    const nativeBlocks = (doc: RmDocument) => doc.blocks.filter(block =>
        block.type !== 'rootText' && block.type !== 'authorIds' &&
        !(ignoreInk && (block.type === 'sceneLineItem' || isSceneErase(block))),
    )
    const blocks = nativeBlocks(a)
    const peer = nativeBlocks(b)
    if (!sameBytes(writeBlocks(blocks), writeBlocks(peer))) return false
    const authorMetadata = (doc: RmDocument) => doc.blocks.flatMap(block =>
        block.type === 'authorIds' ? [{ ...block, authors: new Map<number, string>() }] : [],
    )
    if (!sameBytes(writeBlocks(authorMetadata(a)), writeBlocks(authorMetadata(b)))) return false
    const aAuthors = a.authorTable()
    const bAuthors = b.authorTable()
    const sameAuthor = (index: number) => index === 0 || aAuthors.get(index)?.toLowerCase() === bAuthors.get(index)?.toLowerCase()
    if (aAuthors.size === bAuthors.size && [...aAuthors.keys()].every(sameAuthor)) return true
    const known = (value: unknown): boolean => {
        if (value instanceof Uint8Array) return value.length === 0
        if (value instanceof Map) return [...value.values()].every(known)
        if (value === null || typeof value !== 'object') return true
        if ('part1' in value && typeof value.part1 === 'number' && 'part2' in value) return sameAuthor(value.part1)
        return Object.values(value).every(known)
    }
    return blocks.every(block => block.type !== 'raw' && known(block))
}

/** A native undo removes the block entirely. Carry that physical removal
 * forward so a subsequent native redo can restore the same item ID. */
function keepPhysicalInkRemovals(publisher: RmDocument, relay: RmDocument, liveAtBase: ReadonlySet<string>): void {
    const erased = sceneTombstones(relay)
    const retained = new Set([...lineItems(relay, erased).keys(), ...erased.keys()])
    const publisherAuthors = publisher.authorTable()
    const removed = new Set<string>()
    for (const { block, dead } of lineItems(publisher).values()) {
        const key = knownInkKey(block.itemId, publisherAuthors)
        if (!dead && key !== undefined && liveAtBase.has(key) && !retained.has(key)) removed.add(key)
    }
    removeLineBlocks(publisher, removed)
}

/** A tablet can carry an old erasure while writing another part of the page.
 * Keep a concurrent restore when the tablet had already seen the item dead. */
function keepRestoredInk(publisher: RmDocument, relay: RmDocument, liveAtBase: ReadonlySet<string>): void {
    const erased = sceneTombstones(publisher)
    const lines = lineItems(publisher, erased)
    const authors = relay.authorTable()
    const restored = new Set<string>()
    for (const { block, dead } of lineItems(relay).values()) {
        if (dead) continue
        const key = knownInkKey(block.itemId, authors)
        if (key !== undefined && !liveAtBase.has(key) && (erased.has(key) || lines.get(key)?.dead)) {
            restored.add(key)
        }
    }
    removeLineBlocks(publisher, restored, true)
}

export class SceneEraseAuthorConflict extends Error {}

/** Preserve explicit native scene erases across snapshot merges. An omitted
 * marker is not a restore, and its deleted ID cannot carry a live line too. */
function mergeSceneErasures(publisher: RmDocument, relay: RmDocument): void {
    const existing = sceneTombstones(publisher)
    const authors = relay.authorTable()
    const incoming = sceneTombstones(relay, authors)
    if (relay.blocks.some(block => isSceneErase(block) && knownInkKey(block.itemId, authors) === undefined)) {
        throw new SceneEraseAuthorConflict('Scene erase has an unknown item author')
    }
    if (!existing.size && !incoming.size) return
    const localAuthors = publisher.authorTable()
    const mapped = new Map<number, number>()
    let reserved: Set<number> | undefined
    const remap = (id: CrdtId) => {
        if (id.part1 === 0) return id
        let slot = mapped.get(id.part1)
        if (slot === undefined) {
            const uuid = authors.get(id.part1)
            if (!uuid) throw new SceneEraseAuthorConflict('Scene erase references an unknown author')
            try {
                slot = publisher.resolveAuthor(uuid, reserved ??= reservedAuthorSlots(publisher, localAuthors))
            } catch (cause) {
                throw new SceneEraseAuthorConflict('Scene erase could not register its author', { cause })
            }
            mapped.set(id.part1, slot)
        }
        return crdtId(slot, id.part2)
    }
    for (const [key, block] of incoming) {
        if (existing.has(key)) continue
        if ((block.extraData.length || block.extraValueData.length)
            && [...authors].some(([slot, uuid]) => localAuthors.get(slot)?.toLowerCase() !== uuid.toLowerCase())) {
            throw new SceneEraseAuthorConflict('Cannot remap opaque scene erase data')
        }
        const erase = {
            ...block, itemId: remap(block.itemId), parentId: remap(block.parentId),
            leftId: remap(block.leftId), rightId: remap(block.rightId),
        }
        publisher.blocks.push(erase)
        existing.set(key, erase)
    }
    removeLineBlocks(publisher, new Set(existing.keys()))
}

/** A valueless line in both replicas is durable erase evidence. Remove any
 * appended live copy in that same placement, leaving physical undo absent. */
function removeDuplicateLiveInk(publisher: RmDocument, relay: RmDocument): void {
    const relayErases = inkErasePlacements(relay)
    if (!relayErases.size) return
    const duplicated = inkErasePlacements(publisher)
    const authors = publisher.authorTable()
    removeSelectedBlocks(publisher, block => {
        if (!isLiveLine(block)) return false
        const key = inkPlacement(block, authors)
        return key !== undefined && relayErases.has(key) && duplicated.has(key)
    })
}

/** Keep physical undo in a checkpoint after the op log recorded it as a
 * tombstone. Other tombstones, including actual eraser strokes, stay intact. */
export function removeInferredUndoTombstones(rm: Uint8Array, removals: readonly TombstoneOp[]): Uint8Array {
    const inferred = new Set(removals.map(({ id }) => `${id.author?.toLowerCase() ?? 'sys'}:${id.clock}`))
    const doc = RmDocument.parse(rm)
    return removeLineBlocks(doc, inferred) ? doc.serialize() : rm
}

function removeLineBlocks(doc: RmDocument, remove: ReadonlySet<string>, includeErasures = false): boolean {
    if (!remove.size) return false
    const authors = doc.authorTable()
    return removeSelectedBlocks(doc, block => {
        if (block.type !== 'sceneLineItem' && !(includeErasures && isSceneErase(block))) return false
        const key = knownInkKey(block.itemId, authors)
        return key !== undefined && remove.has(key)
    })
}

function removeSelectedBlocks(doc: RmDocument, remove: (block: RmBlock) => boolean): boolean {
    let write = 0
    for (const block of doc.blocks) {
        if (!remove(block)) doc.blocks[write++] = block
    }
    if (write === doc.blocks.length) return false
    doc.blocks.length = write
    return true
}

/**
 * CLONE COLLISION quarantine: two devices restored from the same xochitl
 * backup share an author uuid AND continue
 * the same global Lamport counter, so two DIFFERENT concurrently-drawn
 * strokes can carry the SAME (author, clock) id. The portable key then
 * aliases them: diffToOps sees "already present" and silently drops one
 * stroke, and the page never converges.
 *
 * Before diffing, re-key any live device item whose id collides with a
 * DIFFERENT-geometry live cloud item to a fresh clock (above both files'
 * maxima), fixing up sibling leftId/rightId references. The device pulls
 * the union back (its file is regenerated from cloud ops), so the re-key
 * sticks and later pushes are collision-free.
 */
export function rekeyCloneCollisions(
    cloudRm: Uint8Array | null,
    deviceRm: Uint8Array,
): { bytes: Uint8Array; rekeyed: number } {
    if (!cloudRm) return { bytes: deviceRm, rekeyed: 0 }
    const cloudDoc = RmDocument.parse(cloudRm)
    const deviceDoc = RmDocument.parse(deviceRm)
    const cloud = lineItems(cloudDoc)
    const device = lineItems(deviceDoc)

    // float32-quantized: the .rm stores float32, so any float64-precision
    // writer upstream (op payloads, merges) must not make a stroke look like
    // a clone of itself. Exact-string comparison of float64 values did
    // exactly that once (2026-07-14: rounded op copies vs device floats
    // re-keyed every stroke on every push, rewriting pages under the pen).
    const geoOf = ({ block }: LineState) => {
        const v1 = block.version.current === 1
        return block.line?.points.map((p) => {
            // Match the historic width quantization used by portable v2 replay.
            const width = v1 ? Math.round(p.width) : p.width
            return `${Math.fround(p.x)},${Math.fround(p.y)},${width}`
        }).join(';') ?? ''
    }
    const collisions: { old: CrdtId }[] = []
    for (const [key, state] of device) {
        if (state.dead || !state.block.line) continue
        const other = cloud.get(key)
        if (!other || other.dead || !other.block.line) continue
        if (geoOf(state) !== geoOf(other)) collisions.push({ old: state.block.itemId })
    }
    if (collisions.length === 0) return { bytes: deviceRm, rekeyed: 0 }

    let nextClock = Math.max(cloudDoc.maxClock(), deviceDoc.maxClock())
    const SENTINEL = 2 ** 48
    const eq = (a: CrdtId, b: CrdtId) => a.part1 === b.part1 && a.part2 === b.part2
    for (const { old } of collisions) {
        nextClock += 1
        if (nextClock >= SENTINEL) break // never mint anchor-sentinel clocks
        const fresh = { part1: old.part1, part2: nextClock }
        for (const b of deviceDoc.blocks) {
            const blk = b as unknown as {
                itemId?: CrdtId
                leftId?: CrdtId
                rightId?: CrdtId
            }
            if (blk.itemId && eq(blk.itemId, old)) blk.itemId = fresh
            if (blk.leftId && eq(blk.leftId, old)) blk.leftId = fresh
            if (blk.rightId && eq(blk.rightId, old)) blk.rightId = fresh
        }
    }
    return { bytes: deviceDoc.serialize(), rekeyed: collisions.length }
}
