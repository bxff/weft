import { expect, test } from 'bun:test'
import { addInkGroup } from '../../../fixtures/text-group'
import {
    END_MARKER, RmDocument, createRootText, crdtId, crdtIdKey, deleteText, insertText,
    linearizeRootText, lww, rootTextCharPositions, type CrdtId,
} from '../src/index'

const authorUuid = '38471522-7735-4acc-807c-faaef91e3b19'
const peerUuid = '00000000-0000-4000-8000-000000000001'
const a = crdtId(1, 100), b = crdtId(1, 101), x = crdtId(2, 399)

function page(split: boolean, target: CrdtId, rightId = END_MARKER) {
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    const group = addInkGroup(doc, authorUuid)
    const rows = doc.rootTextBlock!.textItems
    expect(doc.resolveAuthor(peerUuid)).toBe(x.part1)
    rows.push({ itemId: a, leftId: END_MARKER, rightId: END_MARKER, value: split ? 'A' : 'AB', deletedLength: 0 })
    if (split) rows.push({ itemId: b, leftId: a, rightId: END_MARKER, value: 'B', deletedLength: 0 })
    rows.push({ itemId: x, leftId: a, rightId, value: 'X', deletedLength: 0 })
    const stamp = doc.nextId(authorUuid)
    group.anchorId = lww(stamp, target)
    group.anchorType = lww(stamp, 1)
    group.anchorOriginX = lww(stamp, 0)
    group.anchorThreshold = lww(stamp, 35.75)
    return reopen(doc)
}

function reopen(doc: RmDocument) {
    const bytes = doc.serialize()
    const copy = RmDocument.parse(bytes)
    expect(copy.serialize()).toEqual(bytes)
    return copy
}

function placement(doc: RmDocument) {
    const text = doc.rootTextBlock!.text
    const chars = rootTextCharPositions(text)
    const target = crdtIdKey(doc.anchoredGroups()[0]!.anchorId)
    const index = chars.findIndex(c => crdtIdKey(c.id) === target)
    expect(index).toBeGreaterThanOrEqual(0)
    const next = chars.slice(index).find(c => !c.deleted) ?? chars.findLast(c => !c.deleted)
    return {
        target, resolved: next && crdtIdKey(next.id),
        ids: chars.map(c => crdtIdKey(c.id) + (c.deleted ? '*' : '')),
        visible: linearizeRootText(text).map(p => p.spans.map(s => s.text).join('')).join('\n'),
    }
}

test('a one-sided peer origin distinguishes a deleted run from two deleted letters', () => {
    // The tablet shows ABX, then X, in both histories. After appending a
    // character, a target on deleted B follows X or the last live character.
    for (const split of [false, true]) for (const target of [a, b, x]) {
        const key = crdtIdKey(target)
        const doc = page(split, target)
        expect(placement(doc)).toEqual({ target: key, resolved: key, ids: ['1:100', '1:101', '2:399'], visible: 'ABX' })
        deleteText(doc, [a, b])
        const deleted = split ? ['1:100*', '2:399', '1:101*'] : ['1:100*', '1:101*', '2:399']
        expect(placement(doc)).toEqual({ target: key, resolved: '2:399', ids: deleted, visible: 'X' })
        const prior = reopen(doc)
        expect(placement(prior)).toEqual(placement(doc))
        for (const edited of [doc, prior]) {
            const fresh = insertText(edited, x, '日', { authorUuid })
            expect(fresh).toEqual(crdtId(1, 401))
            const ids = split
                ? ['1:100*', '2:399', '1:401', '1:101*']
                : ['1:100*', '1:101*', '2:399', '1:401']
            expect(placement(edited)).toEqual({
                target: key, resolved: split && target === b ? '1:401' : '2:399', ids, visible: 'X日',
            })
            expect(placement(reopen(edited))).toEqual(placement(edited))
        }
    }
})

test('a peer naming both sides of the gap retains the same deleted target in both histories', () => {
    for (const split of [false, true]) {
        const doc = page(split, x, b)
        expect(placement(doc).visible).toBe('AXB')
        deleteText(doc, [a, x])
        insertText(doc, b, '日', { authorUuid })
        expect(placement(reopen(doc))).toEqual({
            target: '2:399', resolved: '1:101', visible: 'B日', ids: ['1:100*', '2:399*', '1:101', '1:401'],
        })
    }
})
