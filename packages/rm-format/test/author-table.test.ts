/**
 * Older append histories can carry several author tables. Recover a
 * previously unseen slot without relabeling earlier registrations.
 */

import { expect, test } from 'bun:test'
import { RmDocument, Pen, PenColor } from '../src/index'

const A1 = 'aaaaaaaa-0000-4000-a000-000000000001'
const A2 = 'bbbbbbbb-0000-4000-a000-000000000002'

function withSecondAuthorBlock(): RmDocument {
    const doc = RmDocument.empty(A1)
    doc.appendLine(
        {
            kind: 'line',
            tool: Pen.BALLPOINT_2,
            color: PenColor.BLACK,
            thicknessScale: 2,
            startingLength: 0,
            timestamp: { part1: 0, part2: 1 },
            moveId: null,
            points: [
                { x: 0, y: 0, speed: 0, direction: 0, width: 8, pressure: 128 },
                { x: 10, y: 10, speed: 4, direction: 32, width: 8, pressure: 128 },
            ],
        },
        { authorUuid: A1 },
    )
    // A historic append with a new author after the original table.
    doc.blocks.push({
        type: 'authorIds',
        version: { min: 0, current: 0 },
        extraData: new Uint8Array(0),
        authors: new Map([[2, A2]]),
    } as never)
    return doc
}

test('authorTable recovers previously undeclared slots in later blocks', () => {
    const doc = withSecondAuthorBlock()
    const table = doc.authorTable()
    expect(table.get(1)).toBe(A1)
    expect(table.get(2)).toBe(A2)
})

test('a later-block author round-trips through serialize/parse', () => {
    const doc = withSecondAuthorBlock()
    const back = RmDocument.parse(doc.serialize())
    expect(back.authorTable().get(2)).toBe(A2)
})

test('resolveAuthor never hands out an index a later block already owns', () => {
    const doc = withSecondAuthorBlock()
    const idx = doc.resolveAuthor('cccccccc-0000-4000-a000-000000000003')
    expect(idx).not.toBe(1)
    expect(idx).not.toBe(2)
    // and resolving an author registered only in the LATER block finds it
    expect(doc.resolveAuthor(A2)).toBe(2)
})

test('late tables cannot silently relabel an earlier slot during an edit or reopen', () => {
    const doc = withSecondAuthorBlock()
    const later = doc.blocks.at(-1)!
    if (later.type !== 'authorIds') throw Error('missing late table')
    later.authors.set(1, 'cccccccc-0000-4000-a000-000000000003')
    const bytes = doc.serialize()
    const copy = RmDocument.parse(bytes)
    expect(copy.authorTable()).toEqual(new Map([[1, A1], [2, A2]]))
    expect(copy.serialize()).toEqual(bytes)
    expect(copy.resolveAuthor(A1)).toBe(1)
    expect(copy.resolveAuthor(A2)).toBe(2)
    expect(copy.resolveAuthor('cccccccc-0000-4000-a000-000000000003')).toBe(3)
    const saved = RmDocument.parse(copy.serialize())
    expect(saved.authorTable().get(1)).toBe(A1)
    expect(saved.authorTable().get(3)).toBe('cccccccc-0000-4000-a000-000000000003')
    expect(saved.blocks.at(-1)).toEqual(later)
})

test('new author registrations canonicalize compact and uppercase spellings and reject nil before mutation', () => {
    const compact = (uuid: string) => uuid.replaceAll('-', '').toUpperCase()
    const doc = RmDocument.empty(compact(A1))
    expect(doc.authorTable()).toEqual(new Map([[1, A1]]))
    expect(doc.resolveAuthor(A1)).toBe(1)
    expect(doc.resolveAuthor(compact(A1))).toBe(1)
    expect(doc.resolveAuthor(compact(A2))).toBe(2)
    expect(doc.resolveAuthor(A2.toUpperCase())).toBe(2)
    const saved = doc.serialize()
    for (const bad of ['00000000-0000-0000-0000-000000000000', '0'.repeat(32), 'invalid', '-' + compact(A2)]) {
        expect(() => RmDocument.empty(bad)).toThrow()
        expect(() => doc.createLayer('invalid', { authorUuid: bad })).toThrow()
        expect(doc.serialize()).toEqual(saved)
    }
    expect(RmDocument.parse(saved).authorTable()).toEqual(new Map([[1, A1], [2, A2]]))
})
