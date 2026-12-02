import garamondData from './garamond-terminal-bearings.json'
import primaryData from './primary-terminal-bearings.json'
import fallbackData from './fallback-terminal-bearings.json'

type PrimaryProfile = readonly [minimum: number, reserves: Readonly<Record<string, number>>]
const primary = primaryData as unknown as Readonly<Record<string, PrimaryProfile>>
const fallback = fallbackData as {
    profiles: Readonly<Record<string, Readonly<Record<string, number>>>>
    data: readonly string[]
}

const garamond: Readonly<Record<string, Readonly<Record<string, number>>>> = garamondData
export function garamondGlyphReserve(fontKey: string, unit: string): number {
    return garamond[fontKey]?.[unit] ?? 0
}

export function minimumRightBearingMagnitude(fontKey: string): number {
    return Math.trunc((primary[fontKey]?.[0] ?? 0) * 64) / 64
}

export function primaryGlyphReserve(fontKey: string, unit: string): number {
    return primary[fontKey]?.[1][unit] ?? 0
}

// The font compiler chooses the shorter encoding for each numeric profile.
// Decode only the styles and font families the open notebook actually uses.
const decoded = new Map<number, Uint8Array>()
function reservesFor(index: number): Uint8Array {
    const cached = decoded.get(index)
    if (cached) return cached
    const profile = fallback.data[index]!
    const bytes = Uint8Array.from(atob(profile.slice(1)), char => char.charCodeAt(0))
    let reserves = bytes
    if (profile[0] === 'r') {
        let cursor = 0
        let glyph = 0
        const runs: { end: number; value: number }[] = []
        while (cursor < bytes.length) {
            let length = 0, shift = 0
            let part: number
            do {
                part = bytes[cursor++]!
                length += (part & 127) * 2 ** shift
                shift += 7
            } while (part & 128)
            glyph += length
            runs.push({ end: glyph, value: bytes[cursor++]! })
        }
        reserves = new Uint8Array(glyph)
        let from = 0
        for (const { end, value } of runs) {
            reserves.fill(value, from, end)
            from = end
        }
    }
    decoded.set(index, reserves)
    return reserves
}

export function fallbackGlyphReserve(family: string, em: number, bold: boolean, italic: boolean, gid: number, actualWeight?: number): number {
    const source = family === 'Inherited' ? 'Devanagari' : family
    const weight = actualWeight ?? (bold ? (em === 36 ? 800 : 700) : (em === 36 ? 500 : em === 64 && italic ? 300 : 400))
    const index = fallback.profiles[source]?.[`${em}/${weight}/${italic ? 1 : 0}`]
    return index === undefined ? 0 : reservesFor(index)[gid] ?? 0
}
