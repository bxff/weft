import type { TextParagraph } from '@weft/rm-format'
import { metricsFor, penPositions } from './text-metrics'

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
