import staged from './native-font-profile.generated.json'

type GlyphTable = Record<string, Record<string, number>>
export type NativeNotesRaster = {
    fontBase: string
    wasmUrl: string
    faces: string[]
}
type NativeFontProfile = {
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
    }>
}

export const nativeFontProfile = staged as NativeFontProfile | null
export const usesNativeFontFaces = nativeFontProfile !== null && !nativeFontProfile.geometryOnly
export const PROFILE_SANS = 'RM Profile Sans'
export const PROFILE_SERIF = 'RM Profile Serif'
