// Shared synthetic geometry; no relay, account or user data. Coordinates use the native float32 wire precision.
import { crdtId, PaperProPen, Pen, PenColor, type Line } from '../../../packages/rm-format/src'

export type FixtureStyle = 'notes' | 'overdraw'
export type FixturePens = 'mixed' | 'grain'
export const pageMarker = { x: -160, y: 910, step: 26, length: 138, bits: 12 }

export function notebookInkLines(page: number, count: number, points: number, style: FixtureStyle, profile: FixturePens) {
    const pens = [Pen.PENCIL_2, Pen.MARKER_2, Pen.BALLPOINT_2, Pen.HIGHLIGHTER_2]
    let state = (0x90eb + page) >>> 0
    const rand = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32
    const lines: Line[] = []
    // For ordinary notes, positions form lines, paragraphs and a gutter.
    // Dense notes allocate one thin, character-sized stroke per cell rather
    // than repeatedly painting black over the same viewport.
    const columns = Math.max(24, Math.ceil(Math.sqrt(count * 0.8)))
    const rows = Math.ceil(count / columns)
    for (let i = 0; i < count; i++) {
        let x: number, y: number, angle: number, length: number, tool: Pen, color: PenColor, width: number
        if (style === 'overdraw') {
            x = -780 + rand() * 1560
            y = 80 + rand() * 1870
            angle = rand() * Math.PI * 2
            length = points * 1.6
            tool = pens[i % pens.length]!
            color = tool === Pen.HIGHLIGHTER_2 ? PenColor.YELLOW : PenColor.BLACK
            width = 18
        } else {
            const c = i % columns, line = Math.floor(i / columns)
            const section = Math.floor(line / 8)
            const cell = 1400 / (columns + Math.ceil(columns / 7) * 0.5)
            const lineSpace = Math.min(68, 1780 / (rows + Math.ceil(rows / 8) * 0.55))
            x = -695 + (c + Math.floor(c / 7) * 0.5) * cell + (rand() - 0.5) * cell * 0.20
            y = 470 - Math.min(rows * lineSpace / 2, 280) + (line + section * 0.55) * lineSpace + (rand() - 0.5) * lineSpace * 0.18
            angle = -0.85 + rand() * 1.7
            length = Math.min(cell * (0.50 + rand() * 0.37), 26)
            tool = [Pen.FINELINER_2, Pen.BALLPOINT_2, Pen.PENCIL_2][i % 3]!
            color = PenColor.BLACK
            if (y >= pageMarker.y - 26 && y < pageMarker.y + pageMarker.length + 26) y += pageMarker.length + 52
            width = 6
        }
        if (profile === 'grain') { tool = PaperProPen.PENCIL_2; color = PenColor.BLACK }
        const dx = Math.cos(angle), dy = Math.sin(angle)
        lines.push({
            kind: 'line', tool, color,
            thicknessScale: 1, startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
            points: Array.from({ length: points }, (_, j) => {
                const t = j / (points - 1)
                const bend = Math.sin(t * Math.PI * 1.5) * (style === 'overdraw' ? 4 : length * 0.31)
                return {
                    x: Math.fround(x + t * length * dx + bend * dy),
                    y: Math.fround(y + t * length * dy - bend * dx),
                    speed: 20 + (i + j) % 54, direction: (i + j) % 255,
                    pressure: 30 + (i + 5 * j) % 190, width: width + (i + j) % 5,
                }
            }),
        })
    }
    // Keep an identifiable page signature near the middle even on sparse pages.
    for (let bit = 0; bit < pageMarker.bits; bit++) {
        if (((page + 1) >>> bit & 1) === 0) continue
        lines.push({
            kind: 'line', tool: profile === 'grain' ? PaperProPen.PENCIL_2 : Pen.MARKER_2, color: PenColor.BLUE,
            thicknessScale: 1, startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
            points: Array.from({ length: 24 }, (_, j) => ({
                x: pageMarker.x + bit * pageMarker.step, y: pageMarker.y + j * pageMarker.length / 23, speed: 22, direction: 0, pressure: 180, width: 38,
            })),
        })
    }
    return lines
}
