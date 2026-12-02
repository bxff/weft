import type { TextParagraph } from '@weft/rm-format'
import { metricsFor, penPositions } from './text-metrics'

// Both checkbox states use a 32-unit icon grid in the live editor and SVG.
export const CHECKBOX_SIZE_INK = 80 / 3
export const CHECKBOX_TOP_INK = 26 / 3

const square = 'M0 0H32V32H0Z'
const hollow = 'M3 3H29V29H13.5A10.5 10.5 0 0 1 3 18.5Z'

// Construct the tick from perpendicular 3-unit arms, rotated 45 degrees.
// The point at (13, 22) is the meeting of their centerlines.
function tickPoint(along: number, across: number) {
    const x = 13 + (along + across) * Math.SQRT1_2
    const y = 22 + (3 - along + across) * Math.SQRT1_2
    return `${x} ${y}`
}
const tick = `M${tickPoint(0, 0)}L${tickPoint(18, 0)}L${tickPoint(18, -3)}L${tickPoint(6, -3)}` +
    `A3 3 0 0 1 ${tickPoint(3, -6)}L${tickPoint(3, -9.5)}L${tickPoint(0, -9.5)}Z`

export function checkboxPath(checked: boolean) {
    return square + (checked ? tick : hollow)
}

function alphabeticLabel(number: number): string {
    let label = ''
    while (number > 0) {
        number--
        label = String.fromCharCode(97 + number % 26) + label
        number = Math.floor(number / 26)
    }
    return label
}

// Integer left side bearings of native body digits and lower-case letters at
// 32 ink units. The last glyph is always the period, whose right edge is 6
// on the same integer grid. These bounds place the label independently of
// the open font used to draw it.
function markerLeftBearing(first: string): number {
    if ('jtvwxy'.includes(first)) return 0
    return '6bhiklmnpru'.includes(first) ? 2 : 1
}

export function deviceListMarkers(paragraphs: readonly Pick<TextParagraph, 'style' | 'sizeCode' | 'indentLevel'>[]) {
    let decimal = 0
    let alpha = 0
    return paragraphs.map(({ style, sizeCode, indentLevel }) => {
        const m = metricsFor(style, sizeCode, indentLevel)
        if (m.marker?.glyph !== '#') {
            decimal = 0
            alpha = 0
            return m.marker && { text: m.marker.glyph, x: m.marker.xInk }
        }
        if (style === 10) alpha = 0
        const text = (style === 10 ? String(++decimal) : alphabeticLabel(++alpha)) + '.'
        const { xs } = penPositions(text, m)
        const inkWidth = Math.ceil(xs.at(-1)! + 6) - markerLeftBearing(text[0]!)
        return { text, x: m.indentInk - 18 - inkWidth }
    })
}
