import { EMOJI_FONT, JAPANESE_SYMBOL_FONT } from './device-text-emoji'
import { loadWrapShaping } from './device-wrap-shaping'
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { RM_SCALE } from '@weft/rm-ink'
import { deviceListMarkers } from './device-list-markers'
import { richLineToParagraph, richTextToLines } from './device-text-richtext'
import { canvasMeasure, devicePaintRanges, fractionLineGlyphs, fractionLineStyles, fractionRuns, japaneseEditorSpacing, layoutText, markedTrailingSpaceStart, metricsFor, nativeTextWeight, scriptFontSpans, textPaintSpans, wrappedBidiContext } from './text-metrics'

const key = new PluginKey<DecorationSet>('weftDeviceTextLineBoxes')

function bidiBoundary(document: Document, context: string): HTMLSpanElement {
    const mark = document.createElement('span')
    mark.setAttribute('aria-hidden', 'true')
    mark.dataset.weftBidiBoundary = context
    return mark
}

function lineBoxes(doc: Node, widthInk: number): DecorationSet {
    const paragraphs = richTextToLines(doc.toJSON())
    const native = paragraphs.map(richLineToParagraph)
    const markers = deviceListMarkers(native)
    const measure = canvasMeasure()
    const layouts = layoutText(native, widthInk, measure).paras
    const decorations: Decoration[] = []
    let index = 0
    doc.descendants((block, pos) => {
        if (!block.isTextblock) return true
        const paragraph = native[index]
        const marker = markers[index]
        const layout = layouts[index]
        const rich = paragraphs[index++]
        if (marker && paragraph && (paragraph.style === 10 || paragraph.style === 11)) {
            const parent = doc.resolve(pos)
            if (parent.depth && parent.parent.type.name === 'listItem') {
                const start = parent.before()
                const indent = metricsFor(paragraph.style).indentInk
                decorations.push(Decoration.node(start, start + parent.parent.nodeSize, {
                    style: '--weft-ordered-label:' + JSON.stringify(marker.text) + ';--weft-ordered-gap:' + (indent - marker.x) * RM_SCALE + 'px',
                }))
            }
        }
        if (!layout || !rich || !paragraph) return false
        const first = layout.lineBoxes[0]!
        const last = layout.lineBoxes.at(-1)!
        // Trimming the text box to its last alphabetic baseline lets the live
        // caret share the exact native baseline even on long wrapped headings.
        decorations.push(Decoration.node(pos, pos + block.nodeSize, {
            style: `--weft-content-height:${(last.baseline - first.top) * RM_SCALE}px`,
        }))
        if (block.content.size !== rich.text.length || block.textContent !== rich.text) return false
        const style = metricsFor(paragraph.style, paragraph.sizeCode, paragraph.indentLevel)
        let hasMarkedTail = false
        for (const [row, start] of layout.lineStarts.entries()) {
            const end = layout.lineStarts[row + 1] ?? rich.text.length
            const tail = markedTrailingSpaceStart(rich.text, start, end)
            if (tail === undefined) continue
            hasMarkedTail = true
            decorations.push(Decoration.inline(pos + 1 + tail, pos + 1 + end, {
                'data-weft-trailing-cluster': '', style: 'font-size:0',
            }))
        }
        let spanStart = 0
        for (const span of scriptFontSpans(textPaintSpans(paragraph.spans), style)) {
            if (span.family) {
                const start = pos + 1 + spanStart
                decorations.push(Decoration.inline(start, start + span.text.length, { style: `font-family:${span.family}` }))
            }
            for (const { index: from, segment, parts, kernBeforeInk, kernAfterInk } of devicePaintRanges(span.text, style, span, measure)) {
                const start = pos + 1 + spanStart + from
                const end = start + segment.length
                const first = parts[0]!
                if (parts.length === 1 && !first.replacement) {
                    const pending = (first.family === EMOJI_FONT || first.family === JAPANESE_SYMBOL_FONT) &&
                        !measure.emojiFontReady?.(first.family)
                    const width = first.advanceEm !== undefined && (pending || first.widthInk !== first.advanceEm * style.emInk)
                        ? ';display:inline-block;width:' + first.widthInk * RM_SCALE + 'px' : ''
                    decorations.push(Decoration.inline(start, end, {
                        style: "font-family:'" + first.family + "';font-style:normal;font-weight:" +
                            (first.inheritWeight ? nativeTextWeight(style.emInk, span) : 400) + width,
                    }))
                } else {
                    // A keycap starts with primary text. Every subsequent component
                    // uses Noto Emoji. Preserve native shaping boundaries between
                    // those components when the live editor paints its overlay.
                    const tail = parts.slice(1)
                    const second = tail[0]
                    const widthInk = parts.reduce((sum, part) => sum + part.widthInk, 0)
                    const tailSpacing = second?.advanceEm === undefined ? 0 :
                        second.widthInk - second.advanceEm * style.emInk
                    decorations.push(Decoration.inline(start, end, {
                        class: 'weft-emoji-components',
                        'data-weft-emoji-first': first.text,
                        'data-weft-emoji-second': tail.map(part => part.text).join('\u200c'),
                        style: (kernBeforeInk && !layout.lineStarts.includes(spanStart + from)
                            ? 'margin-inline-start:' + kernBeforeInk * RM_SCALE + 'px;'
                            : '') +
                            (kernAfterInk && !layout.lineStarts.includes(spanStart + from + segment.length)
                                ? 'margin-inline-end:' + kernAfterInk * RM_SCALE + 'px;'
                                : '') +
                            '--weft-emoji-width:' + widthInk * RM_SCALE + 'px;' +
                            '--weft-emoji-second-x:' + first.widthInk * RM_SCALE + 'px;' +
                            '--weft-emoji-tail-spacing:' + tailSpacing * RM_SCALE + 'px;' +
                            (first.family ? "--weft-emoji-first-font:'" + first.family + "';" : '') +
                            '--weft-emoji-first-weight:' +
                            (first.family ? 400 : nativeTextWeight(style.emInk, span)) + ';' +
                            '--weft-emoji-first-style:' +
                            (!first.family && span.italic ? 'italic' : 'normal'),
                    }))
                }
            }
            if (span.text.includes('⁄')) {
                const fractions = fractionRuns(span.text, style, span)
                if (fractions.length) for (const [lineIndex, lineStart] of layout.lineStarts.entries()) {
                    const from = Math.max(0, lineStart - spanStart)
                    const to = Math.min(span.text.length, (layout.lineStarts[lineIndex + 1] ?? rich.text.length) - spanStart)
                    if (from >= to) continue
                    const glyphs = fractionLineGlyphs(fractions, from, to)
                    for (const part of fractionLineStyles(span.text.slice(from, to), style, span, glyphs)) {
                        const start = pos + 1 + spanStart + from + part.from
                        const end = pos + 1 + spanStart + from + part.to
                        decorations.push(Decoration.inline(start, end, {
                            'data-weft-fraction-role': part.feature,
                            style: 'font-feature-settings:"' + part.feature + '" 1;' +
                                (part.before ? 'margin-left:' + part.before * RM_SCALE + 'px;' : '') +
                                (part.after ? 'margin-right:' + part.after * RM_SCALE + 'px;' : ''),
                        }))
                    }
                }
            }
            spanStart += span.text.length
        }
        if (!layout.direction) {
            for (const { from, to, spacingInk, widthInk } of japaneseEditorSpacing(paragraph.spans, style, measure.japaneseFontReady?.())) {
                decorations.push(Decoration.inline(pos + 1 + from, pos + 1 + to, {
                    style: widthInk === undefined ? `letter-spacing:${spacingInk * RM_SCALE}px` :
                        `display:inline-block;width:${widthInk * RM_SCALE}px`,
                }))
            }
        }
        const expanded = layout.lineBoxes.some(line =>
            line.bottom - line.top !== style.lineStrideInk || line.baseline - line.top !== style.baselineInk)
        const wrappedFraction = rich.text.includes('⁄') && layout.lineStarts.length > 1
        if (!expanded && !layout.direction && !wrappedFraction) {
            // Blink rounds the available width at CSS scale. Native columns
            // wrap at ink scale, so even a plain upright glyph can cross the
            // threshold one native tick earlier. Project the shared breaks
            // without changing the paragraph's source, baseline or caret IDs.
            decorations.push(Decoration.node(pos, pos + block.nodeSize, { 'data-weft-native-wrap': 'true' }))
            for (let row = 1; row < layout.lineStarts.length; row++) {
                const hyphen = layout.lineHyphens[row - 1]
                const at = pos + 1 + layout.lineStarts[row]!
                decorations.push(Decoration.widget(at, view => {
                    const doc = view.dom.ownerDocument
                    const boundary = doc.createElement('span')
                    boundary.setAttribute('aria-hidden', 'true')
                    if (hyphen) boundary.dataset.weftHyphen = ''
                    boundary.append(doc.createElement('br'))
                    return boundary
                }, { side: -1, ignoreSelection: true, key: 'native-break/' + hyphen }))
            }
            return false
        }
        if (!expanded && !layout.hasBearingBreak && !wrappedFraction) return false

        const height = first.bottom - first.top
        const baseline = first.baseline - first.top
        // A uniform shaped paragraph needs no inline boundaries. Keeping its
        // text together preserves bidirectional shaping and native caret motion.
        if (!layout.hasBearingBreak && !wrappedFraction && !hasMarkedTail && layout.direction && layout.lineBoxes.every(line =>
            line.bottom - line.top === height && line.baseline - line.top === baseline)) {
            decorations.push(Decoration.node(pos, pos + block.nodeSize, {
                style: `line-height:${height * RM_SCALE}px;--weft-native-baseline:${baseline * RM_SCALE}px;--weft-after-baseline:${(height - baseline) * RM_SCALE}px`,
            }))
            return false
        }

        decorations.push(Decoration.node(pos, pos + block.nodeSize, { 'data-weft-line-boxes': 'true' }))
        // A forced <br> restarts bidi resolution. Restore the same directional
        // context as the saved SVG without adding characters to the editor DOM.
        const bidiContext = layout.direction && layout.lineStarts.length > 1
            ? wrappedBidiContext(rich.text, layout.direction)
            : undefined
        for (const [i, line] of layout.lineBoxes.entries()) {
            const start = layout.lineStarts[i]!
            const next = layout.lineStarts[i + 1]
            const sourceEnd = next ?? block.content.size
            const end = pos + 1 + sourceEnd
            const height = (line.bottom - line.top) * RM_SCALE
            const descent = (line.bottom - line.baseline) * RM_SCALE
            const hyphen = layout.lineHyphens[i]
            const [head, tail] = bidiContext?.(start, markedTrailingSpaceStart(rich.text, start, sourceEnd) ??
                (hyphen ? sourceEnd : start + rich.text.slice(start, sourceEnd).replace(/ +$/, '').length)) ?? []
            if (head) {
                decorations.push(Decoration.widget(pos + 1 + start, view => bidiBoundary(view.dom.ownerDocument, head),
                    { side: 1, ignoreSelection: true, key: 'bidi-start/' + head }))
            }
            decorations.push(Decoration.widget(end, view => {
                const document = view.dom.ownerDocument
                const widget = document.createElement('span')
                widget.setAttribute('aria-hidden', 'true')
                if (hyphen) widget.dataset.weftHyphen = ''
                if (tail) widget.append(bidiBoundary(document, tail))
                const strut = document.createElement('span')
                strut.style.cssText = `display:inline-block;width:0;height:${height}px;vertical-align:-${descent}px`
                widget.append(strut)
                if (next !== undefined) widget.append(document.createElement('br'))
                return widget
            }, { side: -1, ignoreSelection: true, key: `${height}/${descent}/${hyphen}/${next !== undefined}/${tail ?? ''}` }))
        }
        return false
    })
    return DecorationSet.create(doc, decorations)
}

/** Only view decorations are generated. The source and its native positions
 * remain intact when typing, copying, undoing or serializing a paragraph. */
export function deviceTextLineBoxes(widthInk: number): Plugin<DecorationSet> {
    return new Plugin({
        key,
        state: {
            init: (_, state) => lineBoxes(state.doc, widthInk),
            apply: (tr, current) => tr.docChanged || tr.getMeta(key) ? lineBoxes(tr.doc, widthInk) : current,
        },
        props: { decorations: state => key.getState(state) },
        view(view) {
            const fonts = view.dom.ownerDocument.fonts
            const refresh = () => view.dispatch(view.state.tr.setMeta(key, true).setMeta('addToHistory', false))
            let active = true
            if (fonts) void loadWrapShaping().then(() => { if (active) refresh() }).catch(() => {})
            fonts?.addEventListener('loadingdone', refresh)
            fonts?.addEventListener('loadingerror', refresh)
            return { destroy() {
                active = false
                fonts?.removeEventListener('loadingdone', refresh)
                fonts?.removeEventListener('loadingerror', refresh)
            } }
        },
    })
}
