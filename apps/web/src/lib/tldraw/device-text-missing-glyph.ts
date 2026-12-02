import { garamondGlyph } from './device-script-fallbacks'
import { MISSING_ADVANCE_PER_THOUSAND, NATIVE_CMAP_RANGES } from './native-font-coverage'

export const SCRIPT_BOX_FONT = 'Weft Script Box'

// Qt 5.15 QFontEngine::scriptRequiresOpenType uses the Syriac–Sinhala
// interval in QChar::Script, plus Khmer and N’Ko. Only Devanagari in that
// set has a registered stock face.
export const REQUIRES_STOCK_SHAPING = /[\p{Script=Syriac}\p{Script=Thaana}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Nko}]/u
const SUPPRESS_BOX_MARKS = /^[\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Sinhala}]$/u
const INVISIBLE = /^[\p{Default_Ignorable_Code_Point}\p{Control}]$/u
const NONSPACING = /^\p{Nonspacing_Mark}$/u

export function hasNativeGlyph(code: number): boolean {
    let lo = 0
    let hi = NATIVE_CMAP_RANGES.length / 2
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (code < NATIVE_CMAP_RANGES[mid * 2]!) hi = mid
        else if (code > NATIVE_CMAP_RANGES[mid * 2 + 1]!) lo = mid + 1
        else return true
    }
    return false
}

export interface MissingGlyph {
    text: string
    family: string
    widthInk: number
    replacement: 'missing'
}

export function missingGlyph(text: string, emInk: number, weight: number, italic = false): MissingGlyph | undefined {
    if (text.length === 1 && text.charCodeAt(0) < 128) return undefined
    const scalars = Array.from(text.normalize('NFC')).filter(char => !INVISIBLE.test(char))
    if (!scalars.length || scalars.some(char => garamondGlyph(char, italic) || hasNativeGlyph(char.codePointAt(0)!))) return undefined
    const first = scalars[0]!
    if (REQUIRES_STOCK_SHAPING.test(first)) {
        const count = SUPPRESS_BOX_MARKS.test(first)
            ? scalars.filter(char => !NONSPACING.test(char)).length
            : scalars.length
        return { text: '\ufffd'.repeat(count), family: SCRIPT_BOX_FONT, widthInk: emInk * count, replacement: 'missing' }
    }
    const byWeight = MISSING_ADVANCE_PER_THOUSAND[emInk]!
    const faceWeight = byWeight[weight] === undefined ? 400 : weight
    const width = Math.floor(byWeight[faceWeight]! * emInk * 64 / 1000) / 64
    return { text: '\ufffd'.repeat(scalars.length), family: `Weft Missing ${emInk} ${faceWeight}`,
        widthInk: width * scalars.length, replacement: 'missing' }
}
