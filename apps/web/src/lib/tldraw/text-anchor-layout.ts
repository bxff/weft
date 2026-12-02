/**
 * Text-anchor resolution: place text-anchored handwriting relative to the
 * anchor's current laid-out position. xochitl groups ink near typed text
 * under an anchor (a root-text char id, usually the line-opening '\n', or a
 * start/end-of-text sentinel) and stores children relative to it. Layout
 * comes from text-metrics.ts, the same function the visible text renders
 * from, so ink and text cannot disagree.
 */

import {
    ANCHOR_TEXT_END,
    ANCHOR_TEXT_START,
    crdtIdEquals,
    crdtIdKey,
    linearizeRootText,
    rootTextCharPositions,
    type RmDocument,
} from '@weft/rm-format'
import {
    canvasMeasure,
    layoutText,
    PARA_STRIDE_INK,
    type MeasureFn,
    type ParagraphLayout,
} from './text-metrics'

export type { MeasureFn }

function lineBoxAt(paragraph: ParagraphLayout | undefined, offset: number) {
    if (!paragraph) return undefined
    for (let i = paragraph.lineStarts.length - 1; i > 0; i--) {
        if (offset >= paragraph.lineStarts[i]!) return paragraph.lineBoxes[i]
    }
    return paragraph.lineBoxes[0]
}

/** Line-box top for an anchor or paragraph opener. */
export function lineTopOf(paras: ParagraphLayout[], pIdx: number, offset: number, fallback: number): number {
    return lineBoxAt(paras[pIdx], offset)?.top ?? fallback
}

/**
 * (dx, dy) in ink units per anchored group nodeId key. Groups whose anchor
 * cannot be resolved (no root text) are omitted; raw coords are the fallback.
 */
export function computeAnchorOffsets(
    doc: RmDocument,
    measure: MeasureFn = canvasMeasure(),
): Map<string, { dx: number; dy: number }> {
    const out = new Map<string, { dx: number; dy: number }>()
    const groups = doc.anchoredGroups()
    if (groups.length === 0) return out
    const text = doc.tree().rootText
    if (!text) return out
    const paragraphs = linearizeRootText(text, { stockPaint: true })
    const chars = rootTextCharPositions(text)
    const { paras, lastLineTopInk } = layoutText(paragraphs, text.width, measure)
    const posY = text.posY
    const posX = text.posX

    // Device PDF regressions: Mako's START uses the second paragraph's
    // line-box top, not its baseline (a 33.59375-unit difference).
    const p0 = paras[0]
    const p1 = paras[1]
    const startY =
        p0 === undefined
            ? PARA_STRIDE_INK
            : p1 === undefined
              ? p0.lineBoxes[0]!.baseline + PARA_STRIDE_INK
              : p1.lineBoxes[0]!.top
    const endY = lastLineTopInk
    // END type 2 attaches to the baseline of the last explicit source
    // position, not the top of the implicit final blank paragraph. A live LF
    // opens the next paragraph in the CRDT map but occupies the end of the
    // previous paragraph in the layout. Tombstones consume no source position.
    let lastIndex = chars.length - 1
    while (lastIndex >= 0 && chars[lastIndex]!.deleted) lastIndex--
    const last = chars[lastIndex]
    let baselineEndY = endY
    if (last) {
        const pIdx = last.paragraphIndex - (last.offset === -1 ? 1 : 0)
        const para = paras[pIdx]
        if (para) {
            baselineEndY = last.offset === -1
                ? para.lineBoxes.at(-1)!.baseline
                : lineBoxAt(para, last.offset)!.baseline
        }
    }
    const charAt = new Map(chars.map((c) => [crdtIdKey(c.id), c]))
    const tails = new Map(chars.flatMap(c => c.surrogateTail ? [[crdtIdKey(c.surrogateTail), c]] : []))

    for (const g of groups) {
        let dy: number
        let dx: number
        if (crdtIdEquals(g.anchorId, ANCHOR_TEXT_START)) {
            dy = posY + startY
            dx = g.originX ?? posX
        } else if (crdtIdEquals(g.anchorId, ANCHOR_TEXT_END)) {
            dy = posY + (g.anchorType === 2 ? baselineEndY : endY)
            dx = g.originX ?? posX
        } else {
            const key = crdtIdKey(g.anchorId)
            const pos = (g.anchorType === 2 ? tails.get(key) : undefined) ?? charAt.get(key)
            // Anchor to a vanished char degrades to end-of-text. '\n' opener
            // (offset -1) anchors at its line's top; a mid-line char (offset
            // >= 0) anchors at that line's baseline.
            if (pos) {
                const box = lineBoxAt(paras[pos.paragraphIndex], pos.offset)
                dy = posY + (box ? pos.offset < 0 ? box.top : box.baseline : endY)
            } else {
                dy = posY + endY
            }
            // keep stored X when present, else fall back to the column
            dx = g.originX ?? posX
        }
        out.set(crdtIdKey(g.nodeId), { dx, dy })
    }
    return out
}
