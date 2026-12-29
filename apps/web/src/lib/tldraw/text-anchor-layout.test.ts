/**
 * Device text layout + anchor line resolution. Strides pinned to device
 * constants (read from xochitl's own PDF exports): body wrapped lines
 * 45.546875 ink apart, paragraph steps 69.546875, heading stride 76 with
 * step(32->64) = 163.15625.
 */
import { expect, test } from 'bun:test'
import { addInkGroup } from '../../../../../fixtures/text-group'
import { layoutText, metricsFor, penPositions, PARA_STRIDE_INK, type MeasureFn } from './text-metrics'
import { paragraphsToRichText } from './device-text-richtext'
import { buildSvgLines, svgContentBounds } from './device-text-svg'
import { computeAnchorOffsets, lineTopOf } from './text-anchor-layout'
import {
    ANCHOR_TEXT_START,
    ANCHOR_TEXT_END,
    RmDocument,
    createRootText,
    insertText,
    deleteText,
    insertFormatCode,
    setParagraphStyle,
    crdtId,
    crdtIdKey,
    rootTextCharPositions,
    lww,
    type TextParagraph,
} from '@weft/rm-format'

// deterministic metrics: every char 10px wide
const measure: MeasureFn = (text) => text.length * 10

const para = (text: string, style = 1): TextParagraph => ({
    startId: { part1: 0, part2: 0 },
    style,
    spans: text ? [{ text, bold: false, italic: false }] : [],
})

test('empty paragraphs stack one PARA_STRIDE each', () => {
    const { paras, lastLineTopInk } = layoutText(
        Array.from({ length: 20 }, () => para('')),
        936,
        measure,
    )
    expect(paras[9]!.topInk).toBeCloseTo(9 * PARA_STRIDE_INK, 3)
    expect(lastLineTopInk).toBeCloseTo(19 * PARA_STRIDE_INK, 3)
})

test('wrapped lines stride 45.546875; the paragraph break costs 69.546875', () => {
    const { paras } = layoutText([para('word '.repeat(30).trim()), para('x')], 936, measure)
    const lines = paras[0]!.lineStarts.length
    expect(lines).toBeGreaterThan(1)
    expect(paras[0]!.lineStrideInk).toBe(45.546875)
    // next paragraph starts one PARA_STRIDE below the previous LAST line top
    expect(paras[1]!.topInk).toBeCloseTo((lines - 1) * 45.546875 + PARA_STRIDE_INK, 3)
})

test('headings stride 76 with the PDF-exact 32->64 step above', () => {
    const { paras } = layoutText([para('body'), para('heading text', 2)], 936, measure)
    expect(paras[1]!.lineStrideInk).toBe(76)
    // heading first baseline = body baseline 33.59375 + step(32->64)
    // 163.15625; line-box top = baseline - 63.1875
    expect(paras[1]!.topInk).toBeCloseTo(33.59375 + 163.15625 - 63.1875, 3)
})

test('a char offset resolves to its wrapped line top', () => {
    const { paras } = layoutText([para('aaaa bbbb cccc dddd')], 160, measure)
    const l = paras[0]!
    expect(l.lineStarts.length).toBeGreaterThanOrEqual(2)
    expect(lineTopOf(paras, 0, 0, -1)).toBeCloseTo(l.topInk, 3)
    const secondLineChar = l.lineStarts[1]!
    expect(lineTopOf(paras, 0, secondLineChar, -1)).toBeCloseTo(l.topInk + 45.546875, 3)
    // the '\n' opening the paragraph resolves to the paragraph top
    expect(lineTopOf(paras, 0, -1, -1)).toBeCloseTo(l.topInk, 3)
    // unknown paragraph falls back
    expect(lineTopOf(paras, 5, 0, 1234)).toBe(1234)
})

test('first paragraph line box sits at the column top for every size', () => {
    // no margin above the first paragraph, whatever its size
    for (const style of [1, 2]) {
        const { paras } = layoutText([para('first para', style)], 936, measure)
        expect(paras[0]!.topInk).toBe(0)
    }
})

const sentinelAuthor = 'aaaa0000-0000-4000-a000-000000000001'

function sentinelDocument(anchor = ANCHOR_TEXT_START, firstStyle = 2, text = '\n') {
    const author = sentinelAuthor
    const doc = RmDocument.empty(author)
    createRootText(doc)
    if (text) insertText(doc, null, text, { authorUuid: author })
    setParagraphStyle(doc, crdtId(0, 0), firstStyle, { authorUuid: author })
    const group = addInkGroup(doc, author)
    const ts = crdtId(1, 1000)
    group.anchorId = lww(ts, anchor)
    group.anchorType = lww(ts, 2)
    group.anchorThreshold = lww(ts, 35.74803161621094)
    group.anchorOriginX = lww(ts, -464)
    return RmDocument.parse(doc.serialize())
}

function groupOffset(doc: RmDocument) {
    const [g] = doc.anchoredGroups()
    return computeAnchorOffsets(doc, measure).get(crdtIdKey(g!.nodeId))
}

test('the START of a blank heading stays on its first baseline', () => {
    // Reconstruct only the relevant metadata; no private handwriting fixture.
    const doc = sentinelDocument()
    const bytes = doc.serialize()
    const group = doc.anchoredGroups()[0]!
    expect(group.anchorType).toBe(2)
    expect(computeAnchorOffsets(doc, measure).get(crdtIdKey(group.nodeId))).toEqual({
        dx: -464,
        dy: 297.1875,
    })
    expect(doc.serialize()).toEqual(bytes)
})

test('a second body paragraph leaves START on the first row', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_START, 1)
    expect(groupOffset(doc)?.dy).toBe(267.59375)
})

test('a layer anchor alone never requires a font or changes the saved page', () => {
    const doc = RmDocument.empty(sentinelAuthor)
    createRootText(doc)
    insertText(doc, null, 'A 𐐀 B', { authorUuid: sentinelAuthor })
    const id = crdtIdKey(doc.defaultLayerId()!)
    const layer = doc.blocks.find(b => b.type === 'treeNode' && crdtIdKey(b.nodeId) === id)
    if (layer?.type !== 'treeNode') throw Error('missing layer')
    const ts = crdtId(1, 1000)
    layer.anchorId = lww(ts, ANCHOR_TEXT_END)
    layer.anchorType = lww(ts, 2)
    layer.anchorOriginX = lww(ts, -464)
    layer.anchorThreshold = lww(ts, 35)
    const bytes = doc.serialize()
    const saved = RmDocument.parse(bytes)
    expect(saved.anchoredGroups()).toHaveLength(1)
    expect(computeAnchorOffsets(saved, () => { throw Error('no matching font') }).size).toBe(0)
    expect(saved.serialize()).toEqual(bytes)
})

test('the tablet applies a text offset to a child, never a direct layer with identical metadata', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 1, 'one\ntwo')
    const layerId = crdtIdKey(doc.defaultLayerId()!)
    const layer = doc.blocks.find(b => b.type === 'treeNode' && crdtIdKey(b.nodeId) === layerId)
    const child = doc.blocks.find(b => b.type === 'treeNode' && b.anchorId)
    if (layer?.type !== 'treeNode' || child?.type !== 'treeNode') throw Error('missing test nodes')
    layer.anchorId = child.anchorId
    layer.anchorType = child.anchorType
    layer.anchorOriginX = child.anchorOriginX
    layer.anchorThreshold = child.anchorThreshold
    const round = RmDocument.parse(doc.serialize())
    expect(round.anchoredGroups()).toHaveLength(2)
    expect([...computeAnchorOffsets(round, measure)]).toEqual([
        [crdtIdKey(child.nodeId), { dx: -464, dy: 337.140625 }],
    ])
})

test('reopened descendants share their direct group frame even with their own anchor', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 1, 'one')
    const parent = doc.anchoredGroups()[0]!
    const child = addInkGroup(doc, sentinelAuthor, parent.nodeId)
    const grandchild = addInkGroup(doc, sentinelAuthor, child.nodeId)
    const other = addInkGroup(doc, sentinelAuthor)
    const dormant = addInkGroup(doc, sentinelAuthor, other.nodeId)
    const stamp = doc.nextId(sentinelAuthor)
    for (const group of [grandchild, dormant]) {
        group.anchorId = lww(stamp, ANCHOR_TEXT_START)
        group.anchorType = lww(stamp, 2)
        group.anchorOriginX = lww(stamp, 30)
        group.anchorThreshold = lww(stamp, 0)
    }
    const bytes = doc.serialize()
    const saved = RmDocument.parse(bytes)
    const check = (dy: number) => {
        const offsets = computeAnchorOffsets(saved, measure)
        expect(offsets.size).toBe(3)
        for (const group of [parent, child, grandchild]) {
            expect(offsets.get(crdtIdKey(group.nodeId))).toEqual({ dx: -464, dy })
        }
        expect(offsets.has(crdtIdKey(dormant.nodeId))).toBe(false)
    }
    check(267.59375)
    expect(saved.serialize()).toEqual(bytes)
    insertText(saved, null, 'first\n', { authorUuid: sentinelAuthor })
    check(337.140625)
})

test('type 1 follows the pen, type 2 keeps the recorded x, and a missing id leaves the ink alone', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_START, 1, '\t\n\tZ')
    const text = doc.rootTextBlock!.text
    text.posX = -325.25
    text.posY = 101.5
    const [tab, lf, second, z] = rootTextCharPositions(text).map(c => c.id)
    const node = doc.blocks.find(b => b.type === 'treeNode' && b.anchorId)
    if (node?.type !== 'treeNode') throw Error('missing group')
    const offset = (anchor: typeof ANCHOR_TEXT_END, type = 1) => {
        node.anchorId = lww(crdtId(1, 1000), anchor)
        node.anchorType = lww(crdtId(1, 1001), type)
        return groupOffset(RmDocument.parse(doc.serialize()))
    }
    expect(offset(ANCHOR_TEXT_START)).toEqual({ dx: -321.25, dy: 135.09375 })
    expect(offset(tab!)).toEqual({ dx: -321.25, dy: 135.09375 })
    expect(offset(lf!)).toEqual({ dx: -273.25, dy: 135.09375 })
    expect(offset(lf!, 2)).toEqual({ dx: -464, dy: 135.09375 })
    expect(offset(second!)).toEqual({ dx: -321.25, dy: 204.640625 })
    expect(offset(ANCHOR_TEXT_END)).toEqual({ dx: -273.25, dy: 204.640625 })
    for (const type of [1, 2]) expect(offset(crdtId(1, 2000), type)).toBeUndefined()
    deleteText(doc, [z!])
    expect(offset(z!)).toEqual({ dx: -321.25, dy: 204.640625 })
    deleteText(doc, [second!])
    expect(offset(z!)).toEqual({ dx: -273.25, dy: 135.09375 })
    deleteText(doc, [tab!, lf!])
    expect(offset(lf!)).toEqual({ dx: -321.25, dy: 135.09375 })
})

test('the pen follows an explicit list indent on the first empty line', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_START, 1, '')
    const child = doc.blocks.find(b => b.type === 'treeNode' && b.anchorId)
    if (child?.type !== 'treeNode') throw Error('missing group')
    child.anchorType = lww(crdtId(1, 1001), 1)
    for (const indent of [0, 1, 2]) {
        setParagraphStyle(doc, crdtId(0, 0), 1, { authorUuid: sentinelAuthor, indent })
        expect(groupOffset(RmDocument.parse(doc.serialize()))).toEqual({
            dx: -468 + 52 + 48 * indent, dy: 267.59375,
        })
    }
})

test('an anchor on either native clock of an astral character stays on the same wrapped line', () => {
    const text = 'first 🦆 on this line\n' + 'second '.repeat(50)
    const doc = sentinelDocument(ANCHOR_TEXT_END, 1, text)
    const first = rootTextCharPositions(doc.rootTextBlock!.text)[6]!.id
    const at = (clock: number) => {
        const group = doc.blocks.find(b => b.type === 'treeNode' && b.anchorId)
        if (group?.type !== 'treeNode') throw Error('Missing anchored group')
        group.anchorId = lww(crdtId(1, 1000), crdtId(first.part1, clock))
        return groupOffset(RmDocument.parse(doc.serialize()))!
    }
    expect(at(first.part2).dy).toBe(267.59375)
    expect(at(first.part2 + 1)).toEqual(at(first.part2))
})

// Native vectors in the synthetic notebook export agree on the baseline of
// the last explicit source position. A final LF is on the preceding line.
const wrapped = `ALPHA ${'MMMM '.repeat(14)}OMEGA`
test.each([
    ['no trailing LF', 'ALPHA marker', 1, 267.59375],
    ['one trailing LF', 'ALPHA marker\n', 1, 267.59375],
    ['two trailing LF', 'ALPHA marker\n\n', 1, 337.140625],
    ['three trailing LF', 'ALPHA marker\n\n\n', 1, 406.6875],
    ['one blank LF', '\n', 1, 267.59375],
    ['20 blank LF', '\n'.repeat(20), 1, 1588.984375],
    ['wrapped body', wrapped, 1, 358.6875],
    ['wrapped heading', wrapped, 2, 677.1875],
] as const)('type-2 END follows its native baseline with %s', (_, text, style, dy) => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, style, text)
    const bytes = doc.serialize()
    const offset = groupOffset(doc)!
    expect(offset.dx).toBe(-464)
    // The independently measured heading baseline differs from the shared
    // heading layout by one 1/64-ink quantization unit.
    expect(Math.abs(offset.dy - dy)).toBeLessThanOrEqual(1 / 64)
    expect(doc.serialize()).toEqual(bytes)
})

test.each([1, 20])('type-2 END ignores a deleted last LF after %i live LF', (count) => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 1, '\n'.repeat(count + 1))
    const before = doc.rootTextBlock!.text
    const final = rootTextCharPositions(before).at(-1)!
    expect(final.offset).toBe(-1)
    deleteText(doc, [final.id])
    const read = RmDocument.parse(doc.serialize())
    expect(rootTextCharPositions(read.rootTextBlock!.text).at(-1)?.deleted).toBe(true)
    const group = read.blocks.find((block) => block.type === 'treeNode' && block.anchorId)
    if (group?.type !== 'treeNode') throw new Error('missing anchored group')
    group.anchorOriginX = lww(crdtId(1, 1000), -253.859375)
    expect(groupOffset(read)).toEqual({
        dx: -253.859375,
        dy: count === 1 ? 267.59375 : 1588.984375,
    })
})

test.each([false, true])('long blank END survives tombstones and formatting (mixed styles: %s)', (mixed) => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, mixed ? 2 : 1, '\n'.repeat(20))
    const text = doc.rootTextBlock!.text
    const openers = rootTextCharPositions(text).map((pos) => pos.id)
    const opts = { authorUuid: sentinelAuthor }
    if (mixed) setParagraphStyle(doc, openers[1]!, 3, opts)
    for (const [pIdx, count] of [[1, 15], [2, 14], [9, 16], [17, 17], [18, 18], [20, 2]] as const) {
        const open = insertFormatCode(doc, openers[pIdx - 1]!, 1, opts)
        const first = insertText(doc, open, 'x'.repeat(count), opts)
        const removed = Array.from({ length: count }, (_, i) => crdtId(first.part1, first.part2 + i))
        insertFormatCode(doc, removed.at(-1)!, 2, opts)
        deleteText(doc, removed)
    }
    const bytes = doc.serialize()
    const round = RmDocument.parse(bytes)
    expect(rootTextCharPositions(round.rootTextBlock!.text).filter((pos) => pos.deleted)).toHaveLength(82)
    expect(groupOffset(round)).toEqual({
        dx: -464,
        dy: mixed ? 1632.890625 : 1588.984375,
    })
    expect(round.serialize()).toEqual(bytes)
})

test('an explicitly plain empty paragraph has a body baseline', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 1, '')
    expect(groupOffset(doc)).toEqual({ dx: -464, dy: 267.59375 })
    doc.blocks.splice(doc.blocks.findIndex((block) => block.type === 'rootText'), 1)
    expect(computeAnchorOffsets(doc, measure).size).toBe(0)
})

test('empty heading places type-2 START and END on its baseline', () => {
    for (const id of [ANCHOR_TEXT_START, ANCHOR_TEXT_END]) {
        const doc = sentinelDocument(id, 2, '')
        expect(groupOffset(doc)?.dy).toBe(297.1875)
    }
})

test('single-paragraph START uses the first baseline', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_START, 1, 'body')
    expect(groupOffset(doc)?.dy).toBe(267.59375)
})

test('type-2 END below one visible heading follows the heading baseline', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 2, 'A sample heading')
    const original = doc.serialize()
    expect(groupOffset(doc)).toEqual({
        dx: -464,
        dy: 297.1875,
    })
    expect(doc.serialize()).toEqual(original)
})

test('legacy END without anchor type retains line-top placement on visible text', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 2, 'A sample heading')
    const group = doc.blocks.find((block) => block.type === 'treeNode' && block.anchorId)
    if (group?.type !== 'treeNode') throw new Error('missing anchored group')
    group.anchorType = null
    expect(groupOffset(doc)?.dy).toBe(234)
})

test('styled text wraps using the painted advances', () => {
    const text = 'heading heading'
    const normal = para(text)
    const strong = { ...normal, spans: [{ text, bold: true, italic: false }] }
    const m = metricsFor(1)
    const advance = penPositions(text, m).end
    const boldAdvance = penPositions(text, m, strong.spans[0]!).end
    expect(boldAdvance).toBeGreaterThan(advance)
    const width = 8 + (advance + boldAdvance) / 2
    expect(layoutText([normal], width).paras[0]!.lineStarts).toEqual([0])
    expect(layoutText([strong], width).paras[0]!.lineStarts).toEqual([0, 8])
})

test('wrapping never splits a surrogate pair or combining cluster, even when oversized', () => {
    const text = '🙂e\u0301🙂'
    const p = para(text)
    // Make the fallback advance greater than the frame's usable width.
    const starts = layoutText([p], 10, measure).paras[0]!.lineStarts
    expect(starts).toEqual([0, 2, 4])
})


test('mixed styled runs share their wraps and painted widths with the SVG', () => {
    const normal = para('heading heading')
    const p = { ...normal, spans: [
        { text: 'heading ', bold: false, italic: false },
        { text: 'heading', bold: true, italic: false },
    ] }
    const m = metricsFor(1)
    const normalWidth = penPositions(normal.spans[0]!.text, m).end
    const before = penPositions(p.spans[0]!.text, m).end
    const after = penPositions(p.spans[1]!.text, m, p.spans[1]).end
    const width = 8 + (normalWidth + before + after) / 2
    const parsed = layoutText([p], width).paras[0]!
    expect(parsed.lineStarts).toEqual([0, 8])
    const lines = buildSvgLines(paragraphsToRichText([p]), width)
    expect(lines.map((line) => line.runs.map((run) => run.text).join(''))).toEqual([
        'heading ',
        'heading',
    ])
    lines.forEach((line, i) =>
        expect(line.endX - line.startX).toBeCloseTo(parsed.lineWidthsInk[i]!, 10),
    )
})

test('ordinary whitespace and hyphen breaks keep UTF-16 positions', () => {
    const m = metricsFor(1)
    const width = 8 + Math.max(penPositions('hello-', m).end, penPositions('world', m).end) + 0.1
    expect(layoutText([para('hello-world    ')], width).paras[0]!.lineStarts).toEqual([0, 6])
    const withSpaces = layoutText([para('hello    ')], width).paras[0]!
    expect(withSpaces.lineStarts).toEqual([0])
    expect(withSpaces.lineWidthsInk).toEqual([penPositions('hello', m).end])
    expect(layoutText([para('     ')], width).paras[0]!.lineWidthsInk).toEqual([0])
})

test('older browsers without Segmenter keep a Unicode paragraph intact', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!
    try {
        Object.defineProperty(Intl, 'Segmenter', { configurable: true, value: undefined })
        expect(layoutText([para('🙂e\u0301🙂')], 10, measure).paras[0]!.lineStarts).toEqual([0])
        // A forced first grapheme leaves whole-word wrapping enabled.
        expect(layoutText([para('abc')], 10, measure).paras[0]!.lineStarts).toEqual([0, 1])
    } finally {
        Object.defineProperty(Intl, 'Segmenter', descriptor)
    }
})

test('unsupported glyph geometry stays deterministic without a browser canvas', () => {
    const p = para('🙂🙂')
    const width = 36
    const layout = layoutText([p], width).paras[0]!
    const svg = buildSvgLines(paragraphsToRichText([p]), width)
    expect(svg.map((line) => line.runs.map((run) => run.text).join(''))).toEqual(['🙂', '🙂'])
    svg.forEach((line, i) =>
        expect(line.endX - line.startX).toBeCloseTo(layout.lineWidthsInk[i]!, 10),
    )
})

test('compound emoji advances are measured as one grapheme and use UTF-16 wraps', () => {
    const samples = ['❤️', '👍🏽', '👩‍💻', '🇮🇳']
    for (const emoji of samples) {
        const requested: string[] = []
        const measureCluster: MeasureFn = (s) => {
            requested.push(s)
            return 20
        }
        const text = 'A' + emoji + 'B'
        const m = metricsFor(1)
        const line = penPositions(text, m, undefined, measureCluster)
        const throughEmoji = penPositions(text.slice(0, -1), m, undefined, measureCluster).end
        const layout = layoutText([para(text)], throughEmoji + 8.1, measureCluster)
        expect(line.units).toEqual(['A', emoji, 'B'])
        expect(line.xs[2]).toBeCloseTo(throughEmoji, 8)
        expect(layout.paras[0]!.lineStarts).toEqual([0, 1 + emoji.length])
        expect(layout.paras[0]!.lineWidthsInk[0]).toBeCloseTo(throughEmoji, 8)
        expect(requested).toEqual([emoji, emoji, emoji])
    }
})

test('emoji formatting boundaries cannot split a shaping cluster or move the next glyph', () => {
    const full = 'A👍🏽B'
    const styled = { ...para(full), spans: [
        { text: 'A👍', bold: false, italic: false },
        { text: '🏽B', bold: true, italic: false },
    ] }
    const rendered = buildSvgLines(paragraphsToRichText([styled]), 400)[0]!
    expect(rendered.runs.map((run) => [run.text, run.xs.length, run.bold])).toEqual([
        ['A', 1, false], ['👍🏽', 1, false], ['B', 1, true],
    ])
    const m = metricsFor(1)
    expect(rendered.runs[2]!.xs[0]).toBe(rendered.startX + penPositions('A👍🏽', m).end)
    expect(rendered.endX).toBe(rendered.startX + penPositions('A👍🏽', m).end
        + penPositions('B', m, { bold: true }).end)
})

test('a native anchor after a shaped emoji follows the wrapped baseline and the SVG bounds', () => {
    const author = 'aaaa0000-0000-4000-a000-000000000001'
    const text = 'A👩‍💻B'
    const m = metricsFor(1)
    // No browser-canvas dependency: one unsupported cluster gets one fallback
    // advance. This width leaves room for the cluster but not the final B.
    const width = 8.1 + penPositions(text.slice(0, -1), m).end
    const doc = RmDocument.empty(author)
    createRootText(doc, { width })
    insertText(doc, null, text, { authorUuid: author })
    const group = addInkGroup(doc, author)
    const target = rootTextCharPositions(doc.tree().rootText!).at(-1)!
    expect(target.offset).toBe(text.length - 1)
    const stamp = crdtId(1, 1000)
    group.anchorId = lww(stamp, target.id)
    group.anchorType = lww(stamp, 2)
    group.anchorThreshold = lww(stamp, 0)
    group.anchorOriginX = lww(stamp, -464)
    const lines = buildSvgLines(paragraphsToRichText([para(text)]), width)
    expect(lines.map((line) => line.runs.map((run) => run.text).join(''))).toEqual(['A👩‍💻', 'B'])
    expect(computeAnchorOffsets(RmDocument.parse(doc.serialize())).get(crdtIdKey(group.nodeId))?.dy).toBeCloseTo(234 + lines[1]!.y, 5)
    const bounds = svgContentBounds(lines)!
    expect(bounds.x1).toBeCloseTo(lines[0]!.startX + penPositions('A👩‍💻', m).end, 8)
    expect(bounds.y1).toBe(lines[1]!.bottom)
})

test('a newline anchor stays before the discretionary dash on the previous row', () => {
    const doc = sentinelDocument(ANCHOR_TEXT_END, 1, 'A\u00ad\nB')
    const [a, shy, lf] = rootTextCharPositions(doc.rootTextBlock!.text)
    const child = doc.blocks.find(b => b.type === 'treeNode' && b.anchorId)
    if (child?.type !== 'treeNode') throw Error('missing group')
    child.anchorType = lww(crdtId(1, 1000), 1)
    const offset = (id: typeof ANCHOR_TEXT_END) => {
        child.anchorId = lww(crdtId(1, 1001), id)
        return groupOffset(RmDocument.parse(doc.serialize()))
    }
    const start = offset(a!.id)!
    const before = offset(shy!.id)!
    expect(before.dx - start.dx).toBe(penPositions('A', metricsFor(1)).end)
    expect(offset(lf!.id)).toEqual(before)
})
