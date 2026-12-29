import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parse, type Font } from 'opentype.js'
import { glyphPaths } from '../src/glyph-path'
import { RM_SCALE } from '../src/pen'
import { extractContours, textToGlyphParts } from '../src/text'

function face(name: string) {
    const file = name === 'Draw' ? 'ShantellSans.ttf' : 'projection/WeftOverlay' + name + '.woff'
    return parse(Uint8Array.from(readFileSync(import.meta.dir + '/../../../apps/web/static/fonts/' + file)).buffer)
}
const draw = face('Draw'), sans = face('Sans'), mono = face('Mono'), serif = face('Serif')

function letters(font: Font, text: string, fontSize = 24, x = 0, y = 0, rotation = 0) {
    return textToGlyphParts(font, { text, fontSize }, { x, y, rotation }, 'blue', { nib: 'fineliner' })
}

test('each connected letter has one path through its stems, even with holes', () => {
    for (const font of [draw, sans, mono, serif]) for (const size of [18, 24, 36, 44]) {
        const parts = letters(font, 'BO8Ai', size)
        expect(parts.map(p => p.strokes.length)).toEqual([1, 1, 1, 1, 2])
        expect(parts.map(p => p.partKey)).toEqual(['glyph:0', 'glyph:1', 'glyph:2', 'glyph:3', 'glyph:4'])
        for (const { strokes } of parts) for (const { points, color } of strokes) {
            expect(color).toBe('blue')
            expect(points.length).toBeGreaterThan(1)
            expect(points.every(p => Number.isFinite(p.x + p.y) && p.width > 0 && p.width <= 65535)).toBe(true)
        }
    }
})

const rect = (x: number, y: number, w: number, h: number) =>
    [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]

test('the route around a hole stays on ink and never hops to a separate island', () => {
    const paths = glyphPaths([rect(0, 0, 700, 900), rect(180, 200, 340, 500).reverse(), rect(800, 0, 100, 300)])!
    expect(paths).toHaveLength(2)
    const hits: number[] = []
    for (const path of paths) {
        let sides = 0
        for (const [i, b] of path.entries()) {
            const a = path[Math.max(0, i - 1)]!
            for (let j = 0; j <= 100; j++) {
                const x = a.x + (b.x - a.x) * j / 100
                const y = a.y + (b.y - a.y) * j / 100
                const r = a.r + (b.r - a.r) * j / 100
                // A thin (5/1000 em) error allowance for path reduction.
                const hole = Math.hypot(Math.max(180 - x, 0, x - 520), Math.max(200 - y, 0, y - 700))
                if (hole < r - 5 || (x + r > 705 && x - r < 795)) throw Error('Pen crossed white space')
                for (const [k, p] of [[90, 450], [610, 450], [350, 100], [350, 800], [850, 150]].entries()) {
                    if (Math.hypot(x - p[0]!, y - p[1]!) < r) sides |= 1 << k
                }
            }
        }
        hits.push(sides)
    }
    expect(hits.sort((a, b) => a - b)).toEqual([15, 16])
})

test('small counters, overlapping accents and isolated dots retain their components', () => {
    for (const [font, ch, count] of [[draw, '£', 1], [draw, 'Ç', 2], [serif, 'Ҽ', 1], [mono, '░', 42]] as const) {
        const paths = glyphPaths(extractContours(font.charToGlyph(ch).getPath(0, 0, 1000)))
        expect(paths?.length).toBe(count)
    }
    const cluster = letters(sans, 'e\u0301!')
    expect(cluster[0]!.sourceLength).toBe(2)
    expect(cluster[0]!.strokes).toEqual(letters(sans, 'é')[0]!.strokes)
    expect(cluster[1]!.partKey).toBe('glyph:2')
})

test('variable widths follow a tight corner between two broad spans', () => {
    const sample = face('DrawBoldItalic')
    const outline = extractContours(sample.charToGlyph('8').getPath(0, 0, 1000))
    const path = glyphPaths(outline)![0]!
    // Measure the actual pen clearance at the tight left turn. Connecting
    // both large discs at their original widths overran this by 49 units.
    const notch = outline.flat().find(p => p.x === 566 && p.y === -622)!
    let clearance = Infinity
    for (const [i, b] of path.entries()) {
        const a = path[Math.max(0, i - 1)]!
        for (let j = 0; j <= 40; j++) {
            const t = j / 40
            const x = a.x + t * (b.x - a.x), y = a.y + t * (b.y - a.y)
            clearance = Math.min(clearance, Math.hypot(notch.x - x, notch.y - y) - a.r - t * (b.r - a.r))
        }
    }
    expect(clearance).toBeGreaterThan(-6)
    expect(clearance).toBeLessThan(6)
})

test('cached outlines are independent of position, rotation, previous results and eviction', () => {
    const first = letters(sans, 'B')[0]!
    const edited = letters(sans, 'BO')[0]!
    expect(edited).toEqual(first)
    edited.strokes[0]!.points[0]!.x = 9e6
    const rotated = letters(sans, 'B', 24, 150, 90, Math.PI / 2)[0]!
    for (const [i, p] of first.strokes[0]!.points.entries()) {
        const q = rotated.strokes[0]!.points[i]!
        expect(q.x).toBeCloseTo(150 / RM_SCALE - p.y, 7)
        expect(q.y).toBeCloseTo(90 / RM_SCALE + p.x, 7)
        expect(q.width).toEqual(p.width)
    }
    const alphabet = Array.from({ length: 1024 }, (_, i) => String.fromCodePoint(i + 96))
        .filter(ch => sans.charToGlyphIndex(ch)).slice(0, 300)
    expect(new Set(alphabet.map(ch => sans.charToGlyphIndex(ch))).size).toBeGreaterThan(256)
    letters(sans, alphabet.join(''))
    expect(letters(sans, 'B')[0]).toEqual(first)
})

test('invalid or excessively large constraints are rejected as a whole', () => {
    const p = rect(0, 0, 100, 100)
    for (const input of [[], [[]], [p.slice(0, 2)], [[p[0]!, p[2]!, p[1]!, p[3]!]],
        [rect(0, 0, 1e9, 1e9)], [p, rect(NaN, 0, 30, 40)], [p, rect(Infinity, 0, 10, 10)]]) {
        expect(glyphPaths(input)).toBeUndefined()
    }
})

test('legacy marker geometry is independent of the Fineliner revision', () => {
    const layout = { text: 'O!8b', fontSize: 24 }, pose = { x: 0, y: 0 }
    const ink = textToGlyphParts(draw, layout, pose, 'blue')
    expect(textToGlyphParts(draw, layout, pose, 'blue', { nib: 'marker', legacyScanlines: true })).toEqual(ink)
    const old = textToGlyphParts(draw, layout, pose, 'blue', { nib: 'fineliner', legacyScanlines: true })
    expect(old.flatMap(p => p.strokes).length).toBeGreaterThan(5)
    expect(letters(draw, layout.text).flatMap(p => p.strokes)).toHaveLength(5)
})
