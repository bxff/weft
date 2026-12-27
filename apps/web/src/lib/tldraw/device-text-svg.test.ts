import { describe, expect, test } from 'bun:test'
import {
    crdtId,
    createRootText,
    encodeStyleExtra,
    insertText,
    linearizeRootText,
    RmDocument,
    setParagraphStyle,
} from '@weft/rm-format'
import { paragraphsToRichText, richTextToLines } from './device-text-richtext'
import { buildSvgLines } from './device-text-svg'

describe('native imported indentation before editing', () => {
    const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
    test('size, then explicit depth, then legacy style determine list geometry', () => {
        // Paper Pro 3.29.1.0 gave the same three bullet positions for
        // all 12 legacy codes, including 7 (checked) and 10 (numbered).
        for (let style = 0; style <= 11; style++) for (const depth of [0, 1, 2]) {
            const p = { style, indentLevel: depth, startId: crdtId(0, 0), spans: [{ text: 'A', bold: false, italic: false }] }
            const rich = paragraphsToRichText([p])
            expect(richTextToLines(rich)[0]).toMatchObject({
                kind: depth === 0 ? 'bullet' : 'bullet2', listDepth: depth, deviceStyle: 1,
            })
            const row = buildSvgLines(rich, 936)[0]!
            expect(row.marker).toMatchObject({ text: ['•', '◦', '-'][depth], x: 24 + 48 * depth })
            expect(row.runs[0]!.xs).toEqual([52 + 48 * depth])
            expect(row.emInk).toBe(32)
            expect(row.checkbox).toBeUndefined()
            for (const sizeCode of [1, 2, 3]) {
                const heading = buildSvgLines(paragraphsToRichText([{ ...p, sizeCode }]), 936)[0]!
                expect(heading.marker).toBeUndefined()
                expect(heading.checkbox).toBeUndefined()
                expect(heading.runs[0]!.xs).toEqual([4])
                expect(heading.emInk).toBe([0, 64, 36, 46][sizeCode])
            }
        }
    })

    const expected = [
        { depth: 1, glyphX: 100, markerX: 72, marker: '◦' },
        { depth: 2, glyphX: 148, markerX: 120, marker: '-' },
        { depth: 3, glyphX: 196, markerX: 168, marker: '•' },
        { depth: 4, glyphX: 244, markerX: 216, marker: '•' },
    ]

    for (const precedingBullet of [false, true]) {
        for (const { depth, glyphX, markerX, marker } of expected) {
            test(`depth ${depth} ${precedingBullet ? 'following a bullet' : 'without a parent bullet'}`, () => {
                const original = RmDocument.empty(authorUuid)
                createRootText(original, { width: 936 })
                const first = insertText(original, null, 'Reference\nTarget', { authorUuid })
                setParagraphStyle(original, crdtId(0, 0), precedingBullet ? 4 : 1, { authorUuid })
                setParagraphStyle(original, crdtId(first.part1, first.part2 + 'Reference'.length), 1, {
                    authorUuid,
                    extra: encodeStyleExtra({ indent: depth }),
                })
                const root = RmDocument.parse(original.serialize()).tree().rootText!
                const paragraphs = linearizeRootText(root)
                expect(paragraphs[1]).toMatchObject({ style: 1, indentLevel: depth })

                const lines = buildSvgLines(paragraphsToRichText(paragraphs), root.width)
                expect(lines).toHaveLength(2)
                const target = lines[1]!
                // Exact native column-local coordinates; the page origin is applied once by the renderer.
                const pageX = root.posX + target.runs[0]!.xs[0]!
                expect(pageX).toBe(root.posX + glyphX)
                expect(target.marker?.x).toBe(markerX)
                expect(target.marker?.text).toBe(marker)
            })
        }
    }
})
