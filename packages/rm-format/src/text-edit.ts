/**
 * Root-text MUTATION: mint typed-text edits under our author identity, the
 * same CRDT discipline the ink uses (E2). Items are runs with implicit
 * per-char ids; deletions TOMBSTONE (deletedLength, ids preserved — anchors
 * and ordering depend on them); styles are per-paragraph LWW. The device
 * merges these like any other author's edits.
 */

import { type CrdtId, type LwwValue, RESERVED_CLOCK_FLOOR, crdtId, crdtIdEquals, crdtIdKey, lww } from './crdt-id.js'
import { DataStream } from './bytes.js'
import { CrdtSequence, toposortItems, type CrdtSequenceItem } from './crdt-sequence.js'
import type { Text } from './scene-items.js'
import { expandItem, expandRootTextSequence, paragraphStyleWriteExtra, rootTextFormatState } from './text-doc.js'
import type { RmDocument } from './document.js'
import { BlockType, storedTextSequence, usesStoredTextOrder, uuidToBytesLE, effectiveRootTextWidth, type RawBlock, type RootTextBlock, type TextItem } from './blocks.js'

const ZERO = crdtId(0, 0)
const EMPTY = new Uint8Array(0)
const SYSTEM_UUID = '00000000-0000-0000-0000-000000000000'

/** Rebuild the parsed-view sequence from the raw items after a mutation.
 *  EXPANDED to per-char items: run-level integration cannot place an item
 *  whose left id points INSIDE another run (mid-run inserts, the normal
 *  case) — the linearizer expands for the same reason. */
function reindex(block: RootTextBlock, expand = charsIn): void {
    block.text.items = block.storedTextOrder
        ? storedTextSequence(block.textItems)
        : expandRootTextSequence(block.textItems, expand)
}

function isOpaqueRootText(block: RmDocument['blocks'][number]): block is RawBlock {
    return block.type === 'raw' && block.blockType === BlockType.RootText
}

export function assertNoOpaqueRootText(doc: RmDocument): void {
    if (doc.blocks.some(isOpaqueRootText)) {
        throw new RootTextWireConflict('This page already contains native text Weft cannot edit')
    }
}

/** Create an empty root text column (device defaults) on a page without
 *  one. Throws if the page already has typed text. */
export function createRootText(
    doc: RmDocument,
    opts: { posX?: number; posY?: number; width?: number } = {},
): void {
    if (doc.rootTextBlock) throw new Error('page already has root text')
    assertNoOpaqueRootText(doc)
    const text: Text = {
        kind: 'text',
        items: new CrdtSequence<string | number>([]),
        styles: new Map(),
        posX: opts.posX ?? -468,
        posY: opts.posY ?? 234,
        width: opts.width ?? 936,
    }
    const block: RootTextBlock = {
        type: 'rootText',
        // BlockVersion is {min,current}; a bare `1` serialized as {0,0} (via the
        // cast) and real xochitl rootText is {1,1} — a wrong version can make the
        // device drop web-created text.
        version: { min: 1, current: 1 },
        extraData: new Uint8Array(0),
        blockId: ZERO,
        text,
        textItems: [],
    } as unknown as RootTextBlock
    doc.blocks.push(block)
}

/** Expanded (per-char) ids in document order, tombstones included. */
function expandedIds(block: RootTextBlock): CrdtId[] {
    if (block.storedTextOrder) return block.textItems.flatMap(item => charsIn(item).map(c => c.itemId))
    return expandRootTextSequence(block.textItems, charsIn).orderedIds()
}

/**
 * Insert `text` after the visible character `afterId` (or at the very
 * start with afterId null). Returns the first new char's id — inserting a
 * '\n' makes that id the new paragraph's style anchor.
 */
export function insertText(
    doc: RmDocument,
    afterId: CrdtId | null,
    text: string,
    opts: { authorUuid: string },
): CrdtId {
    if (text.length === 0) throw new Error('empty insert')
    return insertTextItem(doc, afterId, text, opts.authorUuid)
}

/**
 * Insert an inline FORMAT CODE (1/2 bold on/off, 3/4 italic on/off) after
 * `afterId` (null = document start). Codes are single-value items in the
 * same character sequence — that is how xochitl stores span bold/italic
 * (the closing clock immediately follows its opening clock for the same
 * author). Returns the new item's id so callers can chain insertions.
 */
export function insertFormatCode(
    doc: RmDocument,
    afterId: CrdtId | null,
    code: number,
    opts: { authorUuid: string },
): CrdtId {
    return insertTextItem(doc, afterId, code, opts.authorUuid)
}

function insertTextItem(
    doc: RmDocument,
    afterId: CrdtId | null,
    value: string | number,
    authorUuid: string,
): CrdtId {
    const block = doc.rootTextBlock
    if (!block) throw new Error('no root text (createRootText first)')
    const author = doc.resolveAuthor(authorUuid)
    const itemId = crdtId(author, doc.maxClock(author) + 1)
    let leftId = ZERO
    let rightId = ZERO
    const ids = expandedIds(block)
    if (afterId) {
        const i = ids.findIndex((id) => crdtIdEquals(id, afterId))
        if (i < 0) throw new Error(`unknown afterId ${crdtIdKey(afterId)}`)
        leftId = ids[i]!
        rightId = i + 1 < ids.length ? ids[i + 1]! : ZERO
    } else {
        rightId = ids[0] ?? ZERO
    }
    const inserted = { itemId, leftId, rightId, deletedLength: 0, value }
    if (block.storedTextOrder) insertInStoredText(block.textItems, afterId, inserted)
    else block.textItems.push(inserted)
    reindex(block)
    return itemId
}

/** Insert at the same physical boundary the native snapshot reader will visit.
 * Keep unmodified rows intact, including their native value bytes. */
function insertInStoredText(items: TextItem[], after: CrdtId | null, inserted: TextItem): void {
    if (!after) {
        items.unshift(inserted)
        return
    }
    for (const [index, item] of items.entries()) {
        if (item.itemId.part1 !== after.part1) continue
        const offset = after.part2 - item.itemId.part2 + 1
        if (offset < 1) continue
        const chars = charsIn(item)
        if (offset > chars.length) continue
        if (offset === chars.length) {
            items.splice(index + 1, 0, inserted)
        } else {
            const first = sliceStoredText(item, chars, 0, offset)
            const last = sliceStoredText(item, chars, offset, chars.length)
            items.splice(index, 1, first, inserted, last)
        }
        return
    }
    throw new Error('Missing saved text insertion anchor')
}

/** Preserve an intact native payload and the signature of a split UTF-8 string. */
function sliceStoredText(item: TextItem, chars: TextCharacter[], lo: number, hi: number): TextItem {
    if (lo === 0 && hi === chars.length) return item
    const first = chars[lo]!
    const piece: TextItem = {
        itemId: first.itemId,
        leftId: first.leftId,
        rightId: hi === chars.length ? item.rightId : ZERO,
        deletedLength: item.deletedLength ? hi - lo : 0,
        value: item.deletedLength ? null : chars.slice(lo, hi).map(c => c.value).join(''),
    }
    if (lo === 0 && item.valueWire && typeof piece.value === 'string') {
        const payload = new TextEncoder().encode('\uFEFF' + piece.value)
        const wire = new DataStream()
        wire.writeVaruint(payload.length)
        wire.writeBool(true)
        wire.writeBytes(payload)
        piece.valueWire = { decoded: piece.value, bytes: wire.getBytes() }
    }
    return piece
}

/**
 * Tombstone the visible characters whose EXPANDED ids are in `ids`. Runs
 * are split so untouched characters keep their exact implicit ids; deleted
 * spans keep theirs too (deletedLength) — anchors may point at them.
 */
export function deleteText(doc: RmDocument, ids: CrdtId[]): void {
    const block = doc.rootTextBlock
    if (!block) throw new Error('no root text')
    deleteTextFromBlock(block, ids)
}

function deleteTextFromBlock(
    block: RootTextBlock, ids: CrdtId[], canRemoveProtected?: (item: TextItem) => boolean,
    expand = charsIn,
): void {
    if (ids.length === 0) return
    const kill = new Set(ids.map(crdtIdKey))
    const out: TextItem[] = []
    for (const item of block.textItems) {
        const chars = expand(item)
        const touched = chars.some((c) => kill.has(crdtIdKey(c.itemId)))
        if (!touched) {
            out.push(item)
            continue
        }
        if (item.valueWire && canRemoveProtected && !canRemoveProtected(item)) {
            throw new RootTextWireConflict('Merging this deletion would discard native value bytes')
        }
        // split the run into kept / tombstoned segments, preserving ids
        let seg: CrdtSequenceItem<string | number>[] = []
        let segDeleted: boolean | null = null
        const flush = () => {
            if (seg.length === 0) return
            const first = seg[0]!
            const last = seg[seg.length - 1]!
            const wasDeleted = (first.deletedLength ?? 0) > 0
            const nowDeleted = segDeleted === true || wasDeleted
            out.push({
                itemId: first.itemId,
                leftId: first.leftId,
                // xochitl's split convention (read from real device files):
                // pieces chain by LEFT refs only; the right stays open (0:0)
                // except the final piece, which keeps the run's original R.
                // Explicitly chained rights corrupt the device's splice when
                // it later re-splits one of the pieces.
                rightId: crdtIdEquals(last.rightId, item.rightId) ? item.rightId : ZERO,
                deletedLength: nowDeleted ? seg.length : 0,
                // xochitl writes NO value subblock for tombstones (null) —
                // an empty-string value is a different wire shape the device
                // mishandles when it later re-splits the run
                value: nowDeleted ? null : seg.map((c) => c.value as string).join(''),
            })
            seg = []
        }
        for (const c of chars) {
            const del = kill.has(crdtIdKey(c.itemId)) || (c.deletedLength ?? 0) > 0
            if (typeof c.value === 'number') {
                // format codes are single items; emit them verbatim so a
                // kept text segment never swallows a bold/italic toggle
                flush()
                segDeleted = null
                out.push({
                    itemId: c.itemId,
                    leftId: c.leftId,
                    rightId: c.rightId,
                    deletedLength: del ? 1 : 0,
                    value: del ? null : c.value,
                })
                continue
            }
            if (segDeleted === null) segDeleted = del
            if (del !== segDeleted) {
                flush()
                segDeleted = del
            }
            seg.push(c)
        }
        flush()
    }
    block.textItems = out
    reindex(block, expand)
}

export interface FormatPlan {
    /** live format-code item ids to tombstone (via deleteText). */
    deleteIds: CrdtId[]
    /** toggle codes to insert, chained after `afterId` (null = doc start).
     *  Codes at one boundary are ordered and must chain (each after the
     *  previous inserted code) — apply-ops does the chaining. */
    inserts: { afterId: CrdtId | null; codes: number[] }[]
}

/**
 * Plan the format-code edits that make the live text's bold/italic match
 * `target` (one entry per VISIBLE live char, in linearized order, '\n'
 * excluded). Returns null when target length doesn't match the live char
 * count (caller's text diff hasn't settled); an EMPTY plan when marks
 * already match (idempotence — no rewrite loops). On any mismatch the plan
 * rewrites: tombstone every live code, re-insert minimal toggles at state
 * boundaries. The linearizer's state machine renders either encoding
 * identically; rewriting keeps the code stream canonical.
 */
export function planFormatEdits(
    text: Text,
    target: { bold: boolean; italic: boolean }[],
): FormatPlan | null {
    const seq = expandRootTextSequence(text.items.allItems())
    const ordered = seq.orderedIds()

    // pass 1: does the current code stream already produce `target`?
    const format = rootTextFormatState(seq, ordered)
    let k = 0
    let mismatch = false
    const liveCodes: CrdtId[] = []
    for (const id of ordered) {
        const item = seq.getItem(id)!
        if ((item.deletedLength ?? 0) > 0) continue
        const v = item.value
        if (typeof v === 'number') {
            liveCodes.push(id)
            format.advance(item)
            continue
        }
        if (v === '\n') continue
        const want = target[k]
        if (!want) return null // more live chars than target
        if (format.bold !== want.bold || format.italic !== want.italic) mismatch = true
        k++
    }
    if (k !== target.length) return null
    if (!mismatch) return { deleteIds: [], inserts: [] }

    // Emit each complete range before allocating IDs for the next style.
    // Its endpoints must have consecutive clocks even when ranges cross.
    const inserts: FormatPlan['inserts'] = []
    for (const [style, startCode] of [['bold', 1], ['italic', 3]] as const) {
        let active = false
        let prevId: CrdtId | null = null
        let index = 0
        for (const id of ordered) {
            const item = seq.getItem(id)!
            if (item.deletedLength || typeof item.value === 'number') continue
            if (item.value !== '\n') {
                const wanted = target[index++]![style]
                if (wanted !== active) {
                    inserts.push({ afterId: prevId, codes: [wanted ? startCode : startCode + 1] })
                    active = wanted
                }
            }
            prevId = id
        }
        if (active) inserts.push({ afterId: prevId, codes: [startCode + 1] })
    }
    return { deleteIds: liveCodes, inserts }
}

/** Set a paragraph's style (LWW under our author's fresh timestamp). The
 *  anchor is the '\n' that opens the paragraph, or 0:0 for the first. */
export function setParagraphStyle(
    doc: RmDocument,
    anchorId: CrdtId,
    style: number,
    opts: { authorUuid: string; extra?: Uint8Array; indent?: number | null },
): void {
    const block = doc.rootTextBlock
    if (!block) throw new Error('no root text')
    const author = doc.resolveAuthor(opts.authorUuid)
    const ts = crdtId(author, doc.maxClock(author) + 1)
    const key = crdtIdKey(anchorId)
    const extra = paragraphStyleWriteExtra(block.text.styles.get(key)?.extra, opts.extra, opts.indent)
    block.text.styles.set(key, { ...lww(ts, style), ...(extra?.length && { extra }) })
}

/** Prefer the smaller wire UUID at equal clocks. An identical stamp takes the incoming value. */
function textRegisterWins(
    incoming: CrdtId,
    current: CrdtId,
    incomingAuthors: ReadonlyMap<number, string>,
    currentAuthors: ReadonlyMap<number, string>,
): boolean {
    if (incoming.part2 !== current.part2) return incoming.part2 > current.part2
    const incomingUuid = incoming.part1 === 0 ? SYSTEM_UUID : incomingAuthors.get(incoming.part1)
    const currentUuid = current.part1 === 0 ? SYSTEM_UUID : currentAuthors.get(current.part1)
    if (!incomingUuid) return !currentUuid && incoming.part1 > current.part1
    if (!currentUuid) return true
    const incomingWire = uuidToBytesLE(incomingUuid)
    const currentWire = uuidToBytesLE(currentUuid)
    for (let i = 0; i < incomingWire.length; i++) {
        if (incomingWire[i] !== currentWire[i]) return incomingWire[i]! < currentWire[i]!
    }
    return true
}

export class RootTextAuthorConflict extends Error {}

export class RootTextIdentityConflict extends RootTextAuthorConflict {}

export class RootTextWireConflict extends Error {}

/** Relay-only metadata, keyed by UUID (or an unresolved slot) and wire clock.
 *  It tracks only the IDs or origins that differ from their native projection. */
interface TextProjection {
    clock?: number
    left?: string
    right?: string
}

export type RootTextLineage = Readonly<Record<string, TextProjection>>

export interface RootTextMergeLineage {
    publisher?: RootTextLineage | undefined
    relay?: RootTextLineage | undefined
    result?: RootTextLineage | undefined
    /** The publisher's version, when its wire projection can be verified. */
    ancestor?: RmDocument
    /** The edited branch is merged into the already accepted native page. */
    ancestorIsIncoming?: true
}

function textAuthorSlots(block: RootTextBlock | null): Set<number> {
    const result = new Set<number>()
    if (!block) return result
    result.add(block.blockId.part1)
    for (const item of block.textItems) {
        result.add(item.itemId.part1)
        result.add(item.leftId.part1)
        result.add(item.rightId.part1)
    }
    for (const [key, style] of block.text.styles) {
        result.add(Number(key.split(':')[0]))
        result.add(style.timestamp.part1)
    }
    result.delete(0)
    return result
}

/** Refuse a merge that would give an unresolved ID a different author. */
export function rootTextUnresolvedMergeSlots(base: RmDocument, other: RmDocument): Set<number> {
    if (!other.rootTextBlock) return new Set()
    const baseAuthors = base.authorTable()
    const otherAuthors = other.authorTable()
    const baseSlots = [...textAuthorSlots(base.rootTextBlock)].filter(slot => !baseAuthors.has(slot))
    const otherSlots = [...textAuthorSlots(other.rootTextBlock)].filter(slot => !otherAuthors.has(slot))
    const baseExplicit = base.blocks.some(block => block.type === 'authorIds')
    const otherExplicit = other.blocks.some(block => block.type === 'authorIds')
    const conflict = (slots: number[], peerAuthors: ReadonlyMap<number, string>) =>
        slots.some(slot => baseExplicit !== otherExplicit || peerAuthors.has(slot))
    if (conflict(baseSlots, otherAuthors) || conflict(otherSlots, baseAuthors)) {
        throw new RootTextAuthorConflict('Root text refers to an unresolved author in a different author table')
    }
    return new Set([...baseSlots, ...otherSlots])
}

/**
 * CRDT-merge `other`'s root text INTO `base` (union per expanded char id,
 * DELETED WINS; styles LWW by timestamp). This is how concurrent tablet and
 * web typing reconcile instead of last-push-wins: both sides' characters
 * carry stable ids, so the union is exactly the merged document. `base`
 * keeps its own column position.
 */
export function mergeRootTextInto(base: RmDocument, other: RmDocument, lineage?: RootTextMergeLineage): void {
    const current = base.rootTextBlock
    if (!current?.storedTextOrder && !current?.textItems.some(item => item.valueWire) && !other.rootTextBlock?.textItems.some(item => item.valueWire)) {
        mergeRootText(base, other, lineage)
        return
    }
    // Keep the original document complete if a protected value prevents the
    // merge after author slots or native origins have already been mapped.
    const draft = base.forkForInkEdits()
    if (current) draft.blocks[base.blocks.indexOf(current)] = {
        ...current, textItems: [...current.textItems],
        text: { ...current.text, styles: new Map(current.text.styles) },
    }
    mergeRootText(draft, other, lineage)
    for (const [index, block] of draft.blocks.entries()) base.blocks[index] = block
}

/** Keep the unnegotiated relay on its original native text merge policy. */
export function mergeLegacyRootTextInto(base: RmDocument, other: RmDocument): void {
    mergeRootText(base, other, undefined, true)
}

export function verifyOpaqueRootText(base: RmDocument, other: RmDocument, exact = false): void {
    const baseRaw = base.blocks.filter(isOpaqueRootText)
    const otherRaw = other.blocks.filter(isOpaqueRootText)
    if (otherRaw.length || (baseRaw.length && (exact || other.rootTextBlock))) {
        if (baseRaw.length !== otherRaw.length || baseRaw.some((block, i) => {
            const peer = otherRaw[i]!
            return block.version.current !== peer.version.current || block.version.min !== peer.version.min
                || block.data.length !== peer.data.length || block.data.some((byte, j) => byte !== peer.data[j])
        })) throw new RootTextIdentityConflict('Cannot reconcile opaque root text')
        const authors = base.authorTable()
        const otherAuthors = other.authorTable()
        if (authors.size !== otherAuthors.size || [...authors].some(([slot, uuid]) => otherAuthors.get(slot) !== uuid)) {
            throw new RootTextIdentityConflict('Cannot match the author references in opaque root text')
        }
    }
}

function mergeRootText(base: RmDocument, other: RmDocument, lineage?: RootTextMergeLineage, legacy = false): void {
    if (!legacy) verifyOpaqueRootText(base, other)
    const ob = other.rootTextBlock
    if (!ob) {
        if (lineage) lineage.result = lineage.publisher
        return
    }
    // AUTHOR REMAP (E2): item ids are (authorIndex, clock) with FILE-LOCAL
    // indices. Copying another file's items verbatim hands xochitl ids whose
    // author index means a different (or no) author here — the device then
    // rejects the refs and APPENDS the text at the end (device-verified).
    const reserved = rootTextUnresolvedMergeSlots(base, other)
    const bb = base.rootTextBlock
    const currentWidth = bb?.widthData?.register
    const otherAuthors = other.authorTable()
    const baseAuthors = base.authorTable()
    const existingAuthors = new Map([...base.authorTable()].filter(([slot]) => slot !== 0)
        .reverse().map(([slot, uuid]) => [uuid.toLowerCase(), slot]))
    const indexMap = new Map<number, number>()
    const pendingAuthors = new Set<string>()
    let draft: RmDocument | undefined
    for (const slot of textAuthorSlots(ob)) {
        const uuid = otherAuthors.get(slot)
        if (!uuid) continue
        let mapped = existingAuthors.get(uuid.toLowerCase())
        if (mapped === undefined) {
            draft ??= base.forkForInkEdits()
            try {
                mapped = draft.resolveAuthor(uuid, reserved)
            } catch {
                throw new RootTextAuthorConflict('Root text needs a new author slot, but the page author table is full')
            }
            pendingAuthors.add(uuid)
        }
        indexMap.set(slot, mapped)
    }
    for (const uuid of pendingAuthors) base.resolveAuthor(uuid, reserved)
    const remap = (id: CrdtId): CrdtId => {
        const mapped = indexMap.get(id.part1) ?? id.part1
        return mapped === id.part1 ? id : crdtId(mapped, id.part2)
    }
    const remapItem = (c: TextItem): TextItem => ({
        ...c,
        itemId: remap(c.itemId),
        leftId: remap(c.leftId),
        rightId: remap(c.rightId),
    })
    const remapStyles = (styles: Map<string, LwwValue<number>>) =>
        new Map(
            [...styles.entries()].map(([key, sv]) => {
                const [p1, p2] = key.split(':').map(Number)
                return [
                    crdtIdKey(remap(crdtId(p1!, p2!))),
                    { ...sv, timestamp: remap(sv.timestamp) },
                ] as const
            }),
        )

    const sourceWidth = ob.widthData?.register
    let incomingWidth: typeof sourceWidth
    if (sourceWidth) {
        const stamp = sourceWidth.timestamp
        const destination = base.authorTable()
        const currentStamp = currentWidth?.timestamp ?? ZERO
        const comparable = currentStamp.part1 && !destination.has(currentStamp.part1)
            ? crdtId(0, currentStamp.part2)
            : currentStamp
        if (!bb || textRegisterWins(stamp, comparable, otherAuthors, destination)) {
            if (stamp.part1 === 0) incomingWidth = sourceWidth
            else {
                const uuid = otherAuthors.get(stamp.part1)
                // An optional width must not establish a registry for an implicit page.
                if (uuid && base.blocks.some(block => block.type === 'authorIds')) {
                    try {
                        incomingWidth = { ...sourceWidth, timestamp: crdtId(base.resolveAuthor(uuid, reserved), stamp.part2) }
                    } catch {
                        // Text registration takes priority when the table is full.
                    }
                }
            }
        }
    }

    if (!bb) {
        base.blocks.push({
            ...ob,
            blockId: remap(ob.blockId),
            textItems: ob.textItems.map(remapItem),
            text: { ...ob.text, styles: remapStyles(ob.text.styles) },
            ...(ob.widthData ? {
                widthData: {
                    ...ob.widthData,
                    ...(sourceWidth ? {
                        legacy: incomingWidth ? ob.widthData.legacy : ob.text.width,
                        register: incomingWidth ?? { timestamp: ZERO, value: 0, extraData: sourceWidth.extraData },
                    } : {}),
                },
            } : {}),
        } as RootTextBlock)
        reindex(base.rootTextBlock!, legacy ? legacyTextCharacters : charsIn)
        if (!legacy) mergeExistingTextAnchors(base, other, remap, reserved)
        if (lineage) lineage.result = lineage.relay
        return
    }

    if (incomingWidth) {
        const changed = (currentWidth?.value ?? 0) !== incomingWidth.value
        bb.widthData = {
            legacy: changed ? incomingWidth.value : (bb.widthData?.legacy ?? bb.text.width),
            register: { ...incomingWidth, extraData: currentWidth?.extraData ?? EMPTY },
            extraData: bb.widthData?.extraData ?? EMPTY,
        }
        if (changed) {
            bb.text.width = effectiveRootTextWidth(bb.widthData.legacy, incomingWidth.value)
            bb.text.posX = -incomingWidth.value / 2
            bb.text.posY = 234
        }
    }

    // The native editor integrates runs with references into implicit
    // character IDs. Keep contiguous spans and use the native split
    // convention for partially shared runs and deletions.
    const originalOrder = bb.storedTextOrder ? expandedIds(bb) : undefined
    const follow = legacy
        ? mergeLegacyTextRuns(base, bb, ob, remapItem, remap)
        : mergeTextRuns(base, bb, ob, baseAuthors, otherAuthors, remap, other.maxClock(), lineage)
    if (originalOrder) {
        placeMergedSnapshotItems(bb, originalOrder, expandedIds(ob).map(follow), base.authorTable())
    } else if (usesStoredTextOrder(bb.textItems, base.authorTable())) {
        // Re-clocked runs can arrive out of order. The tablet will read this
        // as a snapshot, so serialize its resolved character positions.
        saveTextInDisplayOrder(bb, expandedIds(bb))
        if (usesStoredTextOrder(bb.textItems, base.authorTable())) bb.storedTextOrder = true
    }
    if (!legacy) mergeExistingTextAnchors(base, other, follow, reserved)
    const mergedAuthors = base.authorTable()
    for (const [rawKey, style] of ob.text.styles) {
        const [kp1, kp2] = rawKey.split(':').map(Number)
        const key = crdtIdKey(follow(crdtId(kp1!, kp2!)))
        const current = bb.text.styles.get(key)
        if (!current || textRegisterWins(style.timestamp, current.timestamp, otherAuthors, mergedAuthors)) {
            bb.text.styles.set(key, { ...style, timestamp: remap(style.timestamp) })
        }
    }
    reindex(bb, legacy ? legacyTextCharacters : charsIn)
}

/** A receiver with a materialized list saves new characters at their merged
 * positions. Existing IDs, origins and complete value payloads stay intact. */
function placeMergedSnapshotItems(
    block: RootTextBlock, original: CrdtId[], incoming: CrdtId[], authors: Map<number, string>,
): void {
    const previous = new Set(original.map(crdtIdKey))
    if (incoming.every(id => previous.has(crdtIdKey(id)))) return
    const graph: CrdtSequenceItem<null>[] = []
    for (const sequence of [original, incoming]) {
        for (const [index, id] of sequence.entries()) {
            if (sequence === incoming && previous.has(crdtIdKey(id))) continue
            graph.push({
                itemId: id, leftId: sequence[index - 1] ?? ZERO, rightId: sequence[index + 1] ?? ZERO,
                value: null, deletedLength: 0,
            })
        }
    }
    const order = toposortItems(graph, (a, b) => {
        const left = textActor(a, authors)
        const right = textActor(b, authors)
        return left === right ? a.part2 < b.part2 : left < right
    })
    saveTextInDisplayOrder(block, order)
}

function saveTextInDisplayOrder(block: RootTextBlock, order: CrdtId[]): void {
    const ranks = new Map(order.map((id, i) => [crdtIdKey(id), i]))
    const ordered: { rank: number; item: TextItem }[] = []
    let last = -1
    for (const item of block.textItems) {
        const chars = charsIn(item)
        if (!chars.length) {
            ordered.push({ rank: last + 0.5, item })
            continue
        }
        for (let lo = 0; lo < chars.length;) {
            const rank = ranks.get(crdtIdKey(chars[lo]!.itemId))
            if (rank === undefined) throw new RootTextIdentityConflict('Cannot locate merged snapshot character')
            let hi = lo + 1
            while (hi < chars.length && ranks.get(crdtIdKey(chars[hi]!.itemId)) === rank + hi - lo) hi++
            ordered.push({ rank, item: sliceStoredText(item, chars, lo, hi) })
            last = rank + hi - lo - 1
            lo = hi
        }
    }
    block.textItems = ordered.sort((a, b) => a.rank - b.rank).map(entry => entry.item)
}

function legacyTextCharacters(item: TextItem): TextCharacter[] {
    return [...expandItem(item as TextCharacter)]
}

/** The original relay run union, retaining its wire ordering and retry behavior. */
function mergeLegacyTextRuns(
    base: RmDocument, destination: RootTextBlock, source: RootTextBlock,
    remapItem: (item: TextItem) => TextItem, remap: (id: CrdtId) => CrdtId,
): (id: CrdtId) => CrdtId {
    const baseState = new Map<string, boolean>()
    for (const item of destination.textItems) {
        for (const char of legacyTextCharacters(item)) {
            baseState.set(crdtIdKey(char.itemId), char.deletedLength > 0)
        }
    }
    let clockMax = base.maxClock()
    const clockMap = new Map<string, CrdtId>()
    const followClock = (id: CrdtId) => clockMap.get(crdtIdKey(id)) ?? id
    const shapeOf = (item: TextItem) =>
        `${item.itemId.part1}|${crdtIdKey(item.leftId)}|${crdtIdKey(item.rightId)}|${item.deletedLength}|${JSON.stringify(item.value ?? null)}`
    const existingShapes = new Set(destination.textItems.map(shapeOf))
    const toDelete: CrdtId[] = []
    for (const rawItem of source.textItems) {
        let item = remapItem(rawItem)
        item = { ...item, leftId: followClock(item.leftId), rightId: followClock(item.rightId) }
        const chars = legacyTextCharacters(item)
        if (chars.every(char => !baseState.has(crdtIdKey(char.itemId)))) {
            const shape = shapeOf(item)
            if (existingShapes.has(shape)) continue
            const span = item.deletedLength > 0 ? item.deletedLength
                : typeof item.value === 'string' ? Math.max(1, [...item.value].length) : 1
            if (item.itemId.part2 <= clockMax) {
                const fresh = crdtId(item.itemId.part1, clockMax + 1)
                for (let j = 0; j < span; j++) {
                    clockMap.set(crdtIdKey(crdtId(item.itemId.part1, item.itemId.part2 + j)), crdtId(fresh.part1, fresh.part2 + j))
                }
                item = { ...item, itemId: fresh }
            }
            clockMax = Math.max(clockMax, item.itemId.part2 + span - 1)
            destination.textItems.push(item)
            existingShapes.add(shape)
            continue
        }
        for (const char of chars) {
            const known = baseState.get(crdtIdKey(char.itemId))
            if (known === undefined) destination.textItems.push(char as TextItem)
            else if (char.deletedLength > 0 && !known) toDelete.push(char.itemId)
        }
    }
    if (toDelete.length) {
        reindex(destination, legacyTextCharacters)
        deleteTextFromBlock(destination, toDelete, undefined, legacyTextCharacters)
    }
    return id => followClock(remap(id))
}

/** Existing scene groups can update their attachment in either replica.
 *  Resolve the anchor through the text projection before copying its LWW
 *  record. Scene topology is handled separately by the scene merge. */
function mergeExistingTextAnchors(
    base: RmDocument,
    other: RmDocument,
    followText: (id: CrdtId) => CrdtId,
    reserved: ReadonlySet<number>,
): void {
    const sourceAuthors = other.authorTable()
    const peers = new Map(other.blocks.flatMap(block =>
        block.type === 'treeNode' && block.anchorId ? [[textWireKey(block.nodeId, sourceAuthors), block] as const] : [],
    ))
    if (!peers.size) return
    const ownAuthors = base.authorTable()
    const register = <T>(
        current: LwwValue<T> | null,
        candidate: LwwValue<T> | null,
        project: (value: T) => T,
        equal: (a: T, b: T) => boolean,
    ): LwwValue<T> | null => {
        if (!candidate || (current && !textRegisterWins(candidate.timestamp, current.timestamp, sourceAuthors, ownAuthors))) {
            return current
        }
        const value = project(candidate.value)
        const stamp = candidate.timestamp
        if (current && textWireKey(stamp, sourceAuthors) === textWireKey(current.timestamp, ownAuthors)) {
            if (!equal(value, current.value)) {
                throw new RootTextIdentityConflict('Two text anchors use the same register stamp for different attachments')
            }
            return current
        }
        if (stamp.part1 === 0) return { ...candidate, value }
        const uuid = sourceAuthors.get(stamp.part1)
        if (!uuid) throw new RootTextAuthorConflict('An incoming text anchor refers to an unresolved author')
        try {
            const slot = base.resolveAuthor(uuid, reserved)
            return { ...candidate, timestamp: crdtId(slot, stamp.part2), value }
        } catch {
            throw new RootTextAuthorConflict('The page author table is full when merging a text anchor')
        }
    }
    for (const [index, block] of base.blocks.entries()) {
        if (block.type !== 'treeNode') continue
        const peer = peers.get(textWireKey(block.nodeId, ownAuthors))
        if (!peer) continue
        const copy = (value: number) => value
        base.blocks[index] = {
            ...block,
            anchorId: register(block.anchorId, peer.anchorId, followText, crdtIdEquals),
            anchorType: register(block.anchorType, peer.anchorType, copy, Object.is),
            anchorThreshold: register(block.anchorThreshold, peer.anchorThreshold, copy, Object.is),
            anchorOriginX: register(block.anchorOriginX, peer.anchorOriginX, copy, Object.is),
        }
    }
}

type TextCharacter = CrdtSequenceItem<string | number>

function textActor(id: CrdtId, authors: ReadonlyMap<number, string>): string {
    if (id.part1 === 0) return SYSTEM_UUID
    return authors.get(id.part1)?.toLowerCase() ?? `slot-${id.part1}`
}

function textWireKey(id: CrdtId, authors: ReadonlyMap<number, string>): string {
    return `${textActor(id, authors)}:${id.part2}`
}

function textIdentity(id: CrdtId, authors: ReadonlyMap<number, string>, lineage?: RootTextLineage): string {
    const clock = lineage?.[textWireKey(id, authors)]?.clock ?? id.part2
    return `${textActor(id, authors)}:${clock}`
}

/** Carry previously established aliases through an authoritative native save.
 * A wire ID alone cannot distinguish a retained character from a clone. */
export function retainedRootTextLineage(before: RmDocument, after: RmDocument, lineage?: RootTextLineage): RootTextLineage | undefined {
    if (!lineage) return
    const left = before.rootTextBlock, right = after.rootTextBlock
    if (!left || !right || [before, after].some(doc =>
        doc.blocks.filter(block => block.type === 'rootText' || isOpaqueRootText(block)).length !== 1)) return
    const authors = before.authorTable(), nextAuthors = after.authorTable()
    if (textWireKey(left.blockId, authors) !== textWireKey(right.blockId, nextAuthors)) return
    if (sameWireText(left, right, authors, nextAuthors)) return lineage

    // Only inspect IDs named in the old projection (plus neighbors that can
    // prove a run split). Native deletion ranges can cover millions of clocks.
    const wanted = new Map<string, Set<number>>()
    const want = (wire: string) => {
        const [actor, raw] = wire.split(':')
        const clock = Number(raw)
        let clocks = wanted.get(actor!)
        if (!clocks) wanted.set(actor!, clocks = new Set())
        clocks.add(clock)
    }
    for (const [key, entry] of Object.entries(lineage)) {
        want(key)
        const [actor, clock] = key.split(':')
        want(`${actor}:${Number(clock) + 1}`)
        if (entry.clock !== undefined) want(`${actor}:${entry.clock}`)
        if (entry.left) want(entry.left)
        if (entry.right) want(entry.right)
    }
    const ordered = new Map([...wanted].map(([actor, clocks]) => [actor, [...clocks].sort((a, b) => a - b)]))
    type Witness = { char: TextCharacter; run: TextItem; left: string; right: string }
    const index = (block: RootTextBlock, table: ReadonlyMap<number, string>) => {
        const known = new Map<string, Witness | null>()
        for (const run of block.textItems) {
            const actor = textActor(run.itemId, table)
            const clocks = ordered.get(actor)
            if (!clocks || emptyTextItem(run)) continue
            const remember = (char: TextCharacter) => {
                const key = textWireKey(char.itemId, table)
                known.set(key, known.has(key) ? null : {
                    char, run, left: textWireKey(char.leftId, table), right: textWireKey(char.rightId, table),
                })
            }
            if (!run.deletedLength) {
                for (const char of expandItem(run as TextCharacter)) {
                    if (wanted.get(actor)!.has(char.itemId.part2)) remember(char)
                }
                continue
            }
            const { part1, part2 } = run.itemId
            const end = part2 + run.deletedLength
            let lo = 0, hi = clocks.length
            while (lo < hi) {
                const mid = Math.floor((lo + hi) / 2)
                if (clocks[mid]! < part2) lo = mid + 1
                else hi = mid
            }
            for (let i = lo; i < clocks.length && clocks[i]! < end; i++) {
                const clock = clocks[i]!
                remember({ itemId: crdtId(part1, clock), value: '', deletedLength: 1,
                    leftId: clock === part2 ? run.leftId : crdtId(part1, clock - 1),
                    rightId: clock + 1 === end ? run.rightId : crdtId(part1, clock + 1) })
            }
        }
        return known
    }
    const old = index(left, authors), current = index(right, nextAuthors)
    const stillPresent = new Set<string>()
    const retained: Record<string, TextProjection> = {}
    const zero = textWireKey(ZERO, authors)
    let previousRun: TextItem | undefined, nextRun: TextItem | undefined, sameWire = false
    for (const [key, witness] of old) {
        const peer = current.get(key)
        if (!witness || !peer || witness.char.value !== peer.char.value || witness.char.deletedLength !== peer.char.deletedLength
            || witness.left !== peer.left) continue
        if (previousRun !== witness.run || nextRun !== peer.run) {
            previousRun = witness.run
            nextRun = peer.run
            sameWire = sameValueWire(previousRun, nextRun)
        }
        if (!sameWire) continue
        if (witness.right !== peer.right) {
            // A native run split may open an otherwise redundant forward edge.
            const next = textWireKey(crdtId(peer.char.itemId.part1, peer.char.itemId.part2 + 1), nextAuthors)
            if (!((witness.right === zero && peer.right === next) || (witness.right === next && peer.right === zero))
                || old.get(next)?.left !== key || current.get(next)?.left !== key) continue
        }
        stillPresent.add(key)
        if (lineage[key]) retained[key] = { ...lineage[key] }
    }

    // A new physical character may now occupy an old logical clock. Removing
    // its competing alias can in turn expose a physical ID claimed by another.
    const claimants = new Map<string, string>()
    for (const [key, entry] of Object.entries(retained)) {
        if (entry.clock !== undefined) claimants.set(textIdentity(current.get(key)!.char.itemId, nextAuthors, retained), key)
    }
    const occupied = [...current.keys()].filter(key => retained[key]?.clock === undefined)
    for (const key of occupied) {
        const collision = claimants.get(key)
        if (collision && retained[collision]?.clock !== undefined) {
            delete retained[collision]
            occupied.push(collision)
        }
    }
    const survivingOrigins = new Set([zero])
    for (const key of stillPresent) {
        const id = current.get(key)!.char.itemId
        if (textIdentity(id, nextAuthors, lineage) === textIdentity(id, nextAuthors, retained)) {
            survivingOrigins.add(textIdentity(id, nextAuthors, retained))
        }
    }
    for (const [key, entry] of Object.entries(retained)) {
        if (entry.left && !survivingOrigins.has(entry.left)) delete entry.left
        if (entry.right && !survivingOrigins.has(entry.right)) delete entry.right
        if (!Object.keys(entry).length) delete retained[key]
    }
    return Object.keys(retained).length ? retained : undefined
}

/** Compare a projection by the identities, origins and registers a later
 *  edit will see. Native author slots and replacement clocks are incidental. */
export function rootTextStateKey(doc: RmDocument, lineage?: RootTextLineage): string {
    const block = doc.rootTextBlock
    if (!block) return ''
    const authors = doc.authorTable()
    const identify = (id: CrdtId) => textIdentity(id, authors, lineage)
    const sequence = new CrdtSequence(block.textItems.flatMap(charsIn))
    const origins = new Map(sequence.allItems().map(c => [identify(c.itemId), {
        left: lineage?.[textWireKey(c.itemId, authors)]?.left ?? identify(c.leftId),
        right: lineage?.[textWireKey(c.itemId, authors)]?.right ?? identify(c.rightId),
    }]))
    const items = sequence.orderedIds().map(id => {
        const key = identify(id)
        const c = sequence.getItem(id)!
        const { left, right } = origins.get(key)!
        // A native run split can drop a redundant consecutive right edge.
        const [actor, clock] = key.split(':')
        const next = `${actor}:${Number(clock) + 1}`
        const redundantRight = origins.get(next)?.left === key && (right === next || right === identify(ZERO))
        return [key, left, redundantRight ? next : right, c.deletedLength, c.value]
    })
    const styles = [...block.text.styles].map(([key, style]) => {
        const [slot, clock] = key.split(':').map(Number)
        return [identify(crdtId(slot!, clock!)), textWireKey(style.timestamp, authors), style.value, style.extra]
    }).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    const register = block.widthData?.register
    const width = register && { ...register, timestamp: textWireKey(register.timestamp, authors) }
    const emptyItems = block.textItems.filter(emptyTextItem).map(item => [
        textWireKey(item.itemId, authors), identify(item.leftId), identify(item.rightId), item.value,
    ])
    const protectedValues = block.textItems.flatMap(item =>
        item.valueWire ? [[identify(item.itemId), item.valueWire.bytes]] : [],
    ).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    return JSON.stringify([
        textWireKey(block.blockId, authors), block.version, block.extraData, items, styles, emptyItems, protectedValues,
        block.text.posX, block.text.posY, block.text.width,
        block.widthData?.legacy, block.widthData?.extraData, width,
        doc.anchoredGroups().map(group => identify(group.anchorId)),
    ])
}

function charsIn(item: TextItem): TextCharacter[] {
    return item.deletedLength === 0 && item.value === null ? [] : [...expandItem(item as TextCharacter)]
}

function sameWireText(
    base: RootTextBlock, other: RootTextBlock, baseAuthors: ReadonlyMap<number, string>, otherAuthors: ReadonlyMap<number, string>,
): boolean {
    const sameId = (a: CrdtId, b: CrdtId) => textWireKey(a, baseAuthors) === textWireKey(b, otherAuthors)
    return base.textItems.length === other.textItems.length && base.textItems.every((item, i) => {
        const peer = other.textItems[i]!
        return item.value === peer.value && item.deletedLength === peer.deletedLength && sameId(item.itemId, peer.itemId)
            && sameId(item.leftId, peer.leftId) && sameId(item.rightId, peer.rightId) && sameValueWire(item, peer)
    })
}

function sameValueWire(a: TextItem | undefined, b: TextItem): boolean {
    const left = a?.valueWire?.bytes
    const right = b.valueWire?.bytes
    if (!left || !right) return left === right
    return left.length === right.length && left.every((byte, i) => byte === right[i])
}

function emptyTextItem(item: TextItem): boolean {
    return item.deletedLength === 0 && (item.value === null || item.value === '')
}

function mergeTextRuns(
    doc: RmDocument,
    base: RootTextBlock,
    incoming: RootTextBlock,
    baseAuthors: ReadonlyMap<number, string>,
    incomingAuthors: ReadonlyMap<number, string>,
    remap: (id: CrdtId) => CrdtId,
    incomingClock: number,
    lineage?: RootTextMergeLineage,
): (id: CrdtId) => CrdtId {
    const sameText = sameWireText(base, incoming, baseAuthors, incomingAuthors)
    if (sameText && (!lineage?.ancestor || lineage.publisher === lineage.relay)) {
        if (lineage) lineage.result = lineage.relay
        return remap
    }
    const inertBase = new Map(base.textItems.filter(emptyTextItem).map(item => [textWireKey(item.itemId, baseAuthors), item]))
    for (const item of incoming.textItems.filter(emptyTextItem)) {
        const peer = inertBase.get(textWireKey(item.itemId, incomingAuthors))
        if (!peer || peer.value !== item.value || !sameValueWire(peer, item)
            || textWireKey(peer.leftId, baseAuthors) !== textWireKey(item.leftId, incomingAuthors)
            || textWireKey(peer.rightId, baseAuthors) !== textWireKey(item.rightId, incomingAuthors)) {
            throw new RootTextIdentityConflict('Cannot merge an unrecognized empty root text item')
        }
    }
    const baseCharacters = base.textItems.flatMap(charsIn)
    const incomingCharacters = incoming.textItems.flatMap(charsIn)
    const publisher = lineage?.publisher
    if (!lineage?.ancestor && lineage?.relay
        && baseCharacters.some(c => lineage.relay?.[textWireKey(c.itemId, baseAuthors)])) {
        throw new RootTextIdentityConflict('The publisher revision is needed to identify previously relocated text')
    }
    const baseIdentity = (id: CrdtId) => textIdentity(id, baseAuthors, publisher)
    const incomingIdentity = (id: CrdtId) => textIdentity(id, incomingAuthors, lineage?.relay)
    const origins = (c: TextCharacter, authors: ReadonlyMap<number, string>, projection?: RootTextLineage) => {
        const saved = projection?.[textWireKey(c.itemId, authors)]
        return {
            left: saved?.left ?? textIdentity(c.leftId, authors, projection),
            right: saved?.right ?? textIdentity(c.rightId, authors, projection),
        }
    }
    const logical = new Map<string, TextCharacter>()
    const identities = new Map<string, string>()
    const logicalOrigins = new Map<string, { left: string; right: string }>()
    const incomingByIdentity = new Map(incomingCharacters.map(c => [incomingIdentity(c.itemId), c]))
    const end = textIdentity(ZERO, baseAuthors)
    const openSplit = (key: string, left: string, right: string, nextLeft: (id: string) => string | undefined) => {
        const [actor, clock] = key.split(':')
        return left === end && right === `${actor}:${Number(clock) + 1}` && nextLeft(right) === key
    }
    const toDelete: CrdtId[] = []
    for (const c of baseCharacters) {
        const key = baseIdentity(c.itemId)
        logical.set(key, c)
        identities.set(crdtIdKey(c.itemId), key)
        logicalOrigins.set(key, origins(c, baseAuthors, publisher))
    }

    // Older checkpoints did not record relocated IDs. An explicit deletion of
    // a character present in the claimed ancestor must still resolve in the
    // relay projection. Keep both snapshots recoverable if the identity was lost.
    const ancestorDoc = lineage?.ancestor
    const ancestor = new Map<string, TextCharacter>()
    const ancestorRuns = new Map<string, TextItem>()
    if (ancestorDoc?.rootTextBlock) {
        const authors = ancestorDoc.authorTable()
        const incomingEdit = lineage?.ancestorIsIncoming === true
        const ancestorProjection = incomingEdit ? lineage?.relay : publisher
        for (const item of ancestorDoc.rootTextBlock.textItems) {
            if (item.valueWire) ancestorRuns.set(textIdentity(item.itemId, authors, ancestorProjection), item)
        }
        for (const c of ancestorDoc.rootTextBlock.textItems.flatMap(charsIn)) {
            ancestor.set(textIdentity(c.itemId, authors, ancestorProjection), c)
        }
        const edited = incomingEdit ? incomingCharacters : baseCharacters
        const editedIdentity = incomingEdit ? incomingIdentity : baseIdentity
        const accepted = incomingEdit ? baseCharacters.map(c => baseIdentity(c.itemId))
            : incomingCharacters.map(c => incomingIdentity(c.itemId))
        const checkpoint = new Set(accepted)
        if (edited.some(c => c.deletedLength > 0 && ancestor.has(editedIdentity(c.itemId))
            && !checkpoint.has(editedIdentity(c.itemId)))) {
            throw new RootTextIdentityConflict('A root text deletion refers to an identity missing from the checkpoint')
        }
    }

    const destination = new Map<string, CrdtId>()
    const additions: { chars: TextCharacter[]; first: CrdtId; item: TextItem }[] = []
    const baseClock = doc.maxClock()
    let clockMax = Math.max(baseClock, incomingClock)
    const sourceRuns = [...incoming.textItems].sort((a, b) => a.itemId.part2 - b.itemId.part2)
    const originalRuns = new Map(base.textItems.map(item => [baseIdentity(item.itemId), item]))
    for (const item of sourceRuns) {
        const chars = charsIn(item)
        if (item.valueWire && chars.length) {
            const shared = chars.filter(c => logical.has(incomingIdentity(c.itemId))).length
            const key = incomingIdentity(item.itemId)
            if (shared && (shared !== chars.length || !sameValueWire(originalRuns.get(key), item))) {
                // A deliberately deleted character may already have split this
                // value on the publisher. Its verified ancestor must contain the
                // same wire body before the relay accepts that loss of bytes.
                const explicitDelete = shared === chars.length && sameValueWire(ancestorRuns.get(key), item)
                    && chars.some(c => (logical.get(incomingIdentity(c.itemId))?.deletedLength ?? 0) > 0)
                if (!explicitDelete) throw new RootTextWireConflict('Merging this text would discard native value bytes')
            }
        }
        for (let at = 0; at < chars.length;) {
            const c = chars[at]!
            const key = incomingIdentity(c.itemId)
            const known = logical.get(key)
            if (known) {
                const original = ancestor.get(key)
                if (c.deletedLength === 0 && known.deletedLength === 0) {
                    const a = logicalOrigins.get(key)!
                    const b = origins(c, incomingAuthors, lineage?.relay)
                    const sameRight = a.right === b.right
                        || openSplit(key, a.right, b.right, id => logicalOrigins.get(id)?.left)
                        || openSplit(key, b.right, a.right, id => {
                            const next = incomingByIdentity.get(id)
                            return next && origins(next, incomingAuthors, lineage?.relay).left
                        })
                    if (c.value !== known.value || (!original && (a.left !== b.left || !sameRight))) {
                        throw new RootTextIdentityConflict('Two root text edits use the same author and clock for different characters')
                    }
                }
                if ((ancestorDoc || lineage?.relay) && (c.deletedLength > 0) !== (known.deletedLength > 0)) {
                    const live = c.deletedLength === 0 ? c : known
                    if (!original || original.deletedLength > 0 || original.value !== live.value) {
                        throw new RootTextIdentityConflict('A root text tombstone cannot be matched to its original character')
                    }
                }
                destination.set(crdtIdKey(c.itemId), known.itemId)
                if (c.deletedLength > 0 && known.deletedLength === 0) toDelete.push(known.itemId)
                at++
                continue
            }
            const start = at++
            while (at < chars.length && !logical.has(incomingIdentity(chars[at]!.itemId))) at++
            const run = chars.slice(start, at)
            // Reuse a native span only when its clock is new to this file
            // and remains newer than its *projected* left origin. A source
            // origin may just have been moved above this span. Allocate in
            // source-clock order so the parent's projection is known here.
            const mapped = remap(c.itemId)
            const leftClock = destination.get(crdtIdKey(c.leftId))?.part2 ?? c.leftId.part2
            const fresh = mapped.part2 > baseClock && mapped.part2 > leftClock
                ? mapped : crdtId(mapped.part1, clockMax + 1)
            if (fresh.part2 + run.length > RESERVED_CLOCK_FLOOR) {
                throw new RootTextIdentityConflict('No usable root text clocks remain')
            }
            clockMax = Math.max(clockMax, fresh.part2 + run.length - 1)
            for (let i = 0; i < run.length; i++) {
                const raw = run[i]!
                const id = crdtId(fresh.part1, fresh.part2 + i)
                const identity = incomingIdentity(raw.itemId)
                destination.set(crdtIdKey(raw.itemId), id)
                identities.set(crdtIdKey(id), identity)
                logical.set(identity, { ...raw, itemId: id })
                logicalOrigins.set(identity, origins(raw, incomingAuthors, lineage?.relay))
            }
            additions.push({ chars: run, first: fresh, item })
        }
    }
    const follow = (id: CrdtId): CrdtId => {
        const known = destination.get(crdtIdKey(id))
        if (known) return known
        const candidate = remap(id)
        const occupied = identities.get(crdtIdKey(candidate))
        if (occupied && occupied !== incomingIdentity(id)) {
            throw new RootTextIdentityConflict('A root text origin or paragraph style refers to an ambiguous character')
        }
        return candidate
    }
    for (const { chars, first, item } of additions) {
        const last = chars[chars.length - 1]!
        base.textItems.push({
            ...item,
            itemId: first,
            leftId: follow(chars[0]!.leftId),
            rightId: crdtIdEquals(last.rightId, item.rightId) ? follow(item.rightId) : ZERO,
            deletedLength: item.deletedLength > 0 ? chars.length : 0,
            value: item.deletedLength > 0 ? null : typeof item.value === 'string'
                ? chars.map(c => c.value).join('') : item.value,
        })
    }

    const authors = doc.authorTable()
    const currentIdentity = (id: CrdtId) => identities.get(crdtIdKey(id)) ?? textIdentity(id, authors)
    const merged = base.textItems.flatMap(charsIn)
    if (additions.length > 0) {
        const logicalGraph = merged.map(c => {
            const original = logicalOrigins.get(currentIdentity(c.itemId))!
            return {
                ...c,
                leftId: logical.get(original.left)?.itemId ?? ZERO,
                rightId: logical.get(original.right)?.itemId ?? ZERO,
            }
        })
        const precedes = (a: CrdtId, b: CrdtId) => {
            const left = textActor(a, authors)
            const right = textActor(b, authors)
            return left !== right ? left < right
                : Number(currentIdentity(a).split(':')[1]) < Number(currentIdentity(b).split(':')[1])
        }
        const order = toposortItems(logicalGraph, precedes)
        const nativeOrder = toposortItems(merged)
        const alreadyProjected = [publisher, lineage?.relay].some(current =>
            current && Object.values(current).some(entry => entry.left !== undefined || entry.right !== undefined),
        )
        if (alreadyProjected || order.some((id, i) => !crdtIdEquals(id, nativeOrder[i]!))) {
            const rank = new Map(order.map((id, i) => [crdtIdKey(id), i]))
            for (const c of logicalGraph) {
                const left = rank.get(crdtIdKey(c.leftId))
                const right = rank.get(crdtIdKey(c.rightId))
                const self = rank.get(crdtIdKey(c.itemId))!
                if ((left !== undefined && left >= self) || (right !== undefined && right <= self)) {
                    throw new RootTextIdentityConflict('Cannot preserve the logical root text ordering constraints')
                }
            }
            projectTextOrder(base, order)
        }
    }
    if (toDelete.length) {
        deleteTextFromBlock(base, toDelete, item => sameValueWire(ancestorRuns.get(currentIdentity(item.itemId)), item))
    }
    if (lineage) {
        const result: Record<string, TextProjection> = {}
        for (const c of base.textItems.flatMap(charsIn)) {
            const identity = currentIdentity(c.itemId)
            const clock = Number(identity.split(':')[1])
            const original = logicalOrigins.get(identity)!
            const saved: TextProjection = {}
            if (clock !== c.itemId.part2) saved.clock = clock
            if (original.left !== currentIdentity(c.leftId)) saved.left = original.left
            if (original.right !== currentIdentity(c.rightId)) saved.right = original.right
            if (Object.keys(saved).length) result[textWireKey(c.itemId, authors)] = saved
        }
        lineage.result = Object.keys(result).length ? result : undefined
    }
    return follow
}

/** Express stable sibling order as native origins, leaving spans intact
 *  wherever their characters remain contiguous. */
function projectTextOrder(block: RootTextBlock, order: CrdtId[]): void {
    const rank = new Map(order.map((id, i) => [crdtIdKey(id), i]))
    const at = (id: CrdtId) => rank.get(crdtIdKey(id))
    const starts = new Map<number, { item: TextItem; last: CrdtId; end: number }>()
    block.textItems = block.textItems.flatMap(item => {
        const chars = charsIn(item)
        if (chars.length === 0) return [item]
        const right = at(item.rightId)
        if (right !== undefined && right <= at(chars[chars.length - 1]!.itemId)!) {
            throw new RootTextIdentityConflict('Cannot preserve the native root text ordering constraints')
        }
        const runs: TextItem[] = []
        for (let lo = 0; lo < chars.length;) {
            const start = at(chars[lo]!.itemId)!
            let hi = lo + 1
            while (hi < chars.length && at(chars[hi]!.itemId) === start + hi - lo) hi++
            const first = chars[lo]!
            if (item.valueWire && hi - lo !== chars.length) {
                throw new RootTextWireConflict('Reordering this text would split native value bytes')
            }
            const segment = {
                ...item,
                itemId: first.itemId,
                leftId: first.leftId,
                rightId: hi === chars.length ? item.rightId : ZERO,
                deletedLength: item.deletedLength > 0 ? hi - lo : 0,
                value: typeof item.value === 'string' ? chars.slice(lo, hi).map(c => c.value).join('') : item.value,
            }
            runs.push(segment)
            starts.set(start, { item: segment, last: chars[hi - 1]!.itemId, end: start + hi - lo })
            lo = hi
        }
        return runs
    })
    for (const left of starts.values()) {
        const right = starts.get(left.end)?.item
        if (!right || crdtIdEquals(right.leftId, left.last) || crdtIdEquals(left.item.rightId, right.itemId)) continue
        // A native insert refers back to an already allocated clock. When a
        // newer run must precede an older run, use its right origin so the
        // older run never acquires an impossible left clock.
        if (right.itemId.part2 > left.last.part2) right.leftId = left.last
        else left.item.rightId = right.itemId
    }
}

/** A minimal, multi-region text diff for turning an old string into a new one
 *  as CRDT edits. `deletes` are code-point indices INTO `a` to tombstone;
 *  each insert places `text` immediately after code-point index `after` of `a`
 *  (`after === -1` = at the very start). Regions are separated by surviving
 *  (unchanged) code points, so every `after` refers to a code point that is NOT
 *  in `deletes` — a stable anchor. */
export interface CodePointDiff {
    deletes: number[]
    inserts: { after: number; text: string }[]
}

/**
 * Diff two code-point arrays (astral-safe: pass `[...str]`, not the raw string)
 * into the minimal set of delete/insert regions via Myers' O(ND) algorithm —
 * cost scales with the number of DIFFERENCES, not the text length, so a typo
 * fix on a long paragraph is cheap. Unchanged characters (including '\n'
 * separators that anchor paragraph styles and handwriting) stay matched and
 * untouched, so editing two non-adjacent lines doesn't tombstone the
 * untouched line's '\n'. If the edit distance exceeds `maxD`, falls back to
 * a single replace-the-changed-span region: always correct, just not minimal.
 */
export function diffCodePoints(a: string[], b: string[], maxD = 3000): CodePointDiff {
    // Trim the common prefix/suffix first: those code points stay matched, and
    // it shrinks the Myers problem to just the changed span in the common case.
    let start = 0
    while (start < a.length && start < b.length && a[start] === b[start]) start++
    let ea = a.length
    let eb = b.length
    while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) {
        ea--
        eb--
    }
    const am = a.slice(start, ea)
    const bm = b.slice(start, eb)

    const script = myersScript(am, bm, maxD)
    const deletes: number[] = []
    const inserts: { after: number; text: string }[] = []
    if (!script) {
        // Fallback: replace the whole changed span as one region. `start - 1` is
        // the last matched prefix code point (a stable survivor), or -1.
        for (let i = start; i < ea; i++) deletes.push(i)
        if (bm.length) inserts.push({ after: start - 1, text: bm.join('') })
        return { deletes, inserts }
    }

    let lastKept = start - 1 // survivor to the left; -1 => insert at the start
    let curIns: { after: number; text: string } | null = null
    let ai = 0
    let bi = 0
    for (const op of script) {
        if (op === 0) {
            // keep: this code point survives and anchors any following insert
            lastKept = start + ai
            ai++
            bi++
            curIns = null
        } else if (op === -1) {
            // delete a[start+ai]; deletes never split an insert run (the
            // inserted run is contiguous in `b` between two kept code points)
            deletes.push(start + ai)
            ai++
        } else {
            // insert b[start+bi], grouped into one region per gap
            if (!curIns) {
                curIns = { after: lastKept, text: '' }
                inserts.push(curIns)
            }
            curIns.text += bm[bi]!
            bi++
        }
    }
    return { deletes, inserts }
}

/** Myers shortest-edit-script: returns ops in order (0 = keep, -1 = delete from
 *  `a`, 1 = insert from `b`), or null if the edit distance exceeds `maxD`. */
function myersScript(a: string[], b: string[], maxD: number): number[] | null {
    const n = a.length
    const m = b.length
    if (n === 0 && m === 0) return []
    const maxSteps = Math.min(maxD, n + m)
    const offset = maxSteps + 1
    const v = new Int32Array(2 * offset + 1)
    const trace: Int32Array[] = []
    let foundD = -1
    for (let d = 0; d <= maxSteps; d++) {
        trace.push(v.slice())
        for (let k = -d; k <= d; k += 2) {
            let x: number
            if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
                x = v[offset + k + 1]! // down = insert b
            } else {
                x = v[offset + k - 1]! + 1 // right = delete a
            }
            let y = x - k
            while (x < n && y < m && a[x] === b[y]) {
                x++
                y++
            }
            v[offset + k] = x
            if (x >= n && y >= m) {
                foundD = d
                break
            }
        }
        if (foundD >= 0) break
    }
    if (foundD < 0) return null

    // Backtrack from (n,m) to (0,0), emitting ops; reverse at the end.
    const ops: number[] = []
    let x = n
    let y = m
    for (let d = foundD; d > 0; d--) {
        const vPrev = trace[d]!
        const k = x - y
        let prevK: number
        if (k === -d || (k !== d && vPrev[offset + k - 1]! < vPrev[offset + k + 1]!)) {
            prevK = k + 1 // came from a down move (insert)
        } else {
            prevK = k - 1 // came from a right move (delete)
        }
        const prevX = vPrev[offset + prevK]!
        const prevY = prevX - prevK
        while (x > prevX && y > prevY) {
            ops.push(0) // diagonal snake = keep
            x--
            y--
        }
        if (x === prevX) {
            ops.push(1) // insert
            y--
        } else {
            ops.push(-1) // delete
            x--
        }
    }
    while (x > 0 && y > 0) {
        ops.push(0)
        x--
        y--
    }
    ops.reverse()
    return ops
}
