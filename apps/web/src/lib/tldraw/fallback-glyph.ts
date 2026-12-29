import { glyphClusters, type MeasuredSpan } from '@weft/rm-ink'
import { traceMask } from './fallback-paths'

type Run = { text: string; left: number; right: number; first: MeasuredSpan; cells: MeasuredSpan[] }

/** OpenType exposes the bundled face, while a browser also draws with its
 * fallback faces. Sample only runs whose outlines the bundled face lacks.
 * Keep whole words together so contextual forms and joins survive shaping. */
export function measureFallbackInk(
    probe: CanvasRenderingContext2D, spans: MeasuredSpan[], text: string, start: number, scale: number,
) {
    const face = spans[0]?.font
    if (!face?.charToGlyphIndex || /^[\x20-\x7e]*$/.test(text)) return
    const byIndex = new Map(spans.map(span => [span.sourceIndex, span]))
    let run: Run[] = []
    const finish = () => {
        if (run.length) draw(probe, run, scale)
        run = []
    }
    for (const segment of glyphClusters(text)) {
        const chars = [...segment]
        const first = start
        start += chars.length
        const composed = segment.normalize('NFC')
        if (/^\s+$/u.test(segment) || [...composed].length === 1 && face.charToGlyphIndex(composed)) {
            finish()
            continue
        }
        const cells = chars.flatMap((_, i) => byIndex.get(first + i) ?? [])
        if (!cells.length) continue
        const left = Math.min(...cells.map(cell => cell.x))
        const right = Math.max(...cells.map(cell => cell.x + cell.w))
        const previous = run.at(-1)
        if (previous && (previous.first.baseline !== cells[0]!.baseline || run.length >= 128 ||
            left > previous.right + 1 || right < previous.left - 1)) finish()
        for (const cell of cells) cell.fallback = { width: 0, paths: [] }
        run.push({ text: segment, left, right, first: cells[0]!, cells })
    }
    finish()
}

// Range boxes can expand to fit a fallback face, while Canvas still
// reports the ascent of the bundled Latin face. Measure a baseline on
// an isolated copy so a marker cannot split the visible text or affect
// its shaping and line breaks.
function baselineFor(probe: CanvasRenderingContext2D, text: string, first: MeasuredSpan, scale: number) {
    const fallback = first.baseline!
    const metrics = probe.measureText('Hg')
    if (!(first.h > (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent) * scale)) return fallback
    const doc = probe.canvas.ownerDocument
    const box = doc.createElement('span')
    box.style.cssText = 'position:fixed;visibility:hidden;left:0;top:0;white-space:pre;'
    box.style.font = probe.font
    box.dir = 'auto'
    const sample = doc.createTextNode(text)
    const marker = doc.createElement('span')
    marker.style.cssText = 'display:inline-block;width:0;height:0;overflow:hidden;vertical-align:baseline;'
    box.append(sample, marker)
    doc.body.appendChild(box)
    try {
        const range = doc.createRange()
        range.selectNodeContents(sample)
        const rect = range.getBoundingClientRect()
        if (Math.abs(rect.height * scale - first.h) > 0.01) return fallback
        const ascent = marker.getBoundingClientRect().top - rect.top
        return ascent > 0 && ascent <= rect.height ? first.y + ascent * scale : fallback
    } finally {
        box.remove()
    }
}

function draw(probe: CanvasRenderingContext2D, run: Run[], scale: number) {
    const text = run.map(r => r.text).join('')
    const rtl = run[0]!.left > run.at(-1)!.left
    if (rtl) run.reverse()
    const { first, left } = run[0]!
    const width = run.at(-1)!.right - left
    const baseline = baselineFor(probe, text, first, scale)
    // Decoration strokes use each source span's baseline, including the
    // remaining scalars of a grapheme whose ink belongs to its first span.
    for (const { cells } of run) for (const cell of cells) cell.baseline = baseline
    const metrics = probe.measureText(text)
    if (!(width > 0 && metrics.width > 0)) return
    // Bound the mask even for a label scaled to a full page. It is a
    // transient source for editable native ink, never a saved bitmap.
    const ascent = Math.ceil(metrics.actualBoundingBoxAscent * scale) + 1
    const height = ascent + Math.ceil(metrics.actualBoundingBoxDescent * scale) + 1
    const density = Math.min(2, 192 / height, 3072 / width)
    if (!(density > 0 && Number.isFinite(density))) return
    const canvas = probe.canvas.ownerDocument.createElement('canvas')
    canvas.width = Math.ceil(width * density)
    canvas.height = Math.ceil(height * density)
    const context = canvas.getContext('2d')
    if (!context) return
    context.direction = rtl ? 'rtl' : 'ltr'
    context.textAlign = 'left'
    context.font = probe.font
    context.setTransform(density * width / metrics.width, 0, 0, density * scale, 0, density * ascent)
    context.fillText(text, 0, 0)
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    let col = 0
    for (const [i, cell] of run.entries()) {
        const end = i === run.length - 1 ? canvas.width : Math.round((cell.right - left) * density)
        const mask = cell.first.fallback!
        mask.width = 1 / density
        const spans: [number, number][][] = []
        for (let row = 0; row < canvas.height; row++) {
            const runs: [number, number][] = []
            spans.push(runs)
            const filled = (x: number) => {
                if (x >= end) return false
                const offset = 4 * (row * canvas.width + x)
                return pixels[offset + 3]! >= 100 &&
                    pixels[offset]! + pixels[offset + 1]! + pixels[offset + 2]! < 705
            }
            for (let x = col; x < end;) {
                if (!filled(x)) { x++; continue }
                const begin = x
                while (filled(x)) x++
                runs.push([begin, x - 1])
            }
        }
        mask.paths = traceMask(spans).map(path => {
            const placed = path.map(p => ({
                x: left + (p.x + 0.5) / density, y: baseline - ascent + (p.y + 0.5) / density,
            }))
            if (placed.length !== 1) return placed
            // Two identical points have no native length. Keep the cap
            // centered inside this isolated pixel after wire rounding.
            const { x, y } = placed[0]!
            return [{ x: x - 0.01, y }, { x: x + 0.01, y }]
        })
        col = end
    }
}
