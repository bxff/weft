import { expect, test } from 'bun:test'
import { notesGlyph } from './native-notes-text'

test('a shaped letter or supported ligature keeps its recorded bitmap position', () => {
    expect(notesGlyph('fi', false)).toBe('ﬁ')
    expect(notesGlyph('fl', false)).toBe('ﬂ')
    for (const serif of [false, true]) {
        expect(notesGlyph('é', serif)).toBe('é')
        expect(notesGlyph('e\u0301', serif)).toBe('é')
        expect(notesGlyph('f', serif)).toBe('f')
    }
})

test('clusters without a verified character map stay on the text fallback', () => {
    for (const cluster of ['fi', 'fl']) expect(notesGlyph(cluster, true)).toBeUndefined()
    for (const cluster of ['ffi', 'ab', '東', 'ع', '👩‍💻', '\t', '\u00ad']) {
        expect(notesGlyph(cluster, false)).toBeUndefined()
    }
})
