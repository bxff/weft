// Check the rendered SVG against the layout that the independent stock
// PDF comparators measure. Read only the small React-generated vocabulary
// here. Unknown paint, clipping or position overrides are a failed check.
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { linearizeRootText, RmDocument, type TextParagraph } from '@weft/rm-format'
import { paragraphsToRichText } from '../src/lib/tldraw/device-text-richtext'
import { buildSvgLines, checkboxBounds, DeviceTextSvgContent } from '../src/lib/tldraw/device-text-svg'
import { MARKER_BASELINE_DROP_INK, svgTextParts } from '../src/lib/tldraw/text-metrics'
import { nativeFontProfile } from '../src/lib/tldraw/native-font-profile'
import { expectedFamily } from './tablet-column-pdf'

const allowed: Record<string, string[]> = {
    g: [],
    text: ['x', 'y', 'transform', 'font-size', 'font-family', 'font-weight', 'font-style', 'fill', 'xml:space', 'style'],
    line: ['x1', 'y1', 'x2', 'y2', 'stroke', 'stroke-width'],
    svg: ['x', 'y', 'width', 'height', 'viewBox'],
    rect: ['x', 'y', 'width', 'height', 'fill'],
    path: ['d', 'fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'],
}

export function checkMarkup(markup: string, lines: ReturnType<typeof buildSvgLines>) {
    const root = '<g text-rendering="geometricPrecision">'
    assert(markup.startsWith(root) && markup.endsWith('</g>'))
    const stack: string[] = []
    const elements: { tag: string; props: Record<string, string>; content: string | undefined }[] = []
    for (const [, close, tag, attributes, content] of markup.slice(root.length, -4).matchAll(/<(\/?)(\w+)([^>]*)>([^<]*)/g)) {
        assert(tag && Object.hasOwn(allowed, tag))
        if (close) {
            assert.equal(stack.pop(), tag)
            assert(!attributes && !content)
            continue
        }
        const parent = stack.at(-1)
        if (parent === 'svg') assert.equal(tag, 'path')
        else if (parent) assert.equal(parent, 'g')
        stack.push(tag)
        const attrs = [...attributes!.matchAll(/ ([\w:-]+)="([^"]*)"/g)]
        assert.equal(attrs.map(a => a[0]).join(''), attributes)
        const props = Object.fromEntries(attrs.map(a => [a[1]!, a[2]!]))
        assert.equal(attrs.length, Object.keys(props).length)
        for (const key of Object.keys(props)) assert(allowed[tag]!.includes(key), 'Unexpected ' + tag + ' attribute ' + key)
        if (tag !== 'text') assert(!content)
        if (tag !== 'g') elements.push({ tag, props, content })
    }
    assert.deepEqual(stack, [])
    let i = 0
    function next(tag: string) {
        const node = elements[i++]!
        assert.equal(node.tag, tag)
        return node
    }
    const expected: {
        text: string; scale: number; xs: number[]; y: number; em: number; family: string; weight: number; italic: boolean
    }[] = []
    for (const line of lines) {
        function checkText(runs: Parameters<typeof svgTextParts>[0], marker: boolean) {
            const first = expected.length
            const y = marker ? line.y + MARKER_BASELINE_DROP_INK : line.y
            const em = line.emInk
            const family = expectedFamily(em, nativeFontProfile)
            let previous: typeof runs[number] | undefined, offset = 0
            for (const { text, scale, run } of svgTextParts(runs, em)) {
                const { props: t, content } = next('text')
                const value = content!.replaceAll('&#x27;', "'").replaceAll('&quot;', '"')
                    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
                assert.equal(value, text)
                assert.equal(t.transform, scale === 1 ? undefined : 'scale(' + scale + ' 1)')
                assert(scale > 0 && scale <= 1)
                if (previous !== run) offset = 0
                previous = run
                const xs = run.xs.length === 1 ? run.xs : run.xs.slice(offset, offset + text.length)
                const positions = t.x!.split(' ').map(Number)
                assert.equal(xs.length, positions.length)
                positions.forEach((x, j) => assert(Math.abs(x * scale - xs[j]!) < 1e-8, 'Unexpected SVG pen'))
                offset += text.length
                const weight = run.bold ? 700 : marker ? 400 : line.weight
                assert.equal(Number(t.y), y)
                assert.equal(Number(t['font-size']), em)
                assert.equal(t['font-family']?.replaceAll('&#x27;', "'"), family)
                assert.equal(t['font-weight'], marker ? undefined : String(weight))
                assert.equal(t['font-style'], run.italic ? 'italic' : undefined)
                assert.equal(t.fill, '#000000')
                assert.equal(t['xml:space'], marker ? undefined : 'preserve')
                assert.equal(t.style, marker ? undefined : 'white-space:pre')
                expected.push({ text, scale, xs, y, em, family, weight, italic: !!run.italic })
            }
            // The fitter and the renderer could otherwise omit the same spans.
            const emitted = expected.slice(first)
            assert.equal(emitted.map(node => node.text).join(''), runs.map(run => run.text).join(''))
            assert.deepEqual(emitted.flatMap(node => node.xs), runs.flatMap(run => run.xs))
        }
        if (line.marker) {
            const { text, xs, x } = line.marker
            checkText([{ text, xs: xs ?? [x] }], true)
        }
        if (line.checkbox) {
            const { checked, x } = line.checkbox
            const box = next(checked ? 'rect' : 'svg').props
            const { top, size } = checkboxBounds(line)
            assert.deepEqual([box.x, box.y, box.width, box.height].map(Number), [x, top, size, size])
            if (checked) assert.equal(box.fill, '#000000')
            else assert.equal(box.viewBox, '0 0 64 64')
            const mark = next('path').props
            assert(mark.d && mark.d.length > 24)
            if (checked) {
                assert.equal(mark['stroke-linecap'], 'round')
                assert.equal(mark['stroke-linejoin'], 'round')
                const cx = x + size / 2, cy = top + size / 2
                assert.equal(mark.d, `M ${cx - 5.9} ${cy + 0.6} L ${cx - 1.9} ${cy + 4.6} L ${cx + 6.1} ${cy - 4.4}`)
                assert.equal(mark.fill, 'none')
                assert.equal(mark.stroke, '#ffffff')
                assert.equal(mark['stroke-width'], '2.5')
            } else {
                assert.equal(mark.d, 'M0 0H64V64H0Z M6 6H58V58H27A21 21 0 0 1 6 37Z')
                assert.equal(mark.fill, '#000000')
                assert.equal(mark['fill-rule'], 'evenodd')
            }
        }
        checkText(line.runs, false)
        if (line.strike) {
            const rule = next('line').props
            assert.deepEqual([rule.x1, rule.x2].map(Number), [line.strike.x0, line.strike.x1])
            assert.equal(rule.y1, rule.y2)
            assert(Math.abs(Number(rule.y1) - (line.y - 9.864583)) < 0.001)
            assert.equal(rule.stroke, '#000000')
            assert.equal(Number(rule['stroke-width']), 1.59375)
        }
    }
    assert.equal(i, elements.length)
    return expected
}

export function verifySvg(ps: TextParagraph[], widthInk: number) {
    const richText = paragraphsToRichText(ps)
    const lines = buildSvgLines(richText, widthInk)
    const markup = renderToStaticMarkup(createElement(DeviceTextSvgContent, { richText, widthInk, layoutGen: 0 }))
    return { lines, nodes: checkMarkup(markup, lines) }
}

// A separate process prepares the mounted browser expectation from the
// hash-checked input. No mounted DOM attributes enter this calculation.
if (import.meta.main) {
    const doc = RmDocument.parse(new Uint8Array(await Bun.stdin.arrayBuffer()), { strictFraming: true })
    const root = doc.rootTextBlock!.text
    const { nodes } = verifySvg(linearizeRootText(root), root.width)
    await Bun.write(Bun.stdout, JSON.stringify(nodes))
    process.exit(0)
}
