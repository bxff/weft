/**
 * move-image op: device-native move pattern (tombstone + re-append, the
 * same thing xochitl does for its own moves — never in-place mutation).
 */

import { describe, expect, test } from 'bun:test'
import { RESERVED_CLOCK_FLOOR } from '../../rm-format/src/crdt-id'
import { applyOps, type ImageMoveOp, type NativeReplacement } from '../src/apply-ops'
import { RefResolver } from '../src/refs'
import {
    RmDocument,
    Pen,
    PenColor,
    readBlocks,
    writeBlocks,
    crdtId,
    crdtIdKey,
    imageMoveOrigin,
    lww,
    uuidToBytesLE,
    bytesToUuidLE,
    type SceneImageInfoBlock,
    type SceneImageItemBlock,
} from '@weft/rm-format'

const AUTHOR = 'c8050a7c-0000-4000-a000-000000000001'
const ASSET = '5f80365d-972e-415d-8030-6f4dee13ac92'

function imageDoc(): { doc: RmDocument; itemRef: { authorUuid: string; clock: number } } {
    const doc = RmDocument.empty(AUTHOR)
    doc.blocks.push({
        type: 'sceneImageInfo',
        version: { min: 3, current: 3 },
        extraData: new Uint8Array(0),
        images: [
            {
                uuid: ASSET,
                filename: lww(crdtId(1, 50), `${ASSET}.png`),
                flags: lww(crdtId(1, 51), new Uint8Array([17, 0])),
            },
        ],
    } satisfies SceneImageInfoBlock)
    const block = doc.appendImage(
        {
            kind: 'image',
            uuid: lww(crdtId(1, 52), uuidToBytesLE(ASSET)),
            timestamp: crdtId(0, 0),
            vertices: [-200, 300, 0, 0, 200, 300, 1, 0, 200, 600, 1, 1, -200, 600, 0, 1],
            indices: [0, 1, 2, 2, 3, 0],
            filename: null,
        },
        { authorUuid: AUTHOR },
    )
    const ref = new RefResolver(doc).toRef(block.itemId)!
    return { doc, itemRef: ref }
}

describe('move-image', () => {
    test('an incomplete or non-finite quad leaves the old photo intact', () => {
        const { doc, itemRef } = imageDoc()
        const before = doc.serialize()
        for (const vertices of [[], Array<number>(16).fill(NaN), Array<number>(16).fill(Number.MAX_VALUE)]) {
            expect(() => applyOps(doc, { shapes: [] }, [{ type: 'move-image', item: itemRef, vertices }],
                { authorUuid: AUTHOR })).toThrow('Invalid image placement')
            expect(doc.serialize()).toEqual(before)
        }
    })

    test('an exhausted clock cannot remove an image or leave a partial registration', () => {
        const { doc, itemRef } = imageDoc()
        const image = doc.blocks.find(b => b.type === 'sceneImageItem')!.image!
        const opts = { authorUuid: ASSET }
        const insert = { type: 'insert-image' as const, assetUuid: AUTHOR, filename: AUTHOR + '.png', vertices: image.vertices }
        image.timestamp = crdtId(1, RESERVED_CLOCK_FLOOR - 2)
        const before = doc.serialize()
        expect(() => applyOps(doc, { shapes: [] }, [insert], opts)).toThrow(/clock/)
        expect(doc.serialize()).toEqual(before)
        image.timestamp = crdtId(1, RESERVED_CLOCK_FLOOR - 1)
        const full = doc.serialize()
        expect(() => applyOps(doc, { shapes: [] }, [{ type: 'move-image', item: itemRef, vertices: image.vertices }], opts)).toThrow(/clock/)
        expect(doc.serialize()).toEqual(full)
    })

    test('tombstones the old item and re-appends with new placement', () => {
        const { doc, itemRef } = imageDoc()
        const before = RmDocument.parse(doc.serialize())
        const oldId = new RefResolver(before).toId(itemRef)!

        const newVertices = [100, 900, 0, 0, 500, 900, 1, 0, 500, 1200, 1, 1, 100, 1200, 0, 1]
        applyOps(doc, { shapes: [] }, [{ type: 'move-image', item: itemRef, vertices: newVertices }], {
            authorUuid: AUTHOR,
        })

        const items = doc.blocks.filter(
            (b) => b.type === 'sceneImageItem',
        ) as SceneImageItemBlock[]
        expect(items).toHaveLength(2)
        const dead = items.find((b) => b.deletedLength > 0)!
        const live = items.find((b) => b.deletedLength === 0)!
        expect(crdtIdKey(dead.itemId)).toBe(crdtIdKey(oldId))
        expect(live.image!.vertices).toEqual(newVertices)
        // asset identity preserved across the move
        expect(bytesToUuidLE(live.image!.uuid.value)).toBe(ASSET)
        // new item chains at the file-order frontier
        expect(crdtIdKey(live.leftId)).toBe(crdtIdKey(dead.itemId))
        expect(live.extraValueData).toEqual(Uint8Array.of(0x5f, oldId.part1, oldId.part2))
        // byte-exact after the round trip
        const bytes = doc.serialize()
        expect(writeBlocks([...readBlocks(bytes)])).toEqual(bytes)
    })

    test('repeated drags keep the first placement and opaque fields, while a copy starts its own lineage', () => {
        const fixture = imageDoc()
        let doc = fixture.doc
        const initial = doc.blocks.find(block => block.type === 'sceneImageItem')!
        const inner = Uint8Array.of(0x61, 3)
        const outer = Uint8Array.of(0x71, 9)
        initial.headerExtension = Uint8Array.of(3, 5)
        initial.extraValueData = inner
        initial.extraData = outer
        const original = initial.itemId
        let item = fixture.itemRef
        const apply = (op: NativeReplacement, authorUuid: string) => {
            const replacement = applyOps(doc, { shapes: [] }, [op], { authorUuid }).nativeIds!.get(op)!
            doc = RmDocument.parse(doc.serialize())
            return replacement
        }
        const lookup = () => {
            const id = new RefResolver(doc).toId(item)!
            return doc.blocks.find((b): b is SceneImageItemBlock =>
                b.type === 'sceneImageItem' && crdtIdKey(b.itemId) === crdtIdKey(id))!
        }
        for (const author of [ASSET, AUTHOR, ASSET]) {
            const vertices = lookup().image!.vertices.map((v, i) => i % 4 ? v : v + 12)
            const op = { type: 'move-image' as const, item, vertices }
            item = apply(op, author)
            const placed = lookup()
            expect(placed.image!.vertices).toEqual(vertices)
            expect(placed.image!.indices).toEqual([0, 1, 2, 2, 3, 0])
            expect(placed.headerExtension).toEqual(initial.headerExtension)
            expect(placed.extraData).toEqual(outer)
            expect(placed.extraValueData).toEqual(Uint8Array.of(0x5f, original.part1, original.part2, ...inner))
            expect(imageMoveOrigin(placed.extraValueData)).toEqual(original)
            const bytes = doc.serialize()
            expect(applyOps(doc, { shapes: [] }, [op], { authorUuid: author }).nativeIds).toBeUndefined()
            expect(doc.serialize()).toEqual(bytes)
        }
        const source = [...doc.tree().walk()].find(([, value]) => value.kind === 'image')![1]
        if (source.kind !== 'image') throw Error('Missing image')
        item = apply({ type: 'copy-ink', item, source }, ASSET)
        const copy = lookup()
        expect(imageMoveOrigin(copy.extraValueData)).toBeNull()
        expect(copy.headerExtension).toEqual(initial.headerExtension)
        expect(copy.extraValueData).toEqual(inner)
        expect(copy.extraData).toEqual(outer)
        item = apply({ type: 'move-image', item, vertices: source.vertices }, AUTHOR)
        expect(imageMoveOrigin(lookup().extraValueData)).toEqual(copy.itemId)
        expect([...doc.tree().walk()].filter(([, value]) => value.kind === 'image')).toHaveLength(2)
    })

    test('idempotent re-apply on fresher bytes (409 rebase semantics)', () => {
        const { doc, itemRef } = imageDoc()
        const ops = [
            {
                type: 'move-image' as const,
                item: itemRef,
                vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1, 0, 10, 0, 1],
            },
        ]
        const a = RmDocument.parse(doc.serialize())
        const b = RmDocument.parse(doc.serialize())
        applyOps(a, { shapes: [] }, ops, { authorUuid: AUTHOR })
        applyOps(b, { shapes: [] }, ops, { authorUuid: AUTHOR })
        expect(a.serialize()).toEqual(b.serialize()) // deterministic
    })

    test('records exact replacements for two placements of the same asset and geometry', () => {
        const { doc, itemRef: first } = imageDoc()
        const source = doc.blocks.find(block => block.type === 'sceneImageItem') as SceneImageItemBlock
        const copy = doc.appendImage(source.image!, { authorUuid: AUTHOR, parentId: source.parentId })
        const second = new RefResolver(doc).toRef(copy.itemId)!
        const ops: ImageMoveOp[] = [second, first].map(item => ({
            type: 'move-image', item, vertices: source.image!.vertices,
        }))

        const { nativeIds } = applyOps(doc, { shapes: [] }, ops, { authorUuid: AUTHOR })
        const resolver = new RefResolver(doc)
        const live = doc.blocks.flatMap(block => block.type === 'sceneImageItem' && !block.deletedLength
            ? [resolver.toRef(block.itemId)!] : [])
        expect(live).toHaveLength(2)
        expect(live.map(ref => ref?.clock)).not.toContain(first.clock)
        expect(live.map(ref => ref?.clock)).not.toContain(second.clock)
        // The operations ran top-first. Placements keep their original order.
        expect(ops.map(op => nativeIds?.get(op))).toEqual([...live].reverse())
        expect(nativeIds?.get(ops[0]!)).not.toEqual(nativeIds?.get(ops[1]!))
    })

    for (const top of ['image', 'line'] as const) {
        test(`a photo under another ${top} keeps its depth through move, Undo and copy`, () => {
            const fixture = imageDoc()
            let doc = RmDocument.parse(fixture.doc.serialize())
            const apply = (op: NativeReplacement) => applyOps(doc, { shapes: [] }, [op], { authorUuid: AUTHOR }).nativeIds?.get(op)
            const photo = () => [...doc.tree().walk()].flatMap(([, value]) => value.kind === 'image' ? [value] : [])[0]!
            const original = photo()
            const upper = top === 'image' ? doc.appendImage(original, { authorUuid: AUTHOR }) :
                doc.appendLine({
                    kind: 'line', color: PenColor.RED, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
                    moveId: null, timestamp: crdtId(0, 0),
                    points: [{ x: 0, y: 400, width: 40, speed: 14, pressure: 50, direction: 1 }],
                }, { authorUuid: AUTHOR })
            const reopen = () => {
                doc = RmDocument.parse(doc.serialize())
                return [...doc.tree().walk()].flatMap(([id, item]) =>
                    item.kind === 'image' || item.kind === 'line' ? [id.part2] : [])
            }
            const vertices = original.vertices.map((v, i) => i % 4 ? v : v + 10)
            const moved = apply({ type: 'move-image', item: fixture.itemRef, vertices })!
            expect(reopen()).toEqual([moved.clock, upper.itemId.part2])
            const source = photo()
            expect(source.vertices).toEqual(vertices)
            applyOps(doc, { shapes: [] }, [{ type: 'remove-ink', items: [moved] }], { authorUuid: AUTHOR })
            expect(reopen()).toEqual([upper.itemId.part2])
            const restored = apply({ type: 'restore-ink', item: moved, source })!
            expect(reopen()).toEqual([restored.clock, upper.itemId.part2])
            expect(doc.appendFrontier(upper.parentId)).toEqual(upper.itemId)
            const copy = apply({ type: 'copy-ink', item: restored, source })!
            expect(reopen()).toEqual([restored.clock, upper.itemId.part2, copy.clock])
        })
    }

    test('dragging a copy placed between two photos keeps it below the upper photo', () => {
        const fixture = imageDoc()
        let doc = RmDocument.parse(fixture.doc.serialize())
        const image = [...doc.tree().walk()].flatMap(([, v]) => v.kind === 'image' ? [v] : [])[0]!
        const upper = doc.appendImage(image, { authorUuid: AUTHOR })
        const before = new RefResolver(doc).toRef(upper.itemId)!
        const apply = (op: NativeReplacement) =>
            applyOps(doc, { shapes: [] }, [op], { authorUuid: AUTHOR }).nativeIds!.get(op)!
        const reopen = () => {
            doc = RmDocument.parse(doc.serialize())
            return [...doc.tree().walk()].flatMap(([id, value]) => value.kind === 'image' ? [id.part2] : [])
        }
        const copy = apply({ type: 'copy-ink', item: fixture.itemRef, source: image, paint: { before, rank: 1 } })
        expect(reopen()).toEqual([fixture.itemRef.clock, copy.clock, before.clock])
        const vertices = image.vertices.map((n, i) => i % 4 ? n : n + 25)
        const moved = apply({ type: 'move-image', item: copy, vertices })
        expect(reopen()).toEqual([fixture.itemRef.clock, moved.clock, before.clock])
        const placement = doc.blocks.find(b => b.type === 'sceneImageItem' && b.itemId.part2 === moved.clock)
        expect(placement?.type === 'sceneImageItem' && imageMoveOrigin(placement.extraValueData))
            .toEqual(new RefResolver(doc).toId(copy))
    })

    for (const gap of [0, 1, 2]) {
        test.each([false, true])(`concurrent copies in gap ${gap} keep their depth when dragged (reverse=%s)`, reverse => {
            const fixture = imageDoc()
            let doc = RmDocument.parse(fixture.doc.serialize())
            const image = [...doc.tree().walk()].flatMap(([, v]) => v.kind === 'image' ? [v] : [])[0]!
            const lower = doc.blocks.find(b => b.type === 'sceneImageItem')!
            const upper = doc.appendImage(image, { authorUuid: AUTHOR })
            // Two offline copies use the same clock and origins. The tablet
            // can save the two writers in either order after the upper photo.
            const bounds = [crdtId(0, 0), lower.itemId, upper.itemId, crdtId(0, 0)]
            const writers = [AUTHOR.slice(0, -1) + '2', AUTHOR.slice(0, -1) + '3']
            for (const authorUuid of reverse ? writers.reverse() : writers) {
                const copy = doc.appendImage(image, { authorUuid })
                copy.itemId = crdtId(copy.itemId.part1, upper.itemId.part2 + 1)
                copy.image!.timestamp = copy.itemId
                copy.leftId = bounds[gap]!
                copy.rightId = bounds[gap + 1]!
            }
            const reopen = () => {
                doc.normalizeLayout()
                doc = RmDocument.parse(doc.serialize())
                const resolver = new RefResolver(doc)
                return [...doc.tree().walk()].flatMap(([id, v]) => v.kind === 'image' ? [resolver.toRef(id)!] : [])
            }
            const expected = reopen()
            const owners = [AUTHOR, AUTHOR]
            owners.splice(gap, 0, ...writers.sort())
            expect(expected.map(ref => ref.authorUuid)).toEqual(owners)
            for (const index of [gap, ...[0, 1, 2, 3].filter(i => i !== gap)]) {
                const vertices = image.vertices.map((v, i) => i % 4 ? v : v + 25)
                const op: ImageMoveOp = { type: 'move-image', item: expected[index]!, vertices }
                expected[index] = applyOps(doc, { shapes: [] }, [op], { authorUuid: AUTHOR }).nativeIds!.get(op)!
                expect(reopen()).toEqual(expected)
            }
        })
    }

    test('the first two photos from independent writers can have no prior neighbor', () => {
        const { doc } = imageDoc()
        const original = doc.blocks.find(b => b.type === 'sceneImageItem')!
        const peer = doc.appendImage(original.image!, { authorUuid: ASSET })
        peer.itemId = crdtId(peer.itemId.part1, original.itemId.part2)
        peer.image!.timestamp = peer.itemId
        peer.leftId = peer.rightId = crdtId(0, 0)
        const stack = (page: RmDocument) => {
            const refs = new RefResolver(page)
            return [...page.tree().walk()].flatMap(([id, v]) => v.kind === 'image' ? [refs.toRef(id)!] : [])
        }
        const [lower, upper] = stack(doc)
        const vertices = original.image!.vertices.map((v, i) => i % 4 ? v : v + 25)
        const op: ImageMoveOp = { type: 'move-image', item: lower!, vertices }
        const moved = applyOps(doc, { shapes: [] }, [op], { authorUuid: AUTHOR }).nativeIds!.get(op)!
        expect(stack(RmDocument.parse(doc.serialize()))).toEqual([moved, upper])
    })

    test.each([true, false])('a rewritten file uses a bounded gap only for a proven first item (linked=%s)', linked => {
        const { doc, itemRef } = imageDoc()
        const lower = doc.blocks.find(block => block.type === 'sceneImageItem')!
        const upper = doc.appendImage(lower.image!, { authorUuid: AUTHOR })
        // The tablet stored the middle placement last, despite its scene position.
        const middle = doc.appendImage(lower.image!, { authorUuid: AUTHOR })
        middle.leftId = linked ? lower.itemId : crdtId(0, 0)
        middle.rightId = upper.itemId
        const op: ImageMoveOp = { type: 'move-image', item: itemRef, vertices: lower.image!.vertices }
        const id = applyOps(doc, { shapes: [] }, [op], { authorUuid: AUTHOR }).nativeIds!.get(op)!
        const reopened = RmDocument.parse(doc.serialize())
        const moved = reopened.blocks.find(b => b.type === 'sceneImageItem' && b.itemId.part2 === id.clock) as SceneImageItemBlock
        expect(moved.leftId).toEqual(linked ? crdtId(0, 0) : middle.itemId)
        expect(moved.rightId).toEqual(linked ? lower.itemId : crdtId(0, 0))
        expect(reopened.appendFrontier(lower.parentId)).toEqual(linked ? middle.itemId : moved.itemId)
    })

    test('leaves ambiguous native item references alone', () => {
        const { doc, itemRef } = imageDoc()
        const source = doc.blocks.find(block => block.type === 'sceneImageItem') as SceneImageItemBlock
        doc.blocks.push({ ...source })
        const vertices = [...source.image!.vertices]
        const before = doc.serialize()
        const { nativeIds } = applyOps(doc, { shapes: [] }, [{ type: 'move-image', item: itemRef, vertices }], {
            authorUuid: AUTHOR,
        })
        expect(nativeIds).toBeUndefined()
        expect(doc.serialize()).toEqual(before)
    })

    test('unknown ref is a no-op (item erased remotely before our move landed)', () => {
        const { doc } = imageDoc()
        const before = doc.serialize()
        applyOps(
            doc,
            { shapes: [] },
            [
                {
                    type: 'move-image',
                    item: { authorUuid: AUTHOR, clock: 9999 },
                    vertices: [0, 0, 0, 0, 1, 0, 1, 0, 1, 1, 1, 1, 0, 1, 0, 1],
                },
            ],
            { authorUuid: AUTHOR },
        )
        expect(doc.serialize()).toEqual(before)
    })
})
