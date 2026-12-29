import { type buildSvgLines, checkboxBounds, checkmarkPath, EMPTY_CHECKBOX_PATH,
    STRIKE_RISE_INK, STRIKE_WIDTH_INK } from './device-text-svg'
import { MARKER_BASELINE_DROP_INK } from './text-metrics'

// The cover and public PDF surface share the editor's measured lines.
export function paintTextRows(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    lines: ReturnType<typeof buildSvgLines>, x: number, y: number) {
    ctx.save()
    ctx.translate(x, y)
    ctx.fillStyle = ctx.strokeStyle = '#000'
    for (const line of lines) {
        const { y, family, emInk, marker, checkbox, strike } = line
        if (marker) {
            ctx.font = emInk + 'px ' + family
            ctx.fillText(marker.text, marker.x, y + MARKER_BASELINE_DROP_INK)
        }
        if (checkbox) {
            const { top, size } = checkboxBounds(line)
            ctx.save()
            if (checkbox.checked) {
                ctx.fillRect(checkbox.x, top, size, size)
                ctx.strokeStyle = '#fff'
                ctx.lineWidth = 2.5
                ctx.lineJoin = ctx.lineCap = 'round'
                ctx.stroke(new Path2D(checkmarkPath(checkbox.x, top, size)))
            } else {
                ctx.translate(checkbox.x, top)
                ctx.scale(size / 64, size / 64)
                ctx.fill(new Path2D(EMPTY_CHECKBOX_PATH), 'evenodd')
            }
            ctx.restore()
        }
        for (const run of line.runs) {
            ctx.font = (run.italic ? 'italic ' : '') + (run.bold ? 700 : line.weight) + ' ' + emInk + 'px ' + family
            if (run.xs.length === 1) ctx.fillText(run.text, run.xs[0]!, y)
            else {
                const chars = Array.from(run.text)
                run.xs.forEach((x, i) => ctx.fillText(chars[i]!, x, y))
            }
        }
        if (strike) ctx.fillRect(strike.x0, y - STRIKE_RISE_INK - STRIKE_WIDTH_INK / 2,
            strike.x1 - strike.x0, STRIKE_WIDTH_INK)
    }
    ctx.restore()
}
