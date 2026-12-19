/**
 * appendLines correctness and the O(n^2)->O(n) page-build fix: appendLine
 * used to deep-scan the whole doc for maxClock + frontier per call, making a
 * P-stroke page O(P^2). appendLines computes both once per batch.
 */
import { describe, expect, test } from 'bun:test'
import { RmDocument, crdtId, crdtIdKey, END_MARKER, Pen, PenColor, isLine, createRootText, insertText, lww, mergeRootTextInto, mergeLegacyRootTextInto } from '../src/index'
import { RESERVED_CLOCK_FLOOR } from '../src/crdt-id'
import { polylineToPoints } from '../../rm-ink/src/points'

const A = 'c8050a7c-0000-4000-a000-000000000001'
const mkLine = (x: number) => ({
    kind: 'line' as const, tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2,
    startingLength: 0, timestamp: crdtId(0, 1), moveId: null,
    points: polylineToPoints([{ x, y: 0 }, { x, y: 10 }], { width: 40 }),
})

describe('appendLines', () => {
    test.each([true, false])('layer, stroke and default-layer order use mapped author bytes (reversed=%s)', reversed => {
        // A starts with 7c on the wire. B starts with 01 despite its higher
        // printable UUID. Their slot numbers depend on who opened the page.
        const B = 'ff000001-0000-4000-8000-000000000001'
        const doc = RmDocument.empty(reversed ? B : A)
        const original = doc.layers()[0]!
        doc.createLayer('A', { authorUuid: A })
        const layer = doc.createLayer('B', { authorUuid: B })
        for (const block of doc.blocks) {
            if (block.type === 'sceneGroupItem' && block.itemId.part1 !== 0) {
                block.leftId = END_MARKER
                block.rightId = original.itemId
            }
        }
        const a = doc.appendLine(mkLine(1), { authorUuid: A })
        const b = doc.appendLine(mkLine(2), { authorUuid: B })
        b.leftId = END_MARKER
        const bytes = doc.serialize()
        const parsed = RmDocument.parse(bytes)
        expect(parsed.layers().map(row => row.label)).toEqual(['B', 'A', 'Layer 1'])
        expect(parsed.defaultLayerId()).toEqual(layer)
        expect(a.parentId).toEqual(layer)
        expect([...parsed.tree().walk()].filter(([, item]) => isLine(item)).map(([id]) => id))
            .toEqual([b.itemId, a.itemId])
        expect(parsed.serialize()).toEqual(bytes)
    })

    test('an insertion beside compact erased ink uses the final erased clock', () => {
        const doc = RmDocument.empty(A)
        const parentId = doc.defaultLayerId()!
        const itemId = crdtId(1, 40)
        doc.blocks.push({
            type: 'sceneTombstoneItem', version: { min: 1, current: 1 },
            extraData: new Uint8Array(), extraValueData: new Uint8Array(),
            parentId, itemId, leftId: END_MARKER, rightId: END_MARKER, deletedLength: 10,
        })
        expect(doc.appendFrontier(parentId)).toEqual(crdtId(1, 49))
        expect(doc.forkForInkEdits().appendLine(mkLine(1), { authorUuid: A }).leftId).toEqual(crdtId(1, 49))
        const inserted = doc.insertLineAt(mkLine(1), { authorUuid: A, beforeIndex: 0 })
        expect(inserted.leftId).toEqual(crdtId(1, 49))
        expect(inserted.rightId).toEqual(END_MARKER)
        expect(RmDocument.parse(doc.serialize()).originsAt(parentId, 0)).toEqual({
            leftId: crdtId(1, 49), rightId: inserted.itemId,
        })
    })

    test('sequential global-Lamport ids, each chained onto the previous (E10)', () => {
        const doc = RmDocument.empty(A)
        const before = doc.maxClock()
        const blocks = doc.appendLines([mkLine(1), mkLine(2), mkLine(3)], { authorUuid: A })
        // clocks strictly ascending and all > prior global max (E-clock)
        const clocks = blocks.map((b) => b.itemId.part2)
        expect(clocks).toEqual([before + 1, before + 2, before + 3])
        // each leftId is the previous item (frontier advances), first = frontier
        expect(crdtIdKey(blocks[1]!.leftId)).toBe(crdtIdKey(blocks[0]!.itemId))
        expect(crdtIdKey(blocks[2]!.leftId)).toBe(crdtIdKey(blocks[1]!.itemId))
        // render order matches insert order
        const xs = [...doc.tree().walk()].filter(([, i]) => isLine(i)).map(([, i]) => (i as never as { points: { x: number }[] }).points[0]!.x)
        expect(xs).toEqual([1, 2, 3])
        // byte-exact round trip
        const { readBlocks, writeBlocks } = require('../src/index') as typeof import('../src/index')
        const bytes = doc.serialize()
        expect(writeBlocks([...readBlocks(bytes)])).toEqual(bytes)
    })

    test('equivalent to N appendLine calls (same ids/order)', () => {
        const a = RmDocument.empty(A)
        a.appendLines([mkLine(1), mkLine(2)], { authorUuid: A })
        const b = RmDocument.empty(A)
        b.appendLine(mkLine(1), { authorUuid: A })
        b.appendLine(mkLine(2), { authorUuid: A })
        expect(a.serialize()).toEqual(b.serialize())
    })

    test('a whole edit must fit before the reserved text anchors', () => {
        const doc = RmDocument.empty(A)
        createRootText(doc)
        const stroke = doc.appendLine(mkLine(1), { authorUuid: A })
        stroke.line!.timestamp = crdtId(stroke.itemId.part1, RESERVED_CLOCK_FLOOR - 2)
        const authorUuid = 'b0000000-0000-4000-a000-000000000002'
        const before = doc.serialize()
        const lines = [mkLine(2), mkLine(3)]
        expect(() => doc.appendLines(lines, { authorUuid })).toThrow(/clock/)
        expect(() => doc.withLineAppender(authorUuid, (_, batch) => batch(lines, stroke.parentId))).toThrow(/clock/)
        expect(() => doc.createLayer('New', { authorUuid })).toThrow(/clock/)
        expect(() => insertText(doc, null, 'AB', { authorUuid })).toThrow(/clock/)
        expect(doc.serialize()).toEqual(before)
        // An astral character occupies two native clocks, like QString.
        expect(() => insertText(doc, null, '🌱', { authorUuid })).toThrow(/clock/)
        expect(doc.serialize()).toEqual(before)
        expect(insertText(doc, null, 'A', { authorUuid }).part2).toBe(RESERVED_CLOCK_FLOOR - 1)
        expect(() => doc.appendLine(mkLine(4), { authorUuid })).toThrow(/clock/)
    })

    test('a failed text merge leaves earlier runs and authors untouched', () => {
        const other = RmDocument.empty(A)
        createRootText(other)
        const first = insertText(other, null, 'a', { authorUuid: A })
        insertText(other, first, 'b', { authorUuid: A })
        const doc = RmDocument.empty('b0000000-0000-4000-a000-000000000002')
        createRootText(doc)
        doc.rootTextBlock!.text.styles.set('0:0', lww(crdtId(1, RESERVED_CLOCK_FLOOR - 2), 1))
        const before = doc.serialize()
        for (const merge of [mergeRootTextInto, mergeLegacyRootTextInto]) {
            expect(() => merge(doc, other)).toThrow(/clock/)
            expect(doc.serialize()).toEqual(before)
        }
    })

    test('a new author cannot take an undeclared ink or image timestamp slot', () => {
        const doc = RmDocument.empty(A)
        doc.appendLine(mkLine(1), { authorUuid: A }).line!.timestamp = crdtId(2, 21)
        const row = doc.appendImage({
            kind: 'image', uuid: lww(crdtId(3, 22), new Uint8Array(16)), timestamp: crdtId(0, 0),
            vertices: [], indices: [], filename: null,
        }, { authorUuid: A })
        row.image!.timestamp = crdtId(4, 23)
        expect(doc.resolveAuthor('b0000000-0000-4000-a000-000000000002')).toBe(5)
    })

    test.each([false, true])('the scoped appender expires when its callback exits (throw=%s)', (throws) => {
        const doc = RmDocument.empty(A)
        const parent = doc.defaultLayerId()!
        let escaped!: () => unknown
        const write = () => doc.withLineAppender(A, (append) => {
            append(mkLine(1), parent)
            escaped = () => append(mkLine(3), parent)
            if (throws) throw new Error('stop writing')
        })
        if (throws) expect(write).toThrow('stop writing')
        else write()
        doc.appendLine(mkLine(2), { authorUuid: A })
        const saved = doc.serialize()
        expect(escaped).toThrow('stroke append scope has ended')
        expect(doc.serialize()).toEqual(saved)
    })

    test('an async continuation cannot append after the synchronous scope', async () => {
        const doc = RmDocument.empty(A)
        const parent = doc.defaultLayerId()!
        let continuation!: Promise<unknown>
        doc.withLineAppender(A, (append) => {
            append(mkLine(1), parent)
            continuation = Promise.resolve().then(() => append(mkLine(3), parent))
            return continuation
        })
        doc.appendLine(mkLine(2), { authorUuid: A })
        const saved = doc.serialize()
        await expect(continuation).rejects.toThrow('stroke append scope has ended')
        expect(doc.serialize()).toEqual(saved)
    })

    test('PERF: 2000 strokes build well under a quadratic budget', () => {
        const doc = RmDocument.empty(A)
        const t0 = performance.now()
        // simulate the apply-ops hot path: many small batches
        for (let i = 0; i < 200; i++) {
            doc.appendLines(
                Array.from({ length: 10 }, (_, j) => mkLine(i * 10 + j)),
                { authorUuid: A },
            )
        }
        const ms = performance.now() - t0
        const live = doc.blocks.filter((bl) => bl.type === 'sceneLineItem').length
        expect(live).toBe(2000)
        // generous bound: O(n^2) on 2000 strokes was seconds; O(n) is tens of ms
        expect(ms).toBeLessThan(1500)
    })
})
