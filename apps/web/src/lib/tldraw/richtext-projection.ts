import { DefaultFontFamilies, renderHtmlFromRichTextForMeasurement, type Editor, type TLRichText } from 'tldraw'
import type { MeasuredSpan } from '@weft/rm-ink'
import type { JSONContent } from '@tiptap/core'
import { textBlocksFromNode } from './richtext-plain'
import { projectionFontKey, type ProjectionFamily, type ProjectionFontKey, type ProjectionFontLoader } from './projection-fonts'
import { measureFallbackInk } from './fallback-glyph'
import { listMarkers } from './list-markers'

/** Some labels paint even when none of their characters have an outline. */
export function richProjection(rich: TLRichText, family: ProjectionFamily) {
    const fonts = new Set<ProjectionFontKey>([family])
    let paintsBlank = false
    function visit(value: unknown, heading = false) {
        if (!value || typeof value !== 'object') return
        const node = value as JSONContent
        heading ||= node.type === 'heading'
        const marks = node.marks?.map((mark) => mark.type) ?? []
        paintsBlank ||= node.type === 'taskItem' || node.type === 'listItem' ||
            (!!node.text && marks.some(mark => ['underline', 'strike', 'highlight', 'link'].includes(mark)))
        if (node.type === 'text') {
            fonts.add(projectionFontKey(marks.includes('code') ? 'mono' : family,
                heading || marks.includes('bold'), marks.includes('italic')))
        }
        node.content?.forEach((child) => visit(child, heading))
    }
    visit(rich)
    return { paintsBlank, fonts }
}

type Options = {
    family: ProjectionFamily
    fontSize: number
    scale: number
    width: number
    align: string
    lineHeight?: number
    fitContent: boolean
    checkboxStyle: Record<string, string> | undefined
}

export function measureRichProjection(editor: Editor, fonts: ProjectionFontLoader, rich: TLRichText, opts: Options) {
    const host = editor.getContainer()
    const doc = host.ownerDocument
    const win = doc.defaultView
    const context = doc.createElement('canvas').getContext('2d')
    const baseFont = fonts.get(opts.family)
    if (!win || !context || !baseFont) return null
    const probe = doc.createElement('div')
    probe.setAttribute('aria-hidden', 'true')
    Object.assign(probe.style, {
        position: 'absolute', top: '0', left: '0', visibility: 'hidden', pointerEvents: 'none',
        width: opts.width + 'px', padding: '0', margin: '0', border: 'none',
        fontFamily: DefaultFontFamilies[opts.family], fontSize: opts.fontSize + 'px',
        lineHeight: Math.round(opts.fontSize * (opts.lineHeight ?? 1.35)) + 'px', fontWeight: '400', fontStyle: 'normal',
        textAlign: opts.align === 'middle' ? 'center' : opts.align, whiteSpace: 'pre-wrap',
        wordWrap: 'break-word', overflowWrap: 'break-word',
    })
    probe.style.setProperty('--tl-rich-text-heading-line-height', String(opts.lineHeight ?? 1.35))
    // The same TipTap extension set and styles used by the SDK to draw text.
    // RichTextLabel centers a fit-content child inside the padded width of
    // a note, geo or arrow. A short RTL paragraph next to a longer LTR line
    // must resolve direction inside that child, not on the flex container.
    const text = doc.createElement('div')
    text.className = 'tl-text'
    text.dir = 'auto'
    text.style.width = opts.fitContent ? 'fit-content' : '100%'
    text.style.maxWidth = '100%'
    probe.style.display = 'flex'
    probe.style.justifyContent = opts.align === 'end' ? 'flex-end' : opts.align === 'start' ? 'flex-start' : 'center'
    text.innerHTML = renderHtmlFromRichTextForMeasurement(editor, rich)
    for (const [key, value] of Object.entries(opts.checkboxStyle ?? {})) text.style.setProperty(key, value)
    probe.appendChild(text)
    host.appendChild(probe)
    try {
        const scene = probe.getBoundingClientRect()
        const spanScale = opts.scale
        const range = doc.createRange()
        const spans: MeasuredSpan[] = []
        const highlight: { x: number; y: number; w: number; h: number }[] = []
        const indices = new Map<Element, number>()
        // Erase IDs belong to the JSON, not to HTML. A genuine sole hard
        // break and an empty paragraph both render as <p><br></p>.
        const source = textBlocksFromNode(rich)
        const blocks = [...probe.querySelectorAll('p,h1,h2,h3,h4,h5,h6')]
        if (source.length !== blocks.length) return null
        let firstSourceIndex = 0
        for (const [bi, block] of blocks.entries()) {
            const chars = [...source[bi]!]
            let charIndex = 0
            indices.set(block, firstSourceIndex)
            const walker = doc.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
            while (walker.nextNode()) {
                const node = walker.currentNode
                if (node.nodeType === Node.ELEMENT_NODE) {
                    if ((node as Element).tagName === 'BR' && chars[charIndex] === '\n') charIndex++
                    continue
                }
                const parent = node.parentElement!
                const css = win.getComputedStyle(parent)
                const size = parseFloat(css.fontSize)
                const family = parent.closest('code') ? 'mono' : opts.family
                const key = projectionFontKey(family, Number(css.fontWeight) >= 600 || css.fontWeight === 'bold', css.fontStyle !== 'normal')
                const face = fonts.get(key)
                if (!face) return null
                const link = !!parent.closest('a')
                const highlighted = !!parent.closest('mark')
                const decorations = { underline: false, strike: false }
                for (let el: Element | null = parent; el && el !== probe; el = el.parentElement) {
                    const line = win.getComputedStyle(el).textDecorationLine
                    decorations.underline ||= line.includes('underline')
                    decorations.strike ||= line.includes('line-through')
                }
                context.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`
                const ascent = context.measureText('Hg').fontBoundingBoxAscent
                let offset = 0
                const from = spans.length
                const sourceStart = charIndex
                for (const char of node.textContent ?? '') {
                    // The HTML parser replaces CR and CRLF with one LF.
                    // Preserve original code point indices for native erases.
                    const index = firstSourceIndex + charIndex
                    if (char === '\n' && chars[charIndex] === '\r') {
                        charIndex += chars[charIndex + 1] === '\n' ? 2 : 1
                    } else if (chars[charIndex++] !== char) return null
                    range.setStart(node, offset)
                    offset += char.length
                    range.setEnd(node, offset)
                    const rect = range.getClientRects()[0]
                    if (!rect || rect.width === 0 || char === '\n' || char === '\r') continue
                    const y = (rect.top - scene.top) * spanScale
                    spans.push({
                        text: char, sourceIndex: index,
                        x: (rect.left - scene.left) * spanScale, y, w: rect.width * spanScale, h: rect.height * spanScale,
                        font: face, fontSize: size * spanScale, baseline: y + ascent * spanScale, decorations,
                        ...(link ? { color: 'link' } : {}),
                    })
                    if (highlighted) {
                        const { x, y, w, h } = spans[spans.length - 1]!
                        const previous = highlight[highlight.length - 1]
                        if (previous && Math.abs(y - previous.y) < 0.1 && Math.abs(h - previous.h) < 0.1 &&
                            Math.abs(previous.x + previous.w - x) < 0.1) previous.w = x + w - previous.x
                        else highlight.push({ x, y, w, h })
                    }
                }
                measureFallbackInk(context, spans.slice(from), chars.slice(sourceStart, charIndex).join(''),
                    firstSourceIndex + sourceStart, spanScale)
            }
            if (charIndex !== chars.length) return null
            firstSourceIndex += chars.length + 1 // following block separator
        }
        const markers = listMarkers(probe, scene, spanScale, context, indices, baseFont)
        return { spans, markers, highlight, height: scene.height * spanScale }
    } finally {
        probe.remove()
    }
}
