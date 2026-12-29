/** Resolve text-attached ink in page units without changing the stored samples. */
import {
    ANCHOR_TEXT_END, ANCHOR_TEXT_START, END_MARKER,
    crdtIdEquals, crdtIdKey, linearizeRootText, parseStyleExtra, rootTextCharPositions,
    type CharPosition, type RmDocument, type Text, type TextParagraph,
} from '@weft/rm-format'
import {
    canvasMeasure, caretXs, layoutText, lineBox, metricsFor, PARA_STRIDE_INK, positionedRows,
    type MeasureFn, type ParagraphLayout,
} from './text-metrics'

export type { MeasureFn }

function lineOf(p: ParagraphLayout, offset: number) {
    let lo = 0, hi = p.lineStarts.length
    while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1
        if (p.lineStarts[mid]! <= offset) lo = mid
        else hi = mid
    }
    return lo
}

/** Line box top for a paragraph-relative position. */
export function lineTopOf(paras: ParagraphLayout[], pIdx: number, offset: number, fallback: number) {
    const p = paras[pIdx]
    return p ? lineBox(p, lineOf(p, offset)).top : fallback
}

// Empty text still has a first paragraph style. There is no character
// for linearizeRootText to emit until the first insert or tombstone.
export function displayParagraphs(text: Text, ps = linearizeRootText(text)): TextParagraph[] {
    if (!ps.length) {
        const style = text.styles.get(crdtIdKey(END_MARKER))
        const props = parseStyleExtra(style?.extra)
        ps = [{ startId: END_MARKER, style: style?.value ?? 1, sizeCode: props.get(2), indentLevel: props.get(3), spans: [] }]
    }
    // A new size and a list depth can both survive an edit. The tablet
    // displays the first selector in file order. Keep the original fields
    // on disk, including the one hidden by the active selector.
    return ps.map(p => {
        if (p.sizeCode === undefined || p.indentLevel === undefined) return p
        const fields = parseStyleExtra(text.styles.get(crdtIdKey(p.startId))?.extra)
        for (const key of fields.keys()) {
            if (key === 3) return { ...p, sizeCode: undefined }
            if (key === 2) return { ...p, indentLevel: undefined }
        }
        return p
    })
}

/** Missing targets leave the group in page coordinates. Type 1 follows
 * the text cursor in both axes. Type 2 keeps the X recorded by the tablet. */
export function computeAnchorOffsets(
    doc: RmDocument,
    measure: MeasureFn = canvasMeasure(),
): Map<string, { dx: number; dy: number }> {
    const out = new Map<string, { dx: number; dy: number }>()
    const anchored = doc.anchoredGroups()
    if (!anchored.length) return out
    const tree = doc.tree()
    const text = tree.rootText
    if (!text) return out
    // Xochitl applies anchors to groups inside a layer, never the layer
    // itself. Retain the layer records on disk even when they have anchors.
    const layers = new Set([crdtIdKey(tree.root.nodeId)])
    for (const [, item] of tree.root.children.entries()) {
        if (item.kind === 'group') layers.add(crdtIdKey(item.nodeId))
    }
    const groups = anchored.filter(g => !layers.has(crdtIdKey(g.nodeId)))
    if (!groups.length) return out
    const raw = linearizeRootText(text)
    const ps = displayParagraphs(text, raw)
    const { paras, lastLineTopInk } = layoutText(ps, text.width, measure)
    const chars = rootTextCharPositions(text, { includeSurrogateTails: true })
    const last = chars.findLast(c => !c.deleted)
    // A deleted character follows the next surviving position. At the
    // end of the document the last explicit character is the only choice.
    const targets = new Map<string, CharPosition | undefined>()
    const legacy = groups.some(g => g.anchorType !== 1 && g.anchorType !== 2)
        ? new Map(chars.map(c => [crdtIdKey(c.id), c])) : undefined
    let next = last
    for (let i = chars.length - 1; i >= 0; i--) {
        const c = chars[i]!
        if (!c.deleted) next = c
        targets.set(crdtIdKey(c.id), next)
    }
    // Only type 1 needs horizontal pen positions. Measure each touched
    // paragraph at most once, even with many marks on a long line.
    const pens = new Map<number, number[][]>()
    for (const g of groups) {
        const id = crdtIdKey(g.nodeId)
        const start = crdtIdEquals(g.anchorId, ANCHOR_TEXT_START)
        const end = crdtIdEquals(g.anchorId, ANCHOR_TEXT_END)
        const key = crdtIdKey(g.anchorId)
        let dx = g.originX ?? text.posX
        let y: number
        if (g.anchorType === 1 || g.anchorType === 2) {
            if (!start && !end && !targets.has(key)) continue
            const c = start ? next : end ? last : targets.get(key)
            // LF opens a paragraph in the file. Its drawn position is at
            // the end of the preceding row, including for a terminal LF.
            const lf = c?.offset === -1
            const i = lf ? c.paragraphIndex - 1 : c?.paragraphIndex ?? 0
            const p = paras[i]!
            const offset = c?.offset ?? 0
            const row = lf ? p.lineStarts.length - 1 : lineOf(p, offset)
            y = lineBox(p, row).baseline
            const carets = p.glyphRows?.[row]?.carets
            if (g.anchorType === 1 && carets) {
                const stop = lf ? carets.at(-1) : carets.find(([i]) => i >= offset)
                if (!stop) throw new Error('Missing shaped caret for the native anchor')
                dx = text.posX + stop[1]
            } else if (g.anchorType === 1) {
                let rows = pens.get(i)
                if (!rows) {
                    const src = ps[i]!
                    const m = metricsFor(src.style, src.sizeCode, src.indentLevel)
                    rows = Array.from(positionedRows(src.spans, m, p.lineStarts, measure),
                        r => caretXs(r.runs, r.penEnd, text.width, r.i + 1 < p.lineStarts.length))
                    pens.set(i, rows)
                }
                const xs = rows[row]!
                // At an explicit newline the tablet anchors before the
                // discretionary dash painted at the end of the last row.
                const beforeDash = lf && ps[i]!.spans.at(-1)?.text.endsWith('\u00ad')
                const column = lf ? xs.length - (beforeDash ? 2 : 1) : offset - p.lineStarts[row]!
                dx = text.posX + xs[column]!
            }
        } else {
            // Older records without a typed anchor retain the previous
            // line-box interpretation until a native reference is available.
            const c = legacy?.get(key)
            y = lastLineTopInk
            if (start) y = !raw.length ? PARA_STRIDE_INK : paras[1]?.topInk ?? paras[0]!.firstBaselineInk + PARA_STRIDE_INK
            else if (c && !end) {
                const p = paras[c.paragraphIndex]
                if (p) {
                    const box = lineBox(p, lineOf(p, c.offset))
                    y = c.offset >= 0 ? box.baseline : box.top
                }
            }
        }
        out.set(id, { dx, dy: text.posY + y })
    }
    return out
}
