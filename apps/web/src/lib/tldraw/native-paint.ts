import { DEFAULT_THEME, getColorValue, type TLShape } from 'tldraw'
import { Pen } from '@weft/rm-format'
import type { GlyphPart, InkStroke } from '@weft/rm-ink'

// TldrawApp uses the light editor. Target its sRGB appearance on the page,
// independent of a PDF's dimensions or the model that last opened the book.
const colors = DEFAULT_THEME.colors.light
const rgb = (hex: string, alpha = 1) => {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) throw Error('Unsupported editor color ' + hex)
    return Math.round(255 * alpha) * 0x1000000 + Number.parseInt(hex.slice(1), 16)
}

export const paperColor = rgb(colors.solid)
export const inlineHighlight = rgb('#fddd00') // .tl-rich-text mark
const linkColor = rgb('#3182ed') // --tl-color-primary: hsl(214, 84%, 56%)

export function strokeColor(color: string): number {
    return rgb(getColorValue(colors, color, 'solid'))
}

export function highlightColor(color: string): number {
    // The SDK paints two paths on blank paper, below and above shapes.
    // A native highlight is one darkening stroke, with no separate overlay.
    return rgb(getColorValue(colors, color, 'highlightSrgb'), 1 - (1 - 0.82) * (1 - 0.35))
}

export function fillColor(color: string, fill: string): number {
    switch (fill) {
        case 'semi': return paperColor
        case 'solid': return rgb(getColorValue(colors, color, 'semi'))
        case 'fill': return rgb(getColorValue(colors, color, 'fill'))
        case 'lined-fill': return rgb(getColorValue(colors, color, 'linedFill'))
        case 'pattern': return rgb(getColorValue(colors, color, 'pattern'))
        case 'note': return rgb(getColorValue(colors, color, 'noteFill'))
        default: throw Error('Unsupported editor fill ' + fill)
    }
}

export function flatInk(color: string, argb = strokeColor(color)): Pick<InkStroke, 'color' | 'argb' | 'pen'> {
    return { color, argb, pen: Pen.FINELINER_2 }
}

export function paintLabel(shape: TLShape, parts: GlyphPart[]) {
    for (const part of parts) for (const stroke of part.strokes) {
        if (stroke.pen === Pen.HIGHLIGHTER_2) continue
        const { color } = stroke
        stroke.pen = Pen.FINELINER_2
        stroke.argb = color === 'link' ? linkColor
            : shape.type !== 'note' ? strokeColor(color)
              : color === 'black' ? rgb(getColorValue(colors, shape.props.color, 'noteText'))
                : rgb(getColorValue(colors, color, 'fill'))
    }
}
