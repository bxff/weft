import staged from './native-font-profile.generated.json'

type GlyphTable = Record<string, Record<string, number>>
export type NativeNotesRaster = {
    glyphIds?: true
    /** Explicit desktop test profile. Ordinary profiles reject missing shapes. */
    missingGlyphs?: 'stock-sdk-diagnostic-v1'
    weights?: Record<string, number>
    decorations?: true
    fontBase: string
    wasmUrl: string
    faces: string[]
}
// Vertical dimensions and advances in font design units. Descent is positive.
export type FaceMetrics = { unitsPerEm: number; ascent: number; descent: number; lineGap: number }
type NativeFontProfile = {
    // Optional ordered coverage for independent glyphs absent from the primary face.
    fallbackFaces?: Record<string, {
        primary: FaceMetrics
        faces: (FaceMetrics & { advances: Record<string, number> })[]
    }>
    geometryOnly?: true
    notesRaster?: NativeNotesRaster
    numberedMarkerBounds?: Record<string, { left: number; right: number }>
    advances: GlyphTable
    staticAdvances: GlyphTable
    kerning: GlyphTable
    latinKerning?: Record<string, {
        unitsPerEm: number
        left: Record<string, number>
        right: Record<string, number>
        values: number[][]
        /** Positive right overhang in whole ink units by em size and glyph. */
        overhang?: Record<number, Record<string, number>>
    }>
}

export const nativeFontProfile = staged as NativeFontProfile | null
export const usesNativeFontFaces = nativeFontProfile !== null && !nativeFontProfile.geometryOnly
export const PROFILE_SANS = 'RM Profile Sans'
export const PROFILE_SERIF = 'RM Profile Serif'
