// Paragraph property 3 also selects the marker. In particular a stock
// resave can turn style 9 into style 9 plus 0x111 (checked at depth 1).
// The raw property stays intact in the codec and in the undo snapshot.
const TASK = 0x10, NUMBERED = 0x20, CHECKED = 0x100
export const MAX_LIST_DEPTH = 0xf

export function nativeList(style: number, property?: number) {
    let code = property
    if (code === undefined) {
        switch (style) {
            case 4: case 5: code = style - 4; break
            case 6: case 7: case 8: case 9:
                code = TASK | (style >= 8 ? 1 : 0) | (style % 2 ? CHECKED : 0)
                break
            case 10: case 11: code = NUMBERED | (style - 10); break
            default: return
        }
    }
    const depth = code & MAX_LIST_DEPTH
    const family = code & 0xf0
    const type = family === TASK ? 'taskList' : family === NUMBERED ? 'orderedList' : 'bulletList'
    return { type, depth, checked: family === TASK && !!(code & CHECKED) } as const
}

/** Use legacy codes for simple rows. Preserve higher flags on native
 * list edits. Never allow an out-of-range depth to become a different
 * list type (16 would be a checkbox). */
export function nativeListProperty(style: number, depth?: number, previous?: number) {
    if (depth === undefined) return
    if (!Number.isInteger(depth) || depth < 0 || depth > MAX_LIST_DEPTH) throw RangeError('Invalid native list depth')
    const flags = (previous ?? 0) & ~0x1ff
    if (depth < 2 && !flags) return
    const marker = style === 10 || style === 11 ? NUMBERED
        : style === 6 || style === 8 ? TASK : style === 7 || style === 9 ? TASK | CHECKED : 0
    return (flags | marker | depth) >>> 0
}

function letters(n: number) {
    let text = ''
    for (; n > 0; n = Math.floor((n - 1) / 26)) text = String.fromCharCode(97 + (n - 1) % 26) + text
    return text
}

const roman = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
] as const
function numeral(n: number) {
    let text = ''
    for (const [unit, symbol] of roman) {
        text += symbol.repeat(Math.floor(n / unit))
        n %= unit
    }
    return text
}

/** The stock app keeps a counter per depth across consecutive numbered
 * rows. Returning to a parent resets its descendants. */
export function nativeListMarker(counters: number[], glyph?: string, depth = 0): string | undefined {
    if (glyph !== '#') {
        counters.length = 0
        return glyph
    }
    counters.length = depth + 1
    const n = counters[depth] = (counters[depth] ?? 0) + 1
    return (depth % 3 === 1 ? letters(n) : depth % 3 === 2 ? numeral(n) : n) + '.'
}
