import { glyphClusters, type MeasuredSpan } from '@weft/rm-ink'

type Run = { text: string; left: number; right: number; first: MeasuredSpan }
type Point = { x: number; y: number }
type Row = { left: number; right: number; path: Point[] }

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
        run.push({ text: segment, left, right, first: cells[0]! })
    }
    finish()
}

function draw(probe: CanvasRenderingContext2D, run: Run[], scale: number) {
    const text = run.map(r => r.text).join('')
    const rtl = run[0]!.left > run.at(-1)!.left
    if (rtl) run.reverse()
    const { first, left } = run[0]!
    const width = run.at(-1)!.right - left
    const baseline = first.baseline!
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
        mask.width = 1.12 / density
        let previous: Row[] = []
        // Join only overlapping adjacent spans. A connecting pen segment
        // cannot cross a hole or paint through a neighboring character.
        for (let row = 0; row < canvas.height; row++) {
            const y = baseline - ascent + (row + 0.5) / density
            const rows: Row[] = []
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
                const lo = left + (begin + 0.5) / density, hi = left + (x - 0.5) / density
                const k = previous.findIndex(r => r.right >= lo && r.left <= hi)
                const match = k < 0 ? undefined : previous.splice(k, 1)[0]
                const path = match?.path ?? []
                if (!match) mask.paths.push(path)
                else {
                    const last = path.at(-1)!
                    const pivot = Math.min(Math.min(hi, match.right), Math.max(lo, match.left, last.x))
                    if (last.x !== pivot) path.push({ x: pivot, y: last.y })
                    path.push({ x: pivot, y })
                }
                const reverse = (row & 1) !== 0
                path.push({ x: reverse ? hi : lo, y }, { x: reverse ? lo : hi, y })
                rows.push({ left: lo, right: hi, path })
            }
            previous = rows
        }
        col = end
    }
}
