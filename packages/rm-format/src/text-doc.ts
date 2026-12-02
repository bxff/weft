/**
 * RootText linearization: CRDT character sequence -> styled paragraphs.
 *
 * Port of the device's semantics (cross-checked against rmscene text.py):
 * multi-char items expand to per-char items with IMPLICIT consecutive ids;
 * '\n' characters anchor paragraphs (the styles map is keyed by the
 * anchoring char id; the FIRST paragraph anchors at END_MARKER); inline
 * format codes 1/2 toggle bold, 3/4 italic.
 */

import { type CrdtId, crdtId, crdtIdKey, END_MARKER, isEndMarker } from './crdt-id'
import { CrdtSequence, type CrdtSequenceItem } from './crdt-sequence'
import { ParagraphStyle, type Text } from './scene-items'

export interface TextSpan {
    text: string
    bold: boolean
    italic: boolean
    /** Stock suppresses the paint of some overlapping marks but keeps them on disk. */
    hideBold?: true
    hideItalic?: true
}

export interface TextParagraph {
    startId: CrdtId
    /** ParagraphStyle, kept as number so firmware-new codes pass through
     *  (10/11 = numbered list levels, 8/9 = indented checkbox/checked). */
    style: number
    /** Device text SIZE (style-entry property 2, device-verified cal19-22):
     *  absent/0 = body, 1 = XL serif (~legacy HEADING), 2 = medium bold
     *  sans, 3 = large serif. */
    sizeCode?: number
    /** List indent level (style-entry property 3): bullets by depth. */
    indentLevel?: number
    spans: TextSpan[]
}

/** Decode a style entry's extra bytes: (property, value) tag pairs —
 *  Byte1@2 = property id, Byte4@3 = value (LE). Property 2 = size,
 *  3 = indent. Unknown properties are ignored (bytes stay preserved). */
export function parseStyleExtra(extra: Uint8Array | undefined): Map<number, number> {
    const out = new Map<number, number>()
    if (!extra) return out
    let i = 0
    while (i + 1 < extra.length) {
        if (extra[i] === 0x21 && i + 1 < extra.length) {
            const prop = extra[i + 1]!
            i += 2
            // marker + 4 LE value bytes: max index i+4 must stay < length
            if (i + 4 < extra.length && extra[i] === 0x34) {
                const v =
                    extra[i + 1]! |
                    (extra[i + 2]! << 8) |
                    (extra[i + 3]! << 16) |
                    (extra[i + 4]! << 24)
                if (!out.has(prop)) out.set(prop, v >>> 0)
                i += 5
            }
        } else {
            break // unknown layout: stop parsing (bytes are still preserved)
        }
    }
    return out
}

/** Encode size/indent back to the wire extra layout. */
export function encodeStyleExtra(props: { size?: number; indent?: number }): Uint8Array | undefined {
    const pairs: number[] = []
    const put = (prop: number, v: number) =>
        pairs.push(0x21, prop, 0x34, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff)
    if (props.size !== undefined && props.size !== 0) put(2, props.size)
    if (props.indent !== undefined) put(3, props.indent)
    return pairs.length ? new Uint8Array(pairs) : undefined
}

/** Browser style writes control size. Keep all other native property bytes
 * in their original order, including an opaque suffix we cannot interpret.
 * Omit indent to keep it, pass null to unset it, or set an explicit depth. */
export function paragraphStyleWriteExtra(
    previous: Uint8Array | undefined,
    changes: Uint8Array | undefined,
    indent?: number | null,
): Uint8Array | undefined {
    if (changes?.length && (changes.length !== 7 || changes[0] !== 0x21 || changes[1] !== 2 || changes[2] !== 0x34)) {
        return changes // explicit full style record
    }
    const newIndent = indent == null ? undefined : encodeStyleExtra({ indent })
    previous ??= new Uint8Array()
    const out: number[] = []
    let offset = 0
    let hasSize = false
    let hasIndent = false
    while (offset + 7 <= previous.length && previous[offset] === 0x21 && previous[offset + 2] === 0x34) {
        if (previous[offset + 1] === 2) {
            if (!hasSize && changes) out.push(...changes)
            hasSize = true
        } else if (previous[offset + 1] === 3 && indent !== undefined) {
            if (!hasIndent && newIndent) out.push(...newIndent)
            hasIndent = true
        } else {
            out.push(...previous.subarray(offset, offset + 7))
        }
        offset += 7
    }
    if (!hasSize && changes) out.push(...changes)
    if (!hasIndent && newIndent) out.push(...newIndent)
    out.push(...previous.subarray(offset))
    return out.length ? Uint8Array.from(out) : undefined
}

/** Stock allocates one clock per UTF-16 code unit in a live string.
 * Weft can still read older compact character IDs without minting a new ID
 * inside the interval that the stock viewer reserves. */
export function textItemClockSpan(item: { value: string | number | null; deletedLength: number }): number {
    if (item.deletedLength > 0) return item.deletedLength
    return typeof item.value === 'string' ? Math.max(1, item.value.length) : 1
}

export function* expandItem(
    item: CrdtSequenceItem<string | number>,
    compact = false,
): Generator<CrdtSequenceItem<string | number>> {
    if (item.deletedLength > 0) {
        // deleted run: per-char tombstones keep the implicit ids alive for
        // ordering and style anchoring
        let leftId = item.leftId
        let id = item.itemId
        for (let k = 0; k < item.deletedLength; k++) {
            const last = k === item.deletedLength - 1
            const rightId = last ? item.rightId : crdtId(id.part1, id.part2 + 1)
            yield { itemId: id, leftId, rightId, deletedLength: 1, value: '' }
            leftId = id
            id = rightId
        }
        return
    }
    if (typeof item.value === 'number') {
        yield item
        return
    }
    let leftId = item.leftId
    let id = item.itemId
    const chars = [...item.value]
    for (let k = 0; k < chars.length; k++) {
        const value = chars[k]!
        const span = compact ? 1 : value.length
        const next = crdtId(id.part1, id.part2 + span)
        const rightId = k === chars.length - 1 ? item.rightId : next
        yield { itemId: id, leftId, rightId, deletedLength: 0, value }
        leftId = span === 1 ? id : crdtId(id.part1, next.part2 - 1)
        id = next
    }
}

type RawTextItem = CrdtSequenceItem<string | number | null>

/** Identifies old compact runs when their on-disk IDs cannot be UTF-16:
 * another item starts in the expanded interval, or a right edge points at
 * the second half of a scalar. Preserve those runs' existing IDs. */
export function compactTextRuns(items: readonly RawTextItem[]): Set<RawTextItem> {
    const compact = new Set<RawTextItem>()
    if (!items.some(item => typeof item.value === 'string' && /[\u{10000}-\u{10ffff}]/u.test(item.value))) {
        return compact
    }
    const sorted = [...items].sort((a, b) =>
        a.itemId.part1 - b.itemId.part1 || a.itemId.part2 - b.itemId.part2,
    )
    const rightEdges = new Set(items.map(item => crdtIdKey(item.rightId)))
    for (const [i, item] of sorted.entries()) {
        const { value, itemId } = item
        if (typeof value !== 'string' || item.deletedLength > 0) continue
        const next = sorted[i + 1]?.itemId
        let clock = itemId.part2
        for (const scalar of value) {
            if (scalar.length === 2 &&
                (rightEdges.has(crdtIdKey(crdtId(itemId.part1, clock + 1))) ||
                 (next?.part1 === itemId.part1 && next.part2 < itemId.part2 + value.length))) {
                compact.add(item)
                break
            }
            clock += scalar.length
        }
    }
    return compact
}

/** Build a scalar-based view of the wire sequence. The anchored stroke and
 * wire splice can address the trailing UTF-16 unit of a scalar, but the
 * editor's sequence and cursor use its leading unit. */
export function expandRootTextItems(items: readonly RawTextItem[]): {
    sequence: CrdtSequence<string | number>
    tails: Map<string, CrdtId>
    leads: Map<string, CrdtId>
} {
    const compact = compactTextRuns(items)
    const expanded: CrdtSequenceItem<string | number>[] = []
    const tails = new Map<string, CrdtId>()
    const leadingIds = new Map<string, CrdtId>()
    let previousRootTail: CrdtId | undefined
    for (const item of items) {
        // Independent visible string runs with two empty origins are appended
        // in wire order. Connect only their expanded view, preserving native
        // item origins for edits and serialization.
        const independent = item.deletedLength === 0 && typeof item.value === 'string' && item.value.length > 0 &&
            isEndMarker(item.leftId) && isEndMarker(item.rightId)
        const legacy = compact.has(item)
        for (const char of expandItem(item as CrdtSequenceItem<string | number>, legacy)) {
            if (independent) {
                if (previousRootTail && isEndMarker(char.leftId)) char.leftId = previousRootTail
                previousRootTail = char.itemId
            }
            expanded.push(char)
            if (!legacy && char.deletedLength === 0 && typeof char.value === 'string' && char.value.length === 2) {
                const tail = crdtId(char.itemId.part1, char.itemId.part2 + 1)
                tails.set(crdtIdKey(char.itemId), tail)
                leadingIds.set(crdtIdKey(tail), char.itemId)
            }
        }
    }
    const leading = (id: CrdtId) => leadingIds.get(crdtIdKey(id)) ?? id
    const sequence = new CrdtSequence(tails.size ? expanded.map(char => ({
        ...char, leftId: leading(char.leftId), rightId: leading(char.rightId),
    })) : expanded)
    return { sequence, tails, leads: leadingIds }
}

/** Stock recognizes the endpoints of one selection by consecutive clocks
 * from one author. Their positions in the sequence determine its extent.
 * Multiple valid selections can overlap independently. */
export function pairedFormatRanges(sequence: CrdtSequence<string | number>, ids: readonly CrdtId[], styles: Text['styles']) {
    const pending = new Map<string, { start: number; code: 1 | 3 }>()
    const ranges: { start: number; end: number; paintEnd: number; code: 1 | 3 }[] = []
    let paragraph = -1
    let hasText = false
    let previousBlank: number | undefined
    let unstyled = !styles.has(crdtIdKey(END_MARKER))
    let extended: typeof ranges = []
    for (const [index, id] of ids.entries()) {
        const item = sequence.getItem(id)!
        if (item.deletedLength > 0) continue
        if (item.value === '\n') {
            for (const range of extended) range.paintEnd = index
            extended = []
            previousBlank = hasText ? undefined : paragraph
            paragraph = index
            hasText = false
            unstyled = !styles.has(crdtIdKey(id))
        } else if (typeof item.value === 'string') {
            hasText ||= item.value.length > 0
        } else if (item.value === 1 || item.value === 3) {
            pending.set(crdtIdKey(crdtId(id.part1, id.part2 + 1)), { start: index, code: item.value })
        } else if (item.value === 2 || item.value === 4) {
            const pair = pending.get(crdtIdKey(id))
            if (pair && item.value === pair.code + 1) {
                const range = { ...pair, end: index, paintEnd: index }
                ranges.push(range)
                // A selection entering across an empty paragraph paints through
                // this block when it lacks an explicit paragraph-style entry.
                if (unstyled && previousBlank !== undefined && pair.start < previousBlank) extended.push(range)
            }
        }
    }
    for (const range of extended) range.paintEnd = ids.length
    return ranges
}

export function linearizeRootText(text: Text, options?: { stockPaint?: boolean }): TextParagraph[] {
    const { sequence: expanded, tails } = expandRootTextItems(text.items.allItems())
    const ids = expanded.orderedIds()
    if (ids.length === 0) return []

    const styleEntryOf = (id: CrdtId) => text.styles.get(crdtIdKey(id))

    const paired = options?.stockPaint ? {
        bold: new Int32Array(ids.length + 1),
        italic: new Int32Array(ids.length + 1),
    } : undefined
    if (paired) {
        for (const range of pairedFormatRanges(expanded, ids, text.styles)) {
            const changes = range.code === 1 ? paired.bold : paired.italic
            changes[range.start] = changes[range.start]! + 1
            changes[range.paintEnd] = changes[range.paintEnd]! - 1
        }
    }
    let boldDepth = 0
    let italicDepth = 0
    const paragraphs: TextParagraph[] = []
    let i = 0
    for (;;) {
        // paragraph anchor: the '\n' that opened it; END_MARKER for the first.
        // The first paragraph must NOT swallow a leading '\n' (that's an empty
        // first paragraph, not this one's anchor), or blank lines collapse.
        let startId: CrdtId = END_MARKER
        const head = i < ids.length ? expanded.getItem(ids[i]!)! : null
        if (paragraphs.length > 0 && head && head.deletedLength === 0 && head.value === '\n') {
            startId = ids[i]!
            if (paired) {
                boldDepth += paired.bold[i]!
                italicDepth += paired.italic[i]!
            }
            i++
        }
        // A previous Weft release could address a style with a code-point
        // clock. In native UTF-16 that key can name a visible character
        // inside the paragraph, including the second half of a scalar.
        const openingStyle = styleEntryOf(startId)
        let liveStyle: ReturnType<typeof styleEntryOf>
        let multipleLiveStyles = false
        const spans: TextSpan[] = []
        while (i < ids.length) {
            const item = expanded.getItem(ids[i]!)!
            if (item.deletedLength > 0) {
                i++
                continue
            }
            const v = item.value
            if (v === '\n') break // next paragraph's anchor
            if (paired) {
                boldDepth += paired.bold[i]!
                italicDepth += paired.italic[i]!
            }
            if (typeof v === 'number') {
                if (!paired) {
                    if (v === 1 || v === 2) boldDepth = v === 1 ? 1 : 0
                    if (v === 3 || v === 4) italicDepth = v === 3 ? 1 : 0
                }
                i++
                continue
            }
            if (!openingStyle && !multipleLiveStyles && text.styles.size) {
                const id = ids[i]!
                const tail = tails.get(crdtIdKey(id))
                const headStyle = styleEntryOf(id)
                const tailStyle = tail && styleEntryOf(tail)
                if (headStyle || tailStyle) {
                    multipleLiveStyles = !!(liveStyle || headStyle && tailStyle)
                    liveStyle = headStyle ?? tailStyle
                }
            }
            const bold = boldDepth > 0
            const italic = italicDepth > 0
            const last = spans[spans.length - 1]
            if (last && last.bold === bold && last.italic === italic) {
                last.text += v
            } else {
                spans.push({ text: v, bold, italic })
            }
            i++
        }
        const entry = openingStyle ?? (multipleLiveStyles ? undefined : liveStyle)
        const props = parseStyleExtra(entry?.extra)
        const sizeCode = props.get(2) ?? 0
        const indentLevel = props.get(3)
        paragraphs.push({
            startId,
            style: entry?.value ?? ParagraphStyle.PLAIN,
            ...(sizeCode !== 0 ? { sizeCode } : {}),
            ...(indentLevel !== undefined ? { indentLevel } : {}),
            spans,
        })
        if (i >= ids.length) break
    }
    return paragraphs
}

/** A live character's place in the linearized paragraphs — the lookup a
 *  text ANCHOR resolution needs (handwriting groups anchor to a char id and
 *  render relative to that char's laid-out line). `offset` is the UTF-16 index
 *  into the paragraph's visible text (spans concatenated); a '\n' (the id that
 *  OPENS a paragraph) reports offset -1. Traversal mirrors linearizeRootText
 *  exactly so paragraphIndex always matches its output. */
export interface CharPosition {
    id: CrdtId
    paragraphIndex: number
    offset: number
    /** Second UTF-16 unit of a native astral scalar. */
    surrogateTail?: CrdtId
    /** tombstone: the id survives for ordering (and anchoring!) but renders
     *  nothing; offset is the position it would occupy. */
    deleted?: boolean
}

export function rootTextCharPositions(text: Text): CharPosition[] {
    const { sequence: expanded, tails } = expandRootTextItems(text.items.allItems())
    const ids = expanded.orderedIds()
    if (ids.length === 0) return []
    const out: CharPosition[] = []
    let i = 0
    let paragraphIndex = 0
    for (;;) {
        // Mirror linearizeRootText: must not consume a leading '\n' or this
        // map disagrees with the linearizer by one entry.
        const head = i < ids.length ? expanded.getItem(ids[i]!)! : null
        if (paragraphIndex > 0 && head && head.deletedLength === 0 && head.value === '\n') {
            out.push({ id: ids[i]!, paragraphIndex, offset: -1 })
            i++
        }
        let offset = 0
        while (i < ids.length) {
            const item = expanded.getItem(ids[i]!)!
            if (item.deletedLength > 0) {
                out.push({ id: ids[i]!, paragraphIndex, offset, deleted: true })
                i++
                continue
            }
            const v = item.value
            if (typeof v === 'number') {
                i++
                continue
            }
            if (v === '\n') break
            const id = ids[i]!
            const tail = tails.size ? tails.get(crdtIdKey(id)) : undefined
            out.push({ id, paragraphIndex, offset, ...(tail ? { surrogateTail: tail } : {}) })
            offset += v.length
            i++
        }
        paragraphIndex++
        if (i >= ids.length) break
    }
    return out
}

/**
 * Additional style-map keys addressed to the first paragraph, excluding
 * END_MARKER: xochitl keys the first paragraph's style to
 * its persistent first-char id, which may be a tombstoned char (restyle then
 * retype leaves the old style on the dead first char), falling back to
 * END_MARKER only if no shadow carries a style. A stale shadow style
 * overrides the web's END_MARKER write. Callers must reconcile every
 * returned key to the paragraph's target style.
 */
export function firstParagraphStyleShadows(text: Text): string[] {
    return paragraphStyleShadows(text).get(0) ?? []
}

/**
 * Per-paragraph shadow anchors: paragraphIndex -> style-map keys the device
 * may read instead of the canonical paragraph anchor. A live character ID
 * belongs to its paragraph, including the trailing UTF‑16 clock of a scalar.
 * xochitl keys a paragraph's style to its opener id, which can be a
 * tombstoned char (restyle-then-retype leaves the old style on the dead
 * opener). A styled tombstone at a paragraph's head (offset <= 0) anchors
 * that paragraph; at the tail (offset > 0) it's a dead '\n' opener of the
 * next paragraph. Callers must reconcile every key to the paragraph's target
 * style.
 */
export function paragraphStyleShadows(text: Text): Map<number, string[]> {
    const end = crdtIdKey(END_MARKER)
    const styled = text.styles
    const out = new Map<number, string[]>()
    const add = (para: number, key: string) => {
        if (para < 0 || key === end || !styled.has(key)) return
        const l = out.get(para) ?? []
        if (!l.includes(key)) {
            l.push(key)
            out.set(para, l)
        }
    }
    const live = new Map<number, string | null>()
    const openers = new Map<number, string>([[0, end]])
    const record = (para: number, key: string) => {
        if (styled.has(key)) live.set(para, live.has(para) ? null : key)
    }
    for (const c of rootTextCharPositions(text)) {
        if (c.deleted) {
            add(c.offset <= 0 ? c.paragraphIndex : c.paragraphIndex + 1, crdtIdKey(c.id))
        } else if (c.offset === -1) {
            openers.set(c.paragraphIndex, crdtIdKey(c.id))
        } else {
            record(c.paragraphIndex, crdtIdKey(c.id))
            if (c.surrogateTail) record(c.paragraphIndex, crdtIdKey(c.surrogateTail))
        }
    }
    // Expose an unambiguous live attachment to the editor. Competing old
    // registers must not be normalized merely because other text changed.
    for (const [para, key] of live) {
        if (!key || out.has(para)) continue
        const opener = styled.get(openers.get(para)!)
        const shadow = styled.get(key)!
        if (opener && (opener.value !== shadow.value || opener.extra?.length !== shadow.extra?.length ||
            opener.extra?.some((byte, i) => byte !== shadow.extra?.[i]))) continue
        add(para, key)
    }
    return out
}
