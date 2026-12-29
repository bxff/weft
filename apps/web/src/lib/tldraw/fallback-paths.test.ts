import assert from 'node:assert/strict'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parse } from 'opentype.js'
import { RM_SCALE, textToGlyphParts, type MeasuredSpan } from '@weft/rm-ink'
import { measureFallbackInk } from './fallback-glyph'
import { traceMask } from './fallback-paths'

// The reference labels components by flooding individual pixels. It knows
// nothing about scanline spans, tree edges or traversal order.
function check(pixels: string[]) {
    const w = pixels[0]!.length
    const runs = pixels.map(row => Array.from(row.matchAll(/#+/g),
        m => [m.index!, m.index! + m[0].length - 1] as [number, number]))
    const paths = traceMask(runs)
    const remaining = new Set<number>()
    for (const [y, row] of pixels.entries()) for (let x = 0; x < w; x++)
        if (row[x] === '#') remaining.add(y * w + x)
    for (const path of paths) {
        assert(path.length > 0)
        const first = path[0]!, start = first.y * w + first.x
        assert(remaining.delete(start))
        const component = new Set([start])
        for (const i of component) {
            const x = i % w
            for (const j of [i - w, i + w, x ? i - 1 : i, x + 1 < w ? i + 1 : i])
                if (remaining.delete(j)) component.add(j)
        }
        const visited = new Set([start])
        for (let i = 1; i < path.length; i++) {
            const a = path[i - 1]!, b = path[i]!
            assert(a.x === b.x || a.y === b.y)
            const dx = Math.sign(b.x - a.x), dy = Math.sign(b.y - a.y)
            for (let x = a.x, y = a.y; x !== b.x || y !== b.y;) {
                x += dx
                y += dy
                assert(x >= 0 && x < w && component.has(y * w + x))
                visited.add(y * w + x)
            }
        }
        assert.equal(visited.size, component.size)
        if (component.size === 1) assert.equal(path.length, 1)
    }
    assert.equal(remaining.size, 0)
    return paths
}

test('a single fallback stroke can surround two holes without painting them', () => {
    expect(check(['#####', '#...#', '#####', '#...#', '#####'])).toHaveLength(1)
    expect(check(['..#..', '.#.#.', '#...#', '.#.#.', '..#..'])).toHaveLength(8)
    expect(check(['..#..', '.....', '..#..', '..#..', '..#..'])).toHaveLength(2)
    expect(check(['.....'])).toEqual([])
    expect(check(['#.###', '#####', '##..#', '#####'])).toHaveLength(1)
})

test('all four-by-four fallback masks cover each ink island once, without bridges or missing cells', () => {
    for (let bits = 0; bits < 65536; bits++) {
        const rows = Array.from({ length: 4 }, (_, y) => Array.from({ length: 4 }, (_, x) =>
            bits & (1 << (y * 4 + x)) ? '#' : '.').join(''))
        check(rows)
    }
}, 30_000)

test('a taller fallback range shifts the ink, underline and strike of every scalar in a cluster', () => {
    const font = parse(Uint8Array.from(readFileSync(new URL('../../../static/fonts/ShantellSans.ttf', import.meta.url))).buffer)
    const text = 'בּ'
    // A two-scalar grapheme gets one mask and retains both decoration spans.
    const sample = (rangeHeight: number, h = 33) => {
        let attached = 0
        const node = { style: {}, append() {}, remove() { attached-- }, getBoundingClientRect: () => ({ top: 34 }) }
        const ownerDocument = {
            body: { appendChild() { attached++ } },
            createTextNode: () => ({}),
            createRange: () => ({ selectNodeContents() {}, getBoundingClientRect: () => ({ top: 8, height: rangeHeight }) }),
            createElement: (tag: string) => tag === 'span' ? node : { getContext: () => ({
                setTransform() {}, fillText() {},
                getImageData() {
                    const data = new Uint8ClampedArray(8 * 12 * 4)
                    data[3] = 255
                    return { data }
                },
            }) },
        }
        const probe = { canvas: { ownerDocument }, measureText: () => ({
            width: 4, fontBoundingBoxAscent: 25, fontBoundingBoxDescent: 7,
            actualBoundingBoxAscent: 4, actualBoundingBoxDescent: 0,
        }) } as unknown as CanvasRenderingContext2D
        const spans: MeasuredSpan[] = [...text].map((char, sourceIndex) => ({
            font, text: char, sourceIndex, x: 0, y: 2, w: 4, h, baseline: 27,
            decorations: { underline: true, strike: true },
        }))
        measureFallbackInk(probe, spans, text, 0, 1)
        expect(attached).toBe(0)
        const parts = textToGlyphParts(font, { text, fontSize: 24 }, { x: 0, y: 0 }, 'black', { nib: 'fineliner', spans })
        expect(parts).toHaveLength(1)
        const ink = parts[0]!.strokes
        expect(ink).toHaveLength(5)
        expect(ink[0]!.points[0]!.x).not.toBe(ink[0]!.points[1]!.x)
        return ink.map(s => s.points[0]!.y * RM_SCALE)
    }
    const original = sample(32, 32)
    expect(sample(34)).toEqual(original)
    for (const [i, y] of sample(33).entries()) expect(y).toBeCloseTo(original[i]! + 1, 6)
})
