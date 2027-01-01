// Exact byte comparison for the private append/roundtrip proofs. Common
// storage equality intentionally stays unchanged. The inputs are stable
// browser Uint8Array views, which can have arbitrary underlying offsets.
const WORD_THRESHOLD = 128

/** Compare complete bounded ranges, never hashes or numeric float values.
 * Offsets are relative to each view, not its backing buffer. */
export function exactByteRange(
    a: Uint8Array, aStart: number, b: Uint8Array, bStart: number, length: number,
): boolean {
    if (!Number.isSafeInteger(aStart) || !Number.isSafeInteger(bStart) || !Number.isSafeInteger(length) ||
        aStart < 0 || bStart < 0 || length < 0 ||
        aStart > a.length || bStart > b.length ||
        length > a.length - aStart || length > b.length - bStart) return false
    if (a === b && aStart === bStart) return true
    let i = 0
    // Nonstandard/cross-realm/shared buffers remain on the ordinary byte
    // path. No extra view construction is worthwhile for short fields.
    if (length >= WORD_THRESHOLD && a.buffer instanceof ArrayBuffer && b.buffer instanceof ArrayBuffer) {
        const aOffset = a.byteOffset + aStart, bOffset = b.byteOffset + bStart
        if ((aOffset & 3) === (bOffset & 3)) {
            const lead = (4 - (aOffset & 3)) & 3
            for (; i < lead; i++) if (a[aStart + i] !== b[bStart + i]) return false
            const words = Math.floor((length - i) / 4)
            // Both views begin on a word boundary. Host byte order is
            // immaterial: the same four bits-bytes form the same integer.
            const left = new Uint32Array(a.buffer, aOffset + i, words)
            const right = new Uint32Array(b.buffer, bOffset + i, words)
            for (let word = 0; word < words; word++) if (left[word] !== right[word]) return false
            i += words * 4
        } else {
            // Relative alignments differ; DataView supports exact
            // unaligned words without reading outside either view.
            const left = new DataView(a.buffer, aOffset, length)
            const right = new DataView(b.buffer, bOffset, length)
            for (; i + 4 <= length; i += 4) {
                if (left.getUint32(i, true) !== right.getUint32(i, true)) return false
            }
        }
    }
    // Each remainder byte counts, including the last partial word.
    for (; i < length; i++) if (a[aStart + i] !== b[bStart + i]) return false
    return true
}

/** Same identity/null/length semantics as the ordinary storage helper. */
export function exactBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    return exactByteRange(a, 0, b, 0, a.length)
}
