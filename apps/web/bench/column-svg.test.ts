import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { crdtId } from '@weft/rm-format'
import { paragraphsToRichText } from '../src/lib/tldraw/device-text-richtext'
import { buildSvgLines, DeviceTextSvgContent } from '../src/lib/tldraw/device-text-svg'
import { checkMarkup } from './column-svg'

test('a hidden, shifted, compressed or incomplete column cannot pass the positional check', () => {
    const richText = paragraphsToRichText([1, 7, 10].map((style, i) => ({
        style, startId: crdtId(1, i + 1),
        spans: [{ text: 'ABC AV & 123', bold: false, italic: false }],
    })))
    const widthInk = 936
    const lines = buildSvgLines(richText, widthInk)
    const markup = renderToStaticMarkup(createElement(DeviceTextSvgContent, { richText, widthInk, layoutGen: 1 }))
    expect(checkMarkup(markup, lines).length).toBeGreaterThan(2)
    const remove = markup.replace(/<text [^>]+>.*?<\/text>/, '')
    const shrink = markup.replace(/<text [^>]+>/, tag => {
        const factor = Number(/scale\(([0-9.]+)/.exec(tag)?.[1] ?? 1)
        return tag.replace(/ transform="[^"]+"/, '').replace(/x="([^"]+)"/, (_, value: string) =>
            'transform="scale(0.401 1)" x="' + value.split(' ').map(n => Number(n) * factor / 0.401).join(' ') + '"')
    })
    const mutations = [
        remove, shrink,
        markup.replace(/<path d="[^"]+"/, '<path d="M0 0H90V60H0Z M6 6H58V58H27Z"'),
        ...['display="none"', 'dx="0 22"', 'dy="1"', 'lengthAdjust="spacingAndGlyphs" textLength="1"',
            'clip-path="inset(100%)"', 'opacity="0"'].map(attrs => markup.replace('<text ', '<text ' + attrs + ' ')),
        markup.replace('<g>', '<g display="none">'),
        markup.replace('<g ', '<g transform="translate(13,0)" '),
        markup.replace('white-space:pre', 'white-space:pre;fill:transparent'),
        markup.replace('fill="#000000"', 'fill="none"'),
        markup.replace('RM Noto Sans', 'RM Wrong Sans'),
        markup.replace('stroke-width="1.59375"', 'stroke-width="10"'),
    ]
    for (const mutation of mutations) {
        expect(mutation).not.toBe(markup)
        expect(() => checkMarkup(mutation, lines)).toThrow()
    }
    // A bad fitter could drop text on both the rendering and checking
    // side. Simulate a lost final part and keep the original source text.
    lines[0]!.runs.push({ text: 'lost', xs: [], bold: false, italic: false })
    expect(() => checkMarkup(markup, lines)).toThrow()
})
