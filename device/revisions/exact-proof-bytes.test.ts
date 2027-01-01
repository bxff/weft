import { expect, test } from 'bun:test'
import { exactBytes, exactByteRange } from './exact-proof-bytes'

function reference(a: Uint8Array, from: number, b: Uint8Array, at: number, length: number): boolean {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(at) || !Number.isSafeInteger(length) ||
        from < 0 || at < 0 || length < 0 || from > a.length || at > b.length ||
        length > a.length - from || length > b.length - at) return false
    for (let i = 0; i < length; i++) if (a[from + i] !== b[at + i]) return false
    return true
}

let state = 0x5a17c0de
function random() {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
}

test('exact integer word comparisons match reference across arbitrary view and range alignments', () => {
    for (let trial = 0; trial < 3000; trial++) {
        const length = trial % 5 === 0 ? trial % 132 : 128 + random() % 1031
        const aOffset = random() % 16, bOffset = random() % 16
        const from = random() % 8, at = random() % 8
        const a = new Uint8Array(length + from + 32 + aOffset).subarray(aOffset)
        const b = new Uint8Array(length + at + 32 + bOffset).subarray(bOffset)
        for (let i = 0; i < length; i++) a[from + i] = random() & 255
        b.set(a.subarray(from, from + length), at)
        expect(exactByteRange(a, from, b, at, length)).toBe(reference(a, from, b, at, length))
        if (length) {
            const mismatch = trial % 4 === 0 ? length - 1 : random() % length
            b[at + mismatch] = b[at + mismatch]! ^ (1 << (trial % 8))
            expect(exactByteRange(a, from, b, at, length)).toBe(reference(a, from, b, at, length))
        }
    }
})

test('every word lane, alignment peel and partial tail byte is exact', () => {
    for (const length of [127, 128, 129, 130, 131, 132, 255, 256, 257]) {
        for (let from = 0; from < 4; from++) for (let at = 0; at < 4; at++) {
            const a = new Uint8Array(length + from)
            const b = new Uint8Array(length + at)
            a.fill(17); b.fill(17)
            expect(exactByteRange(a, from, b, at, length)).toBe(true)
            for (let i = 0; i < length; i++) {
                b[at + i] = 21
                expect(exactByteRange(a, from, b, at, length)).toBe(false)
                b[at + i] = 17
            }
        }
    }
})

test('view bounds, overlapping views, null/identity and empty ranges', () => {
    const backing = new Uint8Array(600).fill(7)
    const a = backing.subarray(1, 501), b = backing.subarray(2, 502)
    expect(exactByteRange(a, 0, b, 0, 500)).toBe(true)
    backing[500] = 0
    expect(exactByteRange(a, 0, b, 0, 500)).toBe(false)
    expect(exactByteRange(a, 0, b, 0, 499)).toBe(false)
    expect(exactByteRange(a, 0, a, 0, 500)).toBe(true)
    expect(exactByteRange(a, a.length, b, b.length, 0)).toBe(true)
    for (const invalid of [-1, 0.1, NaN, Infinity, 501]) {
        expect(exactByteRange(a, invalid, b, 0, 0)).toBe(false)
        expect(exactByteRange(a, 0, b, invalid, 0)).toBe(false)
        expect(exactByteRange(a, 0, b, 0, invalid)).toBe(false)
    }
    expect(exactByteRange(a, 1, b, 0, 500)).toBe(false)
    expect(exactByteRange(a, 0, b, 1, 500)).toBe(false)
    expect(exactBytes(null, null)).toBe(true)
    expect(exactBytes(a, null)).toBe(false)
    expect(exactBytes(a, a)).toBe(true)
    expect(exactBytes(a, b.subarray(0, 499))).toBe(false)
    expect(exactBytes(new Uint8Array(), new Uint8Array())).toBe(true)
})

test('large native/overlay proofs and floating-point bit patterns remain exact', () => {
    for (const offset of [0, 1, 2, 3]) {
        const a = new Uint8Array(2 << 20), b = new Uint8Array(a.length + offset + 1).subarray(offset)
        for (let i = 0; i < a.length; i += 53) a[i] = random() & 255
        b.set(a)
        const view = new DataView(a.buffer)
        const other = new DataView(b.buffer, b.byteOffset)
        // Distinct NaN payloads and signed zero must not compare as floats.
        view.setUint32(12, 0x7fc00001, true)
        other.setUint32(12, 0x7fc00002, true)
        expect(exactByteRange(a, 0, b, 0, a.length)).toBe(false)
        other.setUint32(12, 0x7fc00001, true)
        view.setUint32(16, 0, true)
        other.setUint32(16, 0x80000000, true)
        expect(exactByteRange(a, 0, b, 0, a.length)).toBe(false)
        other.setUint32(16, 0, true)
        expect(exactBytes(a, b.subarray(0, a.length))).toBe(true)
        b[a.length - 1] = b[a.length - 1]! ^ 1
        expect(exactByteRange(a, 0, b, 0, a.length)).toBe(false)
    }
})
