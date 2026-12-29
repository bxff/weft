// Compare placed native pen geometry with the browser's independent font
// rasterizer. The first-width replay models one stock PDF limitation. It
// is not an exported PDF or a capture of the physical Paper Pro.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { parse } from 'opentype.js'
import { Pen } from '@weft/rm-format'
import { extractContours, projectedLine, RM_SCALE, textToGlyphParts } from '@weft/rm-ink/pure'
import { compiledInk } from '@weft/rm-ink/paper-pro/compiled'
import { glyphPaths } from '../../../packages/rm-ink/src/glyph-path'

const fonts = resolve(import.meta.dir, '../static/fonts')
const render = compiledInk(new WebAssembly.Module(readFileSync(
    resolve(import.meta.dir, '../../../packages/rm-ink/native/ink.wasm'),
)))
const chars = Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33))
const sizes = [18, 24, 36, 44]
const frame = { width: 204, height: 176, x: 45, y: 128 }
const pixels = frame.width * frame.height
const em = 112
const browser = await chromium.launch()
const phrase = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. BO8A0 iji fi é! 2026'
function timings(bytes: Buffer, legacyScanlines: boolean) {
    const font = parse(Uint8Array.from(bytes).buffer)
    const project = () => textToGlyphParts(font, { text: phrase, fontSize: 24 },
        { x: 0, y: 0 }, 'black', { nib: 'fineliner', legacyScanlines })
    const start = performance.now()
    const parts = project()
    const cold = performance.now()
    for (let i = 0; i < 25; i++) project()
    return {
        strokes: parts.flatMap(p => p.strokes).length, coldMs: Math.round(cold - start),
        next25Ms: Math.round(performance.now() - cold),
    }
}
const score = () => ({ hit: 0, union: 0, worst: 1 })
const count = () => ({ strokes: 0, single: 0, points: 0, screen: score() })
const original = count(), compact = count()
const fixed = score(), shifted = score()
const overlap = (s: ReturnType<typeof score>) => s.hit / s.union
let cases = 0, outlines = 0, separate = 0

function compare(s: ReturnType<typeof score>, ink: Uint8ClampedArray, reference: Buffer, dx = 0) {
    let hit = 0, union = 0
    for (let i = 0; i < pixels; i++) {
        const actual = i % frame.width >= dx && ink[4 * (i - dx) + 1]! < 128
        if (actual && reference[i]) hit++
        if (actual || reference[i]) union++
    }
    assert(union > 0)
    s.hit += hit
    s.union += union
    s.worst = Math.min(s.worst, hit / union)
}

try {
    const page = await browser.newPage()
    for (const family of ['Draw', 'Sans', 'Mono', 'Serif']) {
        for (const style of ['', 'Bold', 'Italic', 'BoldItalic']) {
            const name = family + style
            const bytes = readFileSync(resolve(fonts,
                name === 'Draw' ? 'ShantellSans.ttf' : 'projection/WeftOverlay' + name + '.woff'))
            if (!style && process.argv.includes('--timing')) {
                console.log(name, JSON.stringify({ scanlines: timings(bytes, true), compact: timings(bytes, false) }))
            }
            const font = parse(Uint8Array.from(bytes).buffer)
            // Measure each symbol separately. Hinting and kerning of full
            // runs are exercised by the mounted label tests.
            const masks = await page.evaluate(async ({ name, data, frame, chars, em }) => {
                const face = new FontFace('WeftBench' + name, Uint8Array.from(atob(data), c => c.charCodeAt(0)))
                document.fonts.add(await face.load())
                const canvas = document.createElement('canvas')
                canvas.width = frame.width
                canvas.height = frame.height
                const ctx = canvas.getContext('2d', { willReadFrequently: true })!
                ctx.font = em + 'px "WeftBench' + name + '"'
                return chars.map(ch => {
                    ctx.clearRect(0, 0, frame.width, frame.height)
                    ctx.fillText(ch, frame.x, frame.y)
                    const { data } = ctx.getImageData(0, 0, frame.width, frame.height)
                    const mask = new Uint8Array(data.length / 4)
                    for (let i = 0; i < mask.length; i++) {
                        if (data[4 * i + 3]! < 128) continue
                        const col = i % frame.width
                        if (!col || col === frame.width - 1 || i < frame.width || i >= mask.length - frame.width)
                            throw Error('Clipped reference for ' + name + ' ' + ch)
                        mask[i] = 1
                    }
                    if (!mask.includes(1)) throw Error('Empty reference for ' + name + ' ' + ch)
                    return btoa(String.fromCharCode(...mask))
                })
            }, { name, data: bytes.toString('base64'), frame, chars, em })
            const before = compact.strokes
            for (const [i, text] of chars.entries()) {
                const reference = Buffer.from(masks[i]!, 'base64')
                for (const fontSize of sizes) {
                    cases++
                    const camera = { ...frame, scale: em * RM_SCALE / fontSize }
                    for (const result of [original, compact]) {
                        const parts = textToGlyphParts(font, { text, fontSize }, { x: 0, y: 0 }, 'black', {
                            nib: 'fineliner', legacyScanlines: result === original,
                            spans: [{ text, x: 0, y: 0, baseline: 0, w: 0, h: 0 }],
                        })
                        assert.equal(parts.length, 1)
                        const strokes = parts[0]!.strokes.map(s => ({
                            line: projectedLine(s, Pen.FINELINER_2), argb: 0xff000000,
                        }))
                        result.strokes += strokes.length
                        result.single += Number(strokes.length === 1)
                        for (const { line } of strokes) result.points += line.points.length
                        const screen = render(strokes, camera)!
                        compare(result.screen, screen, reference)
                        if (result === original) continue
                        compare(shifted, screen, reference, 12)
                        const uniform = strokes.map(({ line, argb }) => ({ argb, line: { ...line,
                            points: line.points.map(p => ({ ...p, width: line.points[0]!.width })),
                        } }))
                        compare(fixed, render(uniform, camera)!, reference)
                    }
                }
            }
            console.log(name, compact.strokes - before, 'strokes in', chars.length * sizes.length, 'cases')
            if (process.argv.includes('--outlines')) {
                const seen = new Set<number>()
                const cmap = font.tables.cmap as unknown as { glyphIndexMap: Record<string, number> }
                for (const [ch, index] of Object.entries(cmap.glyphIndexMap)) {
                    if (seen.has(index)) continue
                    seen.add(index)
                    const glyph = font.charToGlyph(String.fromCodePoint(Number(ch)))
                    const contours = extractContours(glyph.getPath(0, 0, 1000))
                    if (!contours.length) continue
                    const paths = glyphPaths(contours)
                    assert(paths?.length, name + ' ' + ch)
                    assert(paths.every(path => path.length > 1 && path.every(p => Number.isFinite(p.x + p.y + p.r) && p.r > 0)))
                    outlines++
                    if (paths.length > 1) separate++
                }
            }
        }
    }
} finally {
    await browser.close()
}

console.log(JSON.stringify({ cases, original, compact, fixed, shifted, outlines, separate, overlap: {
    original: overlap(original.screen), compact: overlap(compact.screen), fixed: overlap(fixed), shifted: overlap(shifted),
} }))
assert.equal(cases, 6016)
assert(compact.strokes < original.strokes / 3 && compact.points < original.points * 0.75)
assert(compact.single > 5300)
assert(overlap(compact.screen) > overlap(original.screen) && compact.screen.worst > 0.70)
assert(overlap(fixed) > overlap(original.screen))
assert(overlap(shifted) < 0.6)
