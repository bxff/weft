/**
 * Root-text MUTATION: mint typed-text edits under our author identity, the
 * same CRDT discipline the ink uses (E2). Items are runs with implicit
 * per-char ids; deletions TOMBSTONE (deletedLength, ids preserved — anchors
 * and ordering depend on them); styles are per-paragraph LWW. The device
 * merges these like any other author's edits.
 */

import { type CrdtId, type LwwValue, RESERVED_CLOCK_FLOOR, crdtId, crdtIdEquals, crdtIdKey, lww } from './crdt-id'
import { CrdtSequence, toposortItems, type CrdtSequenceItem } from './crdt-sequence'
import type { Text } from './scene-items'
import { compactTextRuns, expandItem, expandRootTextItems, isTextSnapshot, pairedFormatRanges, paragraphStyleWriteExtra, textItemClockSpan } from './text-doc'
import type { RmDocument } from './document'
import { BlockType, compareWireUuids, effectiveRootTextWidth, type RawBlock, type RootTextBlock, type TextItem } from './blocks'

const ZERO = crdtId(0, 0)
const EMPTY = new Uint8Array(0)
const SYSTEM_UUID = '00000000-0000-0000-0000-000000000000'

/** Leave implicit UTF-16 clocks in the original runs. The scalar readers
 * expand the whole collection so they can resolve native and compact IDs. */
function reindex(block: RootTextBlock): void {
    block.text.items = new CrdtSequence(block.textItems.map(item => ({ ...item, value: item.value ?? '' })))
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
 * (read from real device files; the linearizer runs them as a state
 * machine). Returns the new item's id so callers can chain insertions.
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
    const { tails, leads, nativeIds: ids } = expandRootTextItems(block.textItems, block.text.authors)
    if (afterId) {
        const leading = leads.get(crdtIdKey(afterId)) ?? afterId
        const i = ids.findIndex((id) => crdtIdEquals(id, leading))
        if (i < 0) throw new Error(`unknown afterId ${crdtIdKey(afterId)}`)
        leftId = tails.get(crdtIdKey(ids[i]!)) ?? ids[i]!
        rightId = i + 1 < ids.length ? ids[i + 1]! : ZERO
    } else {
        rightId = ids[0] ?? ZERO
    }
    const inserted = { itemId, leftId, rightId, deletedLength: 0, value }
    if (!isTextSnapshot(block.textItems, block.text.authors) || crdtIdEquals(rightId, ZERO)) {
        block.textItems.push(inserted)
    } else {
        insertIntoSnapshot(block.textItems, inserted)
    }
    reindex(block)
    return itemId
}

/** A packed snapshot is already in display order. Split only the run
 * containing the insertion point, preserving the original implicit IDs. */
function insertIntoSnapshot(items: TextItem[], inserted: TextItem): void {
    const compact = compactTextRuns(items)
    for (const [index, item] of items.entries()) {
        if (item.itemId.part1 !== inserted.rightId.part1) continue
        const offset = inserted.rightId.part2 - item.itemId.part2
        if (offset === 0) {
            items.splice(index, 0, inserted)
            return
        }
        if (offset < 0 || offset >= textItemClockSpan(item)) continue
        const legacy = compact.has(item)
        if (legacy && typeof item.value === 'string' && offset >= [...item.value].length) continue
        if (item.valueWire) throw new RootTextWireConflict('Inserting here would split an opaque native text value')
        const value = item.value
        if (typeof value === 'number') break
        const split = legacy && value ? [...value].slice(0, offset).join('').length : offset
        const left = { ...item, rightId: ZERO, value: value?.slice(0, split) ?? null,
            deletedLength: item.deletedLength ? offset : 0 }
        const right = { ...item, itemId: inserted.rightId, leftId: crdtId(item.itemId.part1, inserted.rightId.part2 - 1),
            value: value?.slice(split) ?? null, deletedLength: item.deletedLength ? item.deletedLength - offset : 0 }
        items.splice(index, 1, left, inserted, right)
        return
    }
    throw new RootTextWireConflict('The insertion point is missing from the native text snapshot')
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
): void {
    if (ids.length === 0) return
    const kill = new Set(ids.map(crdtIdKey))
    const out: TextItem[] = []
    const compact = compactTextRuns(block.textItems)
    for (const item of block.textItems) {
        const legacy = compact.has(item)
        const chars = [...expandItem(item as CrdtSequenceItem<string | number>, legacy)]
        const shouldDelete = (char: CrdtSequenceItem<string | number>) =>
            kill.has(crdtIdKey(char.itemId)) ||
            (!legacy && typeof char.value === 'string' && char.value.length === 2 &&
                kill.has(crdtIdKey(crdtId(char.itemId.part1, char.itemId.part2 + 1))))
        const touched = chars.some(shouldDelete)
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
                deletedLength: nowDeleted
                    ? seg.reduce((n, c) => n + (legacy ? 1 : textItemClockSpan(c)), 0)
                    : 0,
                // xochitl writes NO value subblock for tombstones (null) —
                // an empty-string value is a different wire shape the device
                // mishandles when it later re-splits the run
                value: nowDeleted ? null : seg.map((c) => c.value as string).join(''),
            })
            seg = []
        }
        for (const c of chars) {
            const del = shouldDelete(c) || c.deletedLength > 0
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
    reindex(block)
}

export interface FormatPlan {
    /** live format-code item ids to tombstone (via deleteText). */
    deleteIds: CrdtId[]
    /** toggle codes to insert, chained after `afterId` (null = doc start).
     *  Codes at one boundary are ordered and must chain (each after the
     *  previous inserted code) — apply-ops does the chaining. */
    inserts: { afterId: CrdtId | null; codes: number[] }[]
}

/** Reconcile independent native selections. Each opening/closing pair is
 * inserted consecutively so it receives adjacent clocks from one author.
 * Keep ranges which still apply, including overlapping ranges, and leave
 * unrelated native items and character anchors in place. */
export function planFormatEdits(
    text: Text,
    target: { bold: boolean; italic: boolean }[],
    options?: { stockPaint?: boolean },
): FormatPlan | null {
    const { sequence, nativeIds: ordered } = expandRootTextItems(text.items.allItems(), text.authors)
    const chars: { id: CrdtId; before: CrdtId | null; startsParagraph: boolean }[] = []
    const boundary = new Uint32Array(ordered.length + 1)
    let startsParagraph = true
    let previous: CrdtId | null = null
    let bold = false
    let italic = false
    let rawMatches = true
    let exclusiveMatches = true
    for (const [i, id] of ordered.entries()) {
        boundary[i] = chars.length
        const item = sequence.getItem(id)!
        if (item.deletedLength > 0) continue
        const v = item.value
        if (typeof v === 'number') {
            if (v === 1 || v === 2) bold = v === 1
            if (v === 3 || v === 4) italic = v === 3
            continue
        }
        if (v !== '\n') {
            const want = target[chars.length]
            if (!want) return null
            if (want.bold !== bold || want.italic !== italic) rawMatches = false
            if (want.bold !== (bold && !italic) || want.italic !== italic) exclusiveMatches = false
            chars.push({ id, before: previous, startsParagraph })
        }
        startsParagraph = v === '\n'
        previous = id
    }
    boundary[ordered.length] = chars.length
    if (chars.length !== target.length) return null
    const plan: FormatPlan = { deleteIds: [], inserts: [] }
    // Older callers expose raw toggles, sometimes with mutually exclusive
    // marks. Preserve their existing byte-level no-op behavior on import.
    if (!options?.stockPaint && (rawMatches || exclusiveMatches)) return plan

    const ranges = pairedFormatRanges(sequence, ordered, text.styles)
    for (const [mark, code] of [['bold', 1], ['italic', 3]] as const) {
        const off = new Uint32Array(chars.length + 1)
        const coverage = new Int32Array(chars.length + 1)
        for (let j = 0; j < chars.length; j++) off[j + 1] = off[j]! + (target[j]![mark] ? 0 : 1)
        for (const range of ranges) {
            if (range.code !== code) continue
            const from = boundary[range.start]!
            const to = boundary[range.paintEnd]!
            if (off[from] !== off[to]) {
                plan.deleteIds.push(ordered[range.start]!, ordered[range.end]!)
            } else {
                coverage[from] = coverage[from]! + 1
                coverage[to] = coverage[to]! - 1
            }
        }
        let depth = 0
        let start: number | undefined
        for (let j = 0; j <= chars.length; j++) {
            depth += coverage[j]!
            const needsMark = j < chars.length && target[j]![mark] && depth === 0
            // Encode each new selection within one paragraph. Stock handles
            // an implicit block following an empty paragraph differently for
            // selections carried into it from an earlier block.
            if (start !== undefined && (!needsMark || chars[j]?.startsParagraph)) {
                plan.inserts.push({ afterId: chars[start]!.before, codes: [code] })
                plan.inserts.push({ afterId: chars[j - 1]!.id, codes: [code + 1] })
                start = undefined
            }
            if (needsMark) start ??= j
        }
    }
    return plan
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
    return compareWireUuids(incomingUuid, currentUuid) <= 0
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

/** Order a peer's runs by origin dependencies before assigning new
 * clocks. Serialized item order can group authors rather than origins. */
function runsWithOriginsFirst(items: readonly TextItem[], compact: ReadonlySet<TextItem>): TextItem[] {
    const owner = new Map<string, TextItem>()
    for (const item of items) {
        const span = compact.has(item) && typeof item.value === 'string'
            ? [...item.value].length : textItemClockSpan(item)
        for (let offset = 0; offset < span; offset++) {
            const id = crdtId(item.itemId.part1, item.itemId.part2 + offset)
            owner.set(crdtIdKey(id), item)
        }
    }

    const visited = new Set<TextItem>()
    const ordered: TextItem[] = []
    const stack: { item: TextItem; originsVisited: boolean }[] = []
    for (const start of items) {
        stack.push({ item: start, originsVisited: false })
        while (stack.length) {
            const { item, originsVisited } = stack.pop()!
            if (originsVisited) {
                ordered.push(item)
                continue
            }
            if (visited.has(item)) continue
            visited.add(item)
            stack.push({ item, originsVisited: true })
            for (const origin of [item.rightId, item.leftId]) {
                const dependency = owner.get(crdtIdKey(origin))
                if (dependency && !visited.has(dependency)) {
                    stack.push({ item: dependency, originsVisited: false })
                }
            }
        }
    }
    return ordered
}

/**
 * CRDT-merge `other`'s root text INTO `base` (union per expanded char id,
 * DELETED WINS; styles LWW by timestamp). This is how concurrent tablet and
 * web typing reconcile instead of last-push-wins: both sides' characters
 * carry stable ids, so the union is exactly the merged document. `base`
 * keeps its own column position.
 */
export function mergeRootTextInto(base: RmDocument, other: RmDocument, lineage?: RootTextMergeLineage): void {
    mergeCheckedRootText(base, other, lineage)
}

function mergeCheckedRootText(base: RmDocument, other: RmDocument, lineage?: RootTextMergeLineage, legacy = false): void {
    const current = base.rootTextBlock
    const needsDraft = (block: RootTextBlock | null) => block &&
        (block.textItems.some(item => item.valueWire) || compactTextRuns(block.textItems).size > 0)
    if (!(current && isTextSnapshot(current.textItems, current.text.authors)) &&
        (legacy || (!needsDraft(current) && !needsDraft(other.rootTextBlock)))) {
        mergeRootText(base, other, lineage, legacy)
        return
    }
    // Keep the original complete if a protected value or a compact run
    // prevents a verified native projection after authors have been mapped.
    const draft = base.forkForInkEdits()
    if (current) draft.blocks[base.blocks.indexOf(current)] = {
        ...current, textItems: [...current.textItems],
        text: { ...current.text, styles: new Map(current.text.styles) },
    }
    mergeRootText(draft, other, lineage, legacy)
    for (const [index, block] of draft.blocks.entries()) base.blocks[index] = block
}

/** Keep the unnegotiated relay on its original native text merge policy. */
export function mergeLegacyRootTextInto(base: RmDocument, other: RmDocument): void {
    mergeCheckedRootText(base, other, undefined, true)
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
        reindex(base.rootTextBlock!)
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
    const packedBase = isTextSnapshot(bb.textItems, baseAuthors)
        ? nativeWireOrder(bb.textItems, baseAuthors) : undefined
    const follow = legacy
        ? mergeLegacyTextRuns(base, bb, ob, remapItem, remap)
        : mergeTextRuns(base, bb, ob, baseAuthors, otherAuthors, remap, other.maxClock(), lineage)
    if (!legacy) mergeExistingTextAnchors(base, other, follow, reserved)
    if (packedBase) {
        mergeSnapshotOrder(bb, packedBase, nativeWireOrder(ob.textItems, otherAuthors).map(follow), base.authorTable())
    }
    const mergedAuthors = base.authorTable()
    for (const [rawKey, style] of ob.text.styles) {
        const [kp1, kp2] = rawKey.split(':').map(Number)
        const key = crdtIdKey(follow(crdtId(kp1!, kp2!)))
        const current = bb.text.styles.get(key)
        if (!current || textRegisterWins(style.timestamp, current.timestamp, otherAuthors, mergedAuthors)) {
            bb.text.styles.set(key, { ...style, timestamp: remap(style.timestamp) })
        }
    }
    reindex(bb)
}

/** Preserve the unnegotiated relay's content-based retry behavior while
 * remapping native and older compact wire clocks onto complete scalars. */
function mergeLegacyTextRuns(
    base: RmDocument, destination: RootTextBlock, source: RootTextBlock,
    remapItem: (item: TextItem) => TextItem, remap: (id: CrdtId) => CrdtId,
): (id: CrdtId) => CrdtId {
    // RUN-PRESERVING union (device-verified requirement): xochitl integrates
    // run items with refs into other runs' implicit ids, but a fully
    // per-char item soup makes every character a competing sibling and the
    // device dumps late inserts at the END. So: keep base's runs untouched,
    // append `other`'s runs whose chars base has never seen, split down to
    // chars only for partially-known runs, and route deletions through
    // deleteText (which splits runs the same way the device does).
    const baseState = new Map<string, { id: CrdtId; deleted: boolean }>()
    const baseCompact = compactTextRuns(destination.textItems)
    const otherCompact = compactTextRuns(source.textItems)
    for (const item of destination.textItems) {
        const compact = baseCompact.has(item)
        for (const c of expandItem(item as CrdtSequenceItem<string | number>, compact)) {
            const state = { id: c.itemId, deleted: c.deletedLength > 0 }
            const span = compact ? 1 : textItemClockSpan(c)
            for (let offset = 0; offset < span; offset++) {
                baseState.set(crdtIdKey(crdtId(c.itemId.part1, c.itemId.part2 + offset)), state)
            }
        }
    }
    // RE-CLOCK (device-verified): xochitl integrates an item at its refs
    // only when its clock dominates the file's global max — concurrent
    // forks mint overlapping clocks, and the loser's text lands appended at
    // the END of the page. New items whose clock is not past the merged
    // max are re-minted at fresh clocks; every intra-batch reference and
    // style key follows through clockMap. Content-dedup keeps a
    // republished identical edit from duplicating despite fresh ids.
    let clockMax = base.maxClock()
    const clockMap = new Map<string, CrdtId>()
    const leftClockMap = new Map<string, CrdtId>()
    const followClock = (id: CrdtId): CrdtId => clockMap.get(crdtIdKey(id)) ?? id
    type Origins = Pick<TextItem, 'leftId' | 'rightId'>
    const followOrigins = (origins: Origins): Origins => ({
        leftId: leftClockMap.get(crdtIdKey(origins.leftId)) ?? followClock(origins.leftId),
        rightId: followClock(origins.rightId),
    })
    const shapeOf = (item: TextItem): string =>
        `${item.itemId.part1}|${crdtIdKey(item.leftId)}|${crdtIdKey(item.rightId)}|${item.deletedLength}|${JSON.stringify(item.value ?? null)}`
    const existingShapes = new Map(destination.textItems.map(item => [shapeOf(item), item]))
    const mapClocks = (
        chars: CrdtSequenceItem<string | number>[],
        fresh: CrdtId,
        compactSource: boolean,
        compactTarget: boolean,
    ) => {
        let clock = fresh.part2
        for (const char of chars) {
            const span = textItemClockSpan(char)
            const lead = crdtId(fresh.part1, clock)
            clock += compactTarget ? 1 : span
            const key = crdtIdKey(char.itemId)
            clockMap.set(key, lead)
            if (span === 2) {
                const tail = crdtId(fresh.part1, clock - 1)
                if (compactSource) leftClockMap.set(key, tail)
                else clockMap.set(crdtIdKey(crdtId(char.itemId.part1, char.itemId.part2 + 1)), tail)
            }
        }
    }
    const toDelete = new Map<string, CrdtId>()
    const staged: { item: TextItem; origins: Origins }[] = []
    for (const rawItem of runsWithOriginsFirst(source.textItems, otherCompact)) {
        const original = remapItem(rawItem)
        let item = { ...original, ...followOrigins(original) }
        const legacy = otherCompact.has(rawItem)
        const chars = [...expandItem(item as CrdtSequenceItem<string | number>, legacy)]
        const unseen = chars.filter((c) => !baseState.has(crdtIdKey(c.itemId)))
        if (unseen.length === chars.length) {
            const shape = shapeOf(item)
            const existing = existingShapes.get(shape)
            if (existing) {
                // Descendant edits still refer to the source clocks even
                // when the same run has already been published.
                mapClocks(chars, existing.itemId, legacy, baseCompact.has(existing))
                continue
            }
            const span = textItemClockSpan(item)
            if (legacy || item.itemId.part2 <= clockMax) {
                const fresh = crdtId(item.itemId.part1, Math.max(item.itemId.part2, clockMax + 1))
                mapClocks(chars, fresh, legacy, false)
                item = { ...item, itemId: fresh }
            }
            clockMax = Math.max(clockMax, item.itemId.part2 + span - 1)
            destination.textItems.push(item)
            staged.push({ item, origins: original })
            existingShapes.set(shape, item)
            continue
        }
        for (const c of chars) {
            const key = crdtIdKey(c.itemId)
            const known = baseState.get(key)
            if (known === undefined) {
                destination.textItems.push(c as TextItem) // rare: partially-known run
            } else if (c.deletedLength > 0 && !known.deleted) {
                // Both units of a native astral tombstone delete the same
                // visible scalar. Keep that single edit through run splitting.
                toDelete.set(crdtIdKey(known.id), known.id)
            }
        }
    }
    // Two sibling runs can name one another as origins. Resolve the new
    // copies again once every destination clock is assigned.
    for (const { item, origins } of staged) Object.assign(item, followOrigins(origins))
    if (toDelete.size > 0) {
        deleteTextFromBlock(destination, [...toDelete.values()])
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

/** Compare a projection by the identities, origins and registers a later
 *  edit will see. Native author slots and replacement clocks are incidental. */
export function rootTextStateKey(doc: RmDocument, lineage?: RootTextLineage): string {
    const block = doc.rootTextBlock
    if (!block) return ''
    const authors = doc.authorTable()
    const identify = (id: CrdtId) => textIdentity(id, authors, lineage)
    const sequence = new CrdtSequence(wireTextCharacters(block.textItems))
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
        nativeWireOrder(block.textItems, authors).map(identify),
        block.text.posX, block.text.posY, block.text.width,
        block.widthData?.legacy, block.widthData?.extraData, width,
        doc.anchoredGroups().map(group => identify(group.anchorId)),
    ])
}

/** Merge compares native wire slots. Keep surrogate halves internal to
 * that comparison: reader/edit operations still work on whole scalars. */
function charsIn(item: TextItem, compact = false): TextCharacter[] {
    if (compact || item.deletedLength > 0 || typeof item.value !== 'string') {
        return [...expandItem(item as TextCharacter, compact)]
    }
    const chars: TextCharacter[] = []
    let leftId = item.leftId
    for (let offset = 0; offset < item.value.length; offset++) {
        const itemId = crdtId(item.itemId.part1, item.itemId.part2 + offset)
        const rightId = offset + 1 === item.value.length ? item.rightId : crdtId(itemId.part1, itemId.part2 + 1)
        chars.push({ itemId, leftId, rightId, deletedLength: 0, value: item.value[offset]! })
        leftId = itemId
    }
    return chars
}

function wireTextCharacters(items: readonly TextItem[], compact = compactTextRuns(items)): TextCharacter[] {
    return items.flatMap(item => charsIn(item, compact.has(item)))
}

function textRunValue(chars: readonly TextCharacter[]): string {
    const value = chars.map(c => c.value).join('')
    if (/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(value)) {
        throw new RootTextIdentityConflict('Cannot split a native Unicode scalar across text runs')
    }
    return value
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
    const baseCompact = compactTextRuns(base.textItems)
    const incomingCompact = compactTextRuns(incoming.textItems)
    const baseCharacters = wireTextCharacters(base.textItems, baseCompact)
    const incomingCharacters = wireTextCharacters(incoming.textItems, incomingCompact)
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
        for (const item of ancestorDoc.rootTextBlock.textItems) {
            if (item.valueWire) ancestorRuns.set(textIdentity(item.itemId, authors, publisher), item)
        }
        for (const c of wireTextCharacters(ancestorDoc.rootTextBlock.textItems)) {
            ancestor.set(textIdentity(c.itemId, authors, publisher), c)
        }
        const relay = new Set(incomingCharacters.map(c => incomingIdentity(c.itemId)))
        if (baseCharacters.some(c => c.deletedLength > 0 && ancestor.has(baseIdentity(c.itemId))
            && !relay.has(baseIdentity(c.itemId)))) {
            throw new RootTextIdentityConflict('A root text deletion refers to an identity missing from the checkpoint')
        }
    }

    const packed = isTextSnapshot(base.textItems, baseAuthors)
    const destination = new Map<string, CrdtId>()
    const additions: { chars: TextCharacter[]; first: CrdtId; item: TextItem }[] = []
    const baseClock = doc.maxClock()
    let clockMax = Math.max(baseClock, incomingClock)
    const sourceRuns = [...incoming.textItems].sort((a, b) => a.itemId.part2 - b.itemId.part2)
    const originalRuns = new Map(base.textItems.map(item => [baseIdentity(item.itemId), item]))
    for (const item of sourceRuns) {
        const chars = charsIn(item, incomingCompact.has(item))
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
                ? textRunValue(chars) : item.value,
        })
    }

    const authors = doc.authorTable()
    const currentIdentity = (id: CrdtId) => identities.get(crdtIdKey(id)) ?? textIdentity(id, authors)
    const merged = wireTextCharacters(base.textItems)
    const checkCompactProjection = (characters: TextCharacter[]) => {
        if ((baseCompact.size || incomingCompact.size) &&
            (characters.length !== logical.size || characters.some(c => !logicalOrigins.has(currentIdentity(c.itemId))))) {
            throw new RootTextIdentityConflict('Cannot preserve the wire identities of a compact Unicode text run')
        }
    }
    checkCompactProjection(merged)
    if (additions.length > 0 && !packed) {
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
            if (baseCompact.size || incomingCompact.size) checkCompactProjection(wireTextCharacters(base.textItems))
        }
    }
    if (toDelete.length) {
        deleteTextFromBlock(base, toDelete, item => sameValueWire(ancestorRuns.get(currentIdentity(item.itemId)), item))
    }
    if (lineage) {
        const result: Record<string, TextProjection> = {}
        for (const c of wireTextCharacters(base.textItems)) {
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

/** Merge uses individual native clock units, including an astral tail. */
function nativeWireOrder(items: TextItem[], authors: ReadonlyMap<number, string>): CrdtId[] {
    const { nativeIds, tails } = expandRootTextItems(items, authors)
    return nativeIds.flatMap(id => {
        const tail = tails.get(crdtIdKey(id))
        return tail ? [id, tail] : [id]
    })
}

/** Keep both snapshots' established order. Each resident successor has
 * a left edge, each incoming predecessor a right edge. Concurrent additions
 * in the same gap use stable author identities. */
function mergeSnapshotOrder(
    block: RootTextBlock, resident: CrdtId[], incoming: CrdtId[], authors: ReadonlyMap<number, string>,
): void {
    const graph = new Map(resident.map((id, i) => [crdtIdKey(id), {
        itemId: id, leftId: resident[i - 1] ?? ZERO, rightId: ZERO, deletedLength: 0, value: '',
    }]))
    if (incoming.every(id => graph.has(crdtIdKey(id)))) return
    for (const [i, id] of incoming.entries()) {
        const key = crdtIdKey(id)
        const item = graph.get(key) ?? { itemId: id, leftId: ZERO, rightId: ZERO, deletedLength: 0, value: '' }
        item.rightId = incoming[i + 1] ?? ZERO
        graph.set(key, item)
    }
    const order = toposortItems([...graph.values()], (a, b) => {
        const first = textActor(a, authors)
        const second = textActor(b, authors)
        return first === second ? a.part2 < b.part2 : first < second
    })
    const rank = new Map(order.map((id, i) => [crdtIdKey(id), i]))
    const preserves = (ids: CrdtId[]) => ids.every((id, i) =>
        i === 0 || rank.get(crdtIdKey(ids[i - 1]!))! < rank.get(crdtIdKey(id))!,
    )
    if (!preserves(resident) || !preserves(incoming)) {
        throw new RootTextIdentityConflict('The native snapshots disagree on the order of shared text')
    }
    projectTextOrder(block, order, true)
}

/** Express stable sibling order as native origins, leaving spans intact
 *  wherever their characters remain contiguous. */
function projectTextOrder(block: RootTextBlock, order: CrdtId[], packed = false): void {
    const rank = new Map(order.map((id, i) => [crdtIdKey(id), i]))
    const at = (id: CrdtId) => rank.get(crdtIdKey(id))
    const starts = new Map<number, { item: TextItem; last: CrdtId; end: number }>()
    const compact = compactTextRuns(block.textItems)
    block.textItems = block.textItems.flatMap(item => {
        const chars = charsIn(item, compact.has(item))
        if (chars.length === 0) return [item]
        const right = at(item.rightId)
        if (!packed && right !== undefined && right <= at(chars[chars.length - 1]!.itemId)!) {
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
                value: typeof item.value === 'string' ? textRunValue(chars.slice(lo, hi)) : item.value,
            }
            runs.push(segment)
            starts.set(start, { item: segment, last: chars[hi - 1]!.itemId, end: start + hi - lo })
            lo = hi
        }
        return runs
    })
    if (packed) {
        // Empty opaque items carry no character IDs. Keep their array slots.
        const sorted = [...starts].sort(([a], [b]) => a - b).map(([, entry]) => entry.item)
        let next = 0
        block.textItems = block.textItems.map(item => emptyTextItem(item) ? item : sorted[next++]!)
        return
    }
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
    const offset = n + m
    const v = new Int32Array(2 * (n + m) + 1)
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
