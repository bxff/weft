/** Edit one native text column. The Rust revision engine reconciles separate pages. */
import { type CrdtId, crdtId, crdtIdEquals, crdtIdKey, isEndMarker, lww } from './crdt-id.js'
import { transfer } from './codec.js'
import { CrdtSequence, type CrdtSequenceItem, runLength } from './crdt-sequence.js'
import type { Text } from './scene-items.js'
import { expandItem, expandRootTextSequence, isSurrogateTail, paragraphStyleWriteExtra, rootTextFormatState, rootTextView } from './text-doc.js'
import { checkTextBoundary, checkTextPiece, RootTextIdentityConflict, RootTextWireConflict, sliceStoredText } from './root-text.js'
import type { RmDocument } from './document.js'
import { BlockType, chronologicalTextRow, storedTextSequence, textActors, usesStoredTextOrder, type RawBlock, type RootTextBlock, type TextItem } from './blocks.js'

export { RootTextAuthorConflict, RootTextIdentityConflict, RootTextWireConflict } from './root-text.js'

/** The surviving IDs or their visible formatting would change after reopening. */
export class RootTextOrderConflict extends RootTextIdentityConflict {}

const ZERO = crdtId(0, 0)

/** Rebuild the parsed-view sequence from the raw items after a mutation.
 *  EXPANDED to per-char items: run-level integration cannot place an item
 *  whose left id points INSIDE another run (mid-run inserts, the normal
 *  case) — the linearizer expands for the same reason. */
function reindex(block: RootTextBlock, authors = block.text.items.authors): void {
    block.text.items = block.storedTextOrder
        ? storedTextSequence(block.textItems, authors)
        : expandRootTextSequence(block.textItems, replayChars, authors)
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
    doc.assertWritable()
    if (doc.rootTextBlock) throw new Error('page already has root text')
    assertNoOpaqueRootText(doc)
    const text: Text = {
        kind: 'text',
        items: new CrdtSequence<string | number>([], doc.authorTable()),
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

/** Reading and ink-only changes preserve the physical root records. After
 * a successful edit save one native column in place of the first record,
 * keeping other blocks (including interleaved ink) in their original order. */
function saveColumn(doc: RmDocument, column: RootTextBlock): void {
    const blocks = doc.blocks
    const first = blocks.findIndex(block => block.type === 'rootText')
    if (first < 0 || blocks[first] === column) return
    if (blocks.findIndex((block, i) => i > first && block.type === 'rootText') >= 0) {
        doc.reserveThrough(doc.maxClock())
        let next = first + 1
        for (let i = next; i < blocks.length; i++) {
            const block = blocks[i]!
            if (block.type !== 'rootText') blocks[next++] = block
        }
        blocks.length = next
    }
    blocks[first] = column
}

/** Expanded (per-char) ids in document order, tombstones included. */
function expandedIds(block: RootTextBlock, authors = block.text.items.authors): CrdtId[] {
    if (block.storedTextOrder) return block.textItems.flatMap(item => charsIn(item).map(c => c.itemId))
    return expandRootTextSequence(block.textItems, replayChars, authors).orderedIds()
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
    if (/[\ud800-\udfff]/u.test(text)) throw new RootTextWireConflict('Invalid Unicode in text insertion')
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

function checkTextIds(block: RootTextBlock, authors: ReadonlyMap<number, string>): void {
    if (!block.textItems.length) return
    const { table, actor } = textActors(authors, block.textItems.length * 3)
    const rows = new Float64Array(block.textItems.length * 7)
    let at = 0, splits = false
    for (const row of block.textItems) {
        for (const { part1, part2 } of [row.itemId, row.leftId, row.rightId]) {
            const author = actor(part1)
            if (author === undefined) throw new RootTextIdentityConflict('Missing native text author')
            rows[at++] = author
            rows[at++] = part2
        }
        rows[at++] = runLength(row, 1)
        splits ||= !block.storedTextOrder && typeof row.value === 'string' && /[\uFEFF\u{10000}-\u{10ffff}]/u.test(row.value)
    }
    let cuts
    try {
        cuts = transfer(table, rows, api => api.check_text_ids(splits)).numbers
    } catch (error) {
        throw new RootTextIdentityConflict((error as Error).message)
    }
    for (let i = 0; i < cuts.length; i += 2) {
        const { value } = block.textItems[cuts[i]!]!
        const offset = cuts[i + 1]!
        if (typeof value !== 'string') continue
        if (isSurrogateTail(value.charAt(offset))) throw new RootTextIdentityConflict('A native insertion splits a surrogate pair')
        checkTextBoundary(value, offset)
    }
}

/** The public position is the first clock of a scalar. Insert after its
 * last clock, so a pair can never be cut in half by an editor command. */
function insertionAnchor(block: RootTextBlock, after: CrdtId): CrdtId {
    for (const item of block.textItems) {
        if (item.itemId.part1 !== after.part1 || typeof item.value !== 'string') continue
        const offset = after.part2 - item.itemId.part2
        const point = item.value.codePointAt(offset)
        if (point === undefined) continue
        // Inserting between two characters makes the native saver split
        // this run, even when our local representation is still compact.
        const width = point > 0xffff ? 2 : 1
        // A second leading marker survives the first decode. Preflight
        // both pieces before allocating this edit's author.
        const cut = offset + width
        if (cut < item.value.length) {
            checkTextPiece(item.value.slice(0, cut), item.valueWire?.decoded === item.value)
            checkTextPiece(item.value.slice(cut))
        }
        return width === 2 ? crdtId(after.part1, after.part2 + 1) : after
    }
    return after
}

// The insertion position bounds the preceding run even if another tab
// reserved our provisional clocks. Replay must skip the same number of IDs.
function insertSpans(value: string | number, at: number): number[] {
    if (typeof value === 'number') return [0, 1]
    try {
        return Array.from(transfer(new TextEncoder().encode(value), [], api => api.text_spans(at)).numbers)
    } catch (error) {
        throw new RootTextWireConflict((error as Error).message)
    }
}

function insertTextItem(
    doc: RmDocument,
    afterId: CrdtId | null,
    value: string | number,
    authorUuid: string,
): CrdtId {
    const original = doc.rootTextBlock
    if (!original) throw new Error('no root text (createRootText first)')
    doc.assertWritable()
    const before = doc.authorTable()
    checkTextIds(original, before)
    // A snapshot would reveal rows the chronological reader ignores.
    // Stage the author and draft on these pages until the order is safe.
    const stage = !original.storedTextOrder && original.textItems.some(row => !chronologicalTextRow(row))
    const draft = stage ? doc.forkForInkEdits() : doc
    const block = stage ? { ...original, text: { ...original.text }, textItems: [...original.textItems] } : original
    if (afterId) afterId = insertionAnchor(block, afterId)
    const ids = expandedIds(block, before)
    const at = afterId ? ids.findIndex(id => crdtIdEquals(id, afterId)) + 1 : 0
    if (afterId && !at) throw new Error(`unknown afterId ${crdtIdKey(afterId)}`)
    const [gap, ...spans] = insertSpans(value, at)
    // Reserve every clock before creating any rows. Leave a spare clock
    // between pieces so a subsequent native save cannot join them again.
    const count = typeof value === 'string' ? value.length : 1
    const first = draft.nextId(authorUuid, count + gap! + spans.length - 1)
    const authors = draft.authorTable()
    const inserted: TextItem[] = []
    let leftId = ids[at - 1] ?? ZERO
    const rightId = ids[at] ?? ZERO
    let offset = 0, clock = first.part2 + gap!
    for (const length of spans) {
        const itemId = crdtId(first.part1, clock)
        inserted.push({ itemId, leftId, rightId, deletedLength: 0,
            value: typeof value === 'number' ? value : value.slice(offset, offset + length) })
        offset += length
        leftId = crdtId(first.part1, clock + length - 1)
        clock += length + 1
    }
    if (block.storedTextOrder) insertInStoredText(block.textItems, afterId, inserted)
    else block.textItems.push(...inserted)
    reindex(block, authors)
    // A trailing format code can also attach to the last physical run.
    if (!block.storedTextOrder && (at < ids.length || typeof value === 'number')) {
        preserveOrder(draft, block, ids.slice(0, at).concat(inserted.flatMap(charsIn).map(c => c.itemId), ids.slice(at)))
    }
    if (stage) {
        doc.resolveAuthor(authorUuid)
        original.textItems = block.textItems
        original.text.items = block.text.items
    }
    saveColumn(doc, original)
    return inserted[0]!.itemId
}

/** Insert at the same physical boundary the native snapshot reader will visit.
 * Keep unmodified rows intact, including their native value bytes. */
function insertInStoredText(items: TextItem[], after: CrdtId | null, inserted: TextItem[]): void {
    if (!after) {
        items.unshift(...inserted)
        return
    }
    for (const [index, item] of items.entries()) {
        if (item.itemId.part1 !== after.part1) continue
        const offset = after.part2 - item.itemId.part2 + 1
        if (offset < 1) continue
        const length = runLength(item)
        if (offset > length) continue
        if (offset === length) {
            items.splice(index + 1, 0, ...inserted)
        } else {
            const first = sliceStoredText(item, 0, offset)
            const last = sliceStoredText(item, offset, length)
            items.splice(index, 1, first, ...inserted, last)
        }
        return
    }
    throw new Error('Missing saved text insertion anchor')
}

/**
 * Tombstone the visible characters whose EXPANDED ids are in `ids`. Runs
 * are split so untouched characters keep their exact implicit ids; deleted
 * spans keep theirs too (deletedLength) — anchors may point at them.
 */
export function deleteText(doc: RmDocument, ids: CrdtId[]): void {
    const block = doc.rootTextBlock
    if (!block) throw new Error('no root text')
    if (!ids.length) return
    doc.assertWritable()
    checkTextIds(block, doc.authorTable())
    // Tombstoning a whole row can split an implicit run just as deleting
    // part of a string can. Stage the new rows until their order is safe.
    const edit = { ...block, text: { ...block.text } }
    deleteTextFromBlock(edit, ids)
    if (!block.storedTextOrder && block.textItems.length > 1) {
        const authors = doc.authorTable()
        const prior = expandRootTextSequence(block.textItems, replayChars, authors)
        const order = prior.orderedIds()
        const roots = (items: TextItem[]) => items.filter(item => isEndMarker(item.leftId) && isEndMarker(item.rightId)).length
        const prefix = block.textItems.length < edit.textItems.length && roots(block.textItems) < roots(edit.textItems)
        const ignored = block.textItems.some(row => !chronologicalTextRow(row))
        const snapshot = usesStoredTextOrder(edit.textItems, authors)
        if (ignored && snapshot) throw new RootTextOrderConflict('Reordering this text would reveal ignored rows on the tablet')
        // Ignore movement of deleted IDs if the remaining visible characters keep their IDs and style.
        if (ignored || preserveOrder(doc, edit, order, prefix || snapshot)) {
            if (!edit.storedTextOrder) retireDisplacedEmptyRanges(edit, order)
            // A requested formatting change can legitimately affect survivors.
            for (const id of ids) {
                const item = prior.getItem(id)
                if (item && typeof item.value === 'number') prior.merge({ ...item, deletedLength: 1 })
            }
            checkSurvivors(prior, order, edit.text)
        }
    }
    block.textItems = edit.textItems
    block.text.items = edit.text.items
    if (edit.storedTextOrder) block.storedTextOrder = true
    saveColumn(doc, block)
}

// If all clocks still increase, saving in physical order may fail to
// force a snapshot. Equal-looking letters still have different anchors.
function checkSurvivors(prior: CrdtSequence<string | number>, order: CrdtId[], edited: Text) {
    const { expanded, ids } = rootTextView(edited)
    function* visible(seq: CrdtSequence<string | number>, keys: CrdtId[]) {
        const format = rootTextFormatState(seq, keys)
        for (const id of keys) {
            const row = seq.getItem(id)!
            if (typeof row.value === 'number') format.advance(row)
            else if (row.value && !expanded.getItem(id)?.deletedLength) {
                yield { id, style: row.value === '\n' ? 0 : Number(format.bold) + 2 * Number(format.italic) }
            }
        }
    }
    const after = visible(expanded, ids)
    for (const { id, style } of visible(prior, order)) {
        const next = after.next()
        if (next.done || !crdtIdEquals(id, next.value.id) || style !== next.value.style) {
            throw new RootTextOrderConflict('Deleting this text would move or restyle other characters on the tablet')
        }
    }
    if (!after.next().done) throw new RootTextOrderConflict('The deletion would change the remaining text')
}

function preserveOrder(doc: RmDocument, block: RootTextBlock, order: CrdtId[], snapshot = false): boolean {
    if (!snapshot) {
        const actual = block.text.items.orderedIds()
        if (actual.length === order.length && order.every((id, i) => crdtIdEquals(id, actual[i]!))) return false
    }
    if (block.textItems.some(row => !chronologicalTextRow(row))) {
        throw new RootTextOrderConflict('Reordering this text would reveal ignored rows on the tablet')
    }
    saveTextInDisplayOrder(block, order)
    if (usesStoredTextOrder(block.textItems, doc.authorTable())) block.storedTextOrder = true
    reindex(block)
    return true
}

// Deleting A from AB can move an empty pair after AB around B. If the
// saved rows still have increasing clocks the tablet will replay the
// original links. Retire only pairs that used to be adjacent and would
// now style surviving text. Their clocks and origins stay in the file.
function retireDisplacedEmptyRanges(block: RootTextBlock, before: CrdtId[]) {
    const seq = block.text.items
    const positions = new Map<string, number>()
    let offset = 0
    for (const id of seq.orderedIds()) {
        const row = seq.getItem(id)!
        if (row.deletedLength) continue
        if (typeof row.value === 'number') positions.set(crdtIdKey(id), offset)
        else if (row.value && row.value !== '\n') offset++
    }
    const empty: CrdtId[] = []
    for (let i = 1; i < before.length; i++) {
        const a = before[i - 1]!, b = before[i]!
        const code = seq.get(a)
        if ((code !== 1 && code !== 3) || a.part1 !== b.part1 || a.part2 + 1 !== b.part2 || seq.get(b) !== code + 1) continue
        const start = positions.get(crdtIdKey(a)), end = positions.get(crdtIdKey(b))
        if (start !== undefined && end !== undefined && start < end) empty.push(a, b)
    }
    if (empty.length) deleteTextFromBlock(block, empty)
}

function deleteTextFromBlock(block: RootTextBlock, ids: CrdtId[]): void {
    const kill = new Set(ids.map(crdtIdKey))
    const out: TextItem[] = []
    for (const item of block.textItems) {
        if (item.deletedLength || !runLength(item)) {
            out.push(item)
            continue
        }
        const chars = charsIn(item)
        const erased = chars.map(c => kill.has(crdtIdKey(c.itemId)))
        // Either clock of a supplementary character erases the whole scalar.
        for (const [i, c] of chars.entries()) {
            if (i && typeof c.value === 'string' && isSurrogateTail(c.value) && (erased[i - 1] || erased[i])) {
                erased[i - 1] = erased[i] = true
            }
        }
        for (let lo = 0; lo < erased.length;) {
            let hi = lo + 1
            while (hi < erased.length && erased[hi] === erased[lo]) hi++
            out.push(sliceStoredText(item, lo, hi, erased[lo] ? 'erase' : 'keep'))
            lo = hi
        }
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
    const { expanded: seq, ids: ordered, isolated } = rootTextView(text)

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
        if (v === '\n' || (isSurrogateTail(v) && !isolated.has(id))) continue
        const want = target[k]
        if (!want) return null // more live chars than target
        if (format.bold !== want.bold || format.italic !== want.italic) mismatch = true
        k++
    }
    if (k !== target.length) return null
    if (!mismatch) return { deleteIds: [], inserts: [] }
    if (isolated.size) return null

    // Emit each complete range before allocating IDs for the next style.
    // Its endpoints must have consecutive clocks even when ranges cross.
    const inserts: FormatPlan['inserts'] = []
    for (const [style, startCode] of [['bold', 1], ['italic', 3]] as const) {
        let active = false
        let prevId: CrdtId | null = null
        let index = 0
        for (const id of ordered) {
            const item = seq.getItem(id)!
            if (item.deletedLength || typeof item.value === 'number' || isSurrogateTail(item.value)) continue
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
    doc.assertWritable()
    checkTextIds(block, doc.authorTable())
    const ts = doc.nextId(opts.authorUuid)
    const key = crdtIdKey(anchorId)
    const extra = paragraphStyleWriteExtra(block.text.styles.get(key)?.extra, opts.extra, opts.indent)
    block.text.styles.set(key, { ...lww(ts, style), ...(extra?.length && { extra }) })
    saveColumn(doc, block)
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
            if (rank === undefined) throw new RootTextIdentityConflict('Cannot locate the character in the text snapshot')
            let hi = lo + 1
            while (hi < chars.length && ranks.get(crdtIdKey(chars[hi]!.itemId)) === rank + hi - lo) hi++
            ordered.push({ rank, item: sliceStoredText(item, lo, hi) })
            last = rank + hi - lo - 1
            lo = hi
        }
    }
    block.textItems = ordered.sort((a, b) => a.rank - b.rank).map(entry => entry.item)
}

type TextCharacter = CrdtSequenceItem<string | number>

function replayChars(item: TextItem): TextCharacter[] {
    return chronologicalTextRow(item) ? charsIn(item) : []
}

function charsIn(item: TextItem): TextCharacter[] {
    return item.deletedLength === 0 && item.value === null ? [] : [...expandItem(item as TextCharacter)]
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
