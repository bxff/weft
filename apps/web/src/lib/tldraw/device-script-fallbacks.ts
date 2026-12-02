import { GARAMOND_ITALIC_GROUPS, GARAMOND_REGULAR_GROUPS } from './open-garamond-widths'
import { CJK_RANGES } from './open-cjk-widths'
import { LAOLOOPED_GROUPS } from './open-laolooped-widths'
import { MONO_GROUPS } from './open-mono-widths'
import { THAILOOPED_GROUPS } from './open-thailooped-widths'

export type DeviceScriptFace = 'Korean' | 'Chinese' | 'ThaiLooped' | 'LaoLooped' | 'Mono' | 'Garamond'

/** Unrounded hhea extents of the corresponding pinned Noto source. */
export const DEVICE_SCRIPT_EXTENTS = {
    Korean: { ascent: 1.16, descent: 0.288 },
    Chinese: { ascent: 1.16, descent: 0.288 },
    LaoLooped: { ascent: 1.25, descent: 0.35 },
    ThaiLooped: { ascent: 1.25, descent: 0.35 },
    Garamond: { ascent: 1.007, descent: 0.298 },
    Mono: { ascent: 1.069, descent: 0.293 },
} as const

interface ScriptGlyph {
    face: DeviceScriptFace
    widths: readonly number[]
}

const glyphs = new Map<string, ScriptGlyph>()
function register(face: DeviceScriptFace, groups: typeof MONO_GROUPS, target = glyphs) {
    for (const [light, regular, medium, bold, extraBold, chars] of groups) {
        const info = { face, widths: [light, regular, medium, bold, extraBold] }
        for (const char of chars) target.set(char, info)
    }
}
// These last-choice symbols have different coverage and widths in the
// upright and italic source faces. Both forms carry real drawing outlines.
const garamondUpright = new Map<string, ScriptGlyph>()
const garamondItalic = new Map<string, ScriptGlyph>()
register('Garamond', GARAMOND_REGULAR_GROUPS, garamondUpright)
register('Garamond', GARAMOND_ITALIC_GROUPS, garamondItalic)
export function garamondGlyph(ch: string, italic = false) {
    return (italic ? garamondItalic : garamondUpright).get(ch)
}
register('Mono', MONO_GROUPS)
register('LaoLooped', LAOLOOPED_GROUPS)
register('ThaiLooped', THAILOOPED_GROUPS)
for (const [start, end, width, face] of CJK_RANGES) {
    const info = { face, widths: [width, width, width, width, width] }
    for (let code = start; code <= end; code++) glyphs.set(String.fromCodePoint(code), info)
}

/** The primary and generic Noto faces get first choice. Default emoji squares
 * have a dedicated native emoji route. Keep their explicit text variants
 * eligible for the symbol face. */
export function deviceScriptGlyph(ch: string, italic = false) {
    if (ch === '◽\ufe0e' || ch === '◾\ufe0e') return glyphs.get(ch[0]!)
    if (ch === '◽' || ch === '◾') return undefined
    return italic ? garamondItalic.get(ch) ?? glyphs.get(ch) : glyphs.get(ch) ?? garamondUpright.get(ch)
}
