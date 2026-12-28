import { describe, expect, spyOn, test } from 'bun:test'
import { crdtId, createRootText, RmDocument, type CrdtId } from '@weft/rm-format'
import { RESERVED_CLOCK_FLOOR } from '../../rm-format/src/crdt-id'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { applyOps, hashStrokes, sameEditInputs, type LocalOp } from '../src/apply-ops'
import { checkProjectionCapacity, EDITOR_SHAPE_LIMIT } from '../src/projection-capacity'
import { RefResolver } from '../src/refs'
import { mergeBrowserOrder } from '../src/ops'
import { OfflineSession } from '../src/offline-session'
import type { OverlayDocument } from '../src/types'
import { isPageOverlay } from '../src/types'

const AUTHOR = 'c8050a7c-0000-4000-a000-000000000001'

function base(): RmDocument {
    return RmDocument.empty(AUTHOR)
}

function liveKeys(doc: RmDocument) {
    const refs = new RefResolver(doc)
    return doc.blocks.flatMap(block => {
        if (block.type !== 'sceneLineItem' || block.deletedLength) return []
        const ref = refs.toRef(block.itemId)!
        return [ref.authorUuid + ':' + ref.clock]
    })
}

function shapeOp(shapeId: string, parts = 1, strokesPerPart = 1, offset = 0): LocalOp {
    return {
        type: 'upsert-shape',
        shape: {
            shapeId,
            kind: 'draw-native',
            props: { text: shapeId },
            x: 1.5,
            y: 2.5,
            rotation: 0,
            renderRevision: `rev-${shapeId}-${offset}`,
            version: { ts: 1000 + offset, actor: AUTHOR },
        },
        parts: Array.from({ length: parts }, (_, p) => ({
            partKey: `part:${p}`,
            strokes: Array.from({ length: strokesPerPart }, (_, s) => ({
                points: polylineToPoints(
                    [
                        { x: 10 + offset + p * 5 + s, y: 10 },
                        { x: 90 + offset + p * 5 + s, y: 90 },
                    ],
                    { width: 40 },
                ),
                color: 'black',
            })),
        })),
    }
}

function produce(ops: LocalOp[]) {
    const doc = base()
    const overlay: OverlayDocument = { shapes: [] }
    applyOps(doc, overlay, ops, { authorUuid: AUTHOR })
    return { doc, overlay }
}

test('a projected prefix is reusable only for the same emitted sample values', () => {
    const op = shapeOp('style')
    if (op.type !== 'upsert-shape') throw Error('Expected projection')
    const strokes = op.parts[0]!.strokes
    const original = hashStrokes(strokes)
    expect(original).toBe('2:5489679')
    for (const argb of [-1, 3.5, NaN, Infinity, 2 ** 32]) {
        const bad = structuredClone(op)
        bad.parts[0]!.strokes[0]!.argb = argb
        expect(() => produce([bad])).toThrow('unsigned 32-bit')
        expect(() => hashStrokes(bad.parts[0]!.strokes)).toThrow('unsigned 32-bit')
    }
    for (const field of ['speed', 'direction', 'pressure', 'width', 'x', 'y'] as const) {
        const altered = structuredClone(strokes)
        altered[0]!.points[0]![field] += field === 'x' ? 0.01 : 1
        expect(hashStrokes(altered)).not.toBe(original)
    }
    const subpixel = structuredClone(strokes)
    subpixel[0]!.points[0]!.x += 0.004
    expect(hashStrokes(subpixel)).toBe(original)
    subpixel[0]!.points[0]!.x += 6553.6
    expect(hashStrokes(subpixel)).not.toBe(original)
})

test('independent opacity writers never tint or replace a multi-part native projection', () => {
    const id = 'shape:ink'
    const original = shapeOp(id, 2, 2)
    const moved = shapeOp(id, 2, 2, 10)
    if (original.type !== 'upsert-shape' || moved.type !== 'upsert-shape') throw Error('Expected projections')
    for (const op of [original, moved]) {
        for (const part of op.parts) for (const stroke of part.strokes) stroke.argb = 0x8012ab45
    }
    const edit = (opacity: number, ts: number, actor = 'b'): LocalOp =>
        ({ type: 'set-opacity', shapeId: id, opacity, version: { ts, actor } })
    const faint = edit(0.25, 1005)
    const hidden = edit(0, 1005, 'c')
    for (const order of [[faint, moved, hidden], [moved, hidden, faint], [hidden, faint, moved]]) {
        const { doc, overlay } = produce([original, ...order])
        const source = overlay.shapes[0]!
        expect(source).toMatchObject({
            version: moved.shape.version, opacity: 0, opacityVersion: { ts: 1005, actor: 'c' },
        })
        const bytes = doc.serialize()
        const reloaded = RmDocument.parse(bytes, { strictFraming: true })
        const lines = reloaded.blocks.flatMap(block => block.type === 'sceneLineItem' && !block.deletedLength
            ? [Array.from(block.extraValueData)] : [])
        expect(lines).toEqual(Array(4).fill([0x84, 1, 0x45, 0xab, 0x12, 0x80]))
        for (const [i, value] of [NaN, Infinity, -0.001, 1.001, 1, 0.613, 0.25, 0].entries()) {
            const version = 1011 + i
            applyOps(reloaded, overlay, [edit(value, version)], { authorUuid: AUTHOR })
            expect(overlay.shapes[0]!.opacity).toBe(value >= 0 && value <= 1 ? value : 0)
            expect(overlay.shapes[0]!.rendered).toEqual(source.rendered)
            expect(reloaded.serialize()).toEqual(bytes)
        }
    }
})

test('portable references reject duplicate author slots and the sequence boundary, including legacy system ink', () => {
    const doc = base()
    const system = '00000000-0000-0000-0000-000000000000'
    const refs = new RefResolver(doc)
    expect(refs.toRef(crdtId(0, 13))).toEqual({ authorUuid: system, clock: 13 })
    expect(refs.toId({ authorUuid: system, clock: 13 })).toEqual(crdtId(0, 13))
    expect(refs.toRef(crdtId(0, 0))).toBeNull()
    expect(refs.toId({ authorUuid: system, clock: 0 })).toBeNull()
    const authors = doc.blocks.find(b => b.type === 'authorIds')!
    authors.authors.set(3, AUTHOR.toUpperCase())
    const ambiguous = new RefResolver(doc)
    expect(ambiguous.toRef(crdtId(1, 13))).toBeNull()
    expect(ambiguous.toId({ authorUuid: AUTHOR, clock: 13 })).toBeNull()
})

test('overlapping source intervals and duplicate owners are rejected on a browser reload', () => {
    const { overlay } = produce([shapeOp('text', 2)])
    const [a, b] = overlay.shapes[0]!.rendered
    a!.partKey = 'glyph:0'
    a!.sourceLength = 2
    b!.partKey = 'glyph:1'
    expect(isPageOverlay(overlay)).toBe(false)
    b!.partKey = 'glyph:2'
    expect(isPageOverlay(overlay)).toBe(true)
    const saved = b!.items
    b!.items = a!.items
    expect(isPageOverlay(overlay)).toBe(false)
    b!.items = saved
    b!.items[0]!.clock = 2 ** 48
    expect(isPageOverlay(overlay)).toBe(false)
})

describe('per-part incremental re-mint (the 17k-op-page fix, 2026-07-09)', () => {
    /** A text-like shape whose parts have independent geometry, so single
     *  parts can change without touching the others. */
    function glyphShape(shapeId: string, texts: string[], version: number, color = 'black'): LocalOp {
        return {
            type: 'upsert-shape',
            shape: {
                shapeId,
                kind: 'text',
                props: { text: texts.join('') },
                x: 0,
                y: 0,
                rotation: 0,
                renderRevision: `rev-${texts.join('')}-${color}-${version}`,
                version: { ts: version, actor: AUTHOR },
            },
            parts: texts.map((t, i) => ({
                partKey: `glyph:${i}`,
                strokes: [
                    {
                        points: polylineToPoints(
                            [
                                // geometry derived from the glyph "content"
                                { x: 10 + i * 30 + t.charCodeAt(0), y: 10 },
                                { x: 20 + i * 30 + t.charCodeAt(0), y: 40 },
                            ],
                            { width: 40 },
                        ),
                        color,
                    },
                ],
            })),
        }
    }

    const itemKeys = (overlay: OverlayDocument, id: string, part: string) =>
        overlay.shapes
            .find((s) => s.shapeId === id)!
            .rendered.find((p) => p.partKey === part)!
            .items.map((r) => `${r.authorUuid}:${r.clock}`)

    test('appending a glyph keeps every unchanged part and mints only the new one', () => {
        const doc = base()
        const overlay: OverlayDocument = { shapes: [] }
        applyOps(doc, overlay, [glyphShape('shape:T', ['a', 'b'], 1)], { authorUuid: AUTHOR })
        const a1 = itemKeys(overlay, 'shape:T', 'glyph:0')
        const b1 = itemKeys(overlay, 'shape:T', 'glyph:1')

        applyOps(doc, overlay, [glyphShape('shape:T', ['a', 'b', 'c'], 2)], {
            authorUuid: AUTHOR,
        })
        // unchanged glyphs keep their exact minted items
        expect(itemKeys(overlay, 'shape:T', 'glyph:0')).toEqual(a1)
        expect(itemKeys(overlay, 'shape:T', 'glyph:1')).toEqual(b1)
        // and the doc holds exactly 3 live strokes (no duplicates)
        expect(liveKeys(doc)).toHaveLength(3)
    })

    test('a tombstoned stroke voids reuse from its part ONWARD (D8 provenance + paint order)', () => {
        const doc = base()
        const overlay: OverlayDocument = { shapes: [] }
        applyOps(doc, overlay, [glyphShape('shape:T', ['a', 'b'], 1)], { authorUuid: AUTHOR })
        const b1 = itemKeys(overlay, 'shape:T', 'glyph:1')

        // erase glyph:0's stroke directly on the doc
        const a1 = itemKeys(overlay, 'shape:T', 'glyph:0')
        for (const k of a1) {
            const clock = Number(k.split(':')[1])
            expect(doc.tombstone({ part1: doc.resolveAuthor(AUTHOR), part2: clock } as never)).toBe(true)
        }

        // identical re-upsert must not reuse the dead part; glyph:1 also
        // re-mints (prefix rule: a reused part after a re-minted one would
        // paint underneath it)
        applyOps(doc, overlay, [glyphShape('shape:T', ['a', 'b'], 2)], { authorUuid: AUTHOR })
        expect(itemKeys(overlay, 'shape:T', 'glyph:0')).not.toEqual(a1)
        expect(itemKeys(overlay, 'shape:T', 'glyph:1')).not.toEqual(b1)
        expect(liveKeys(doc)).toHaveLength(2)
    })

    test('paint order survives a partial re-mint: doc file order tracks op.parts order', () => {
        const doc = base()
        const overlay: OverlayDocument = { shapes: [] }
        // fill-then-contour analog: two overlapping parts where order matters
        applyOps(doc, overlay, [glyphShape('shape:T', ['f', 'c'], 1)], { authorUuid: AUTHOR })
        // the first part changes (fill restyle); the second is content-identical
        const restyled: LocalOp = {
            ...glyphShape('shape:T', ['g', 'c'], 2),
        }
        applyOps(doc, overlay, [restyled], { authorUuid: AUTHOR })
        // file order (liveKeys sorts, so walk blocks directly): part0 must
        // come before part1, or a reused part1 at its old position paints
        // under the fresh part0
        const fileOrder: string[] = []
        for (const b of doc.blocks as unknown as {
            type: string
            itemId: import('@weft/rm-format').CrdtId
            deletedLength: number
        }[]) {
            if (b.type !== 'sceneLineItem' || b.deletedLength > 0) continue
            const r = new RefResolver(doc).toRef(b.itemId)!
            fileOrder.push(`${r.authorUuid}:${r.clock}`)
        }
        const p0 = itemKeys(overlay, 'shape:T', 'glyph:0')
        const p1 = itemKeys(overlay, 'shape:T', 'glyph:1')
        expect(fileOrder.indexOf(p0[0]!)).toBeGreaterThanOrEqual(0)
        expect(fileOrder.indexOf(p0[0]!)).toBeLessThan(fileOrder.indexOf(p1[0]!))
    })

    test('a style-only change re-mints (hash covers color)', () => {
        const doc = base()
        const overlay: OverlayDocument = { shapes: [] }
        applyOps(doc, overlay, [glyphShape('shape:T', ['a'], 1, 'black')], { authorUuid: AUTHOR })
        const before = itemKeys(overlay, 'shape:T', 'glyph:0')
        applyOps(doc, overlay, [glyphShape('shape:T', ['a'], 2, 'red')], {
            authorUuid: AUTHOR,
        })
        expect(itemKeys(overlay, 'shape:T', 'glyph:0')).not.toEqual(before)
        expect(liveKeys(doc)).toHaveLength(1)
    })

    test('replacing a shape after native Undo can reuse the removed clock', () => {
        const doc = base(), overlay: OverlayDocument = { shapes: [] }
        applyOps(doc, overlay, [shapeOp('shape:a')], { authorUuid: AUTHOR })
        doc.blocks.pop()
        applyOps(doc, overlay, [shapeOp('shape:a', 1, 1, 5)], { authorUuid: AUTHOR })
        expect(liveKeys(doc)).toHaveLength(1)
    })

    test('a DETACHED existing shape never reuses: re-attach re-mints everything and kills the old ink', () => {
        const doc = base()
        const overlay: OverlayDocument = { shapes: [] }
        applyOps(doc, overlay, [glyphShape('shape:T', ['a', 'b'], 1)], { authorUuid: AUTHOR })
        const oldKeys = ['glyph:0', 'glyph:1'].flatMap((k) => itemKeys(overlay, 'shape:T', k))
        overlay.shapes[0]!.state = 'detached'

        // re-attach re-projects identical content (hashes match), but detached
        // forbids reuse. Only the exact previewed source authorizes replacement.
        const edit = glyphShape('shape:T', ['a', 'b'], 2)
        applyOps(doc, overlay, [edit], { authorUuid: AUTHOR })
        expect(overlay.shapes[0]?.state).toBe('detached')
        expect(liveKeys(doc)).toHaveLength(2)
        if (edit.type !== 'upsert-shape') throw Error('Expected a shape edit')
        applyOps(doc, overlay, [{ ...edit, expectedDetached: structuredClone(overlay.shapes[0]!) }], {
            authorUuid: AUTHOR,
        })
        const newKeys = ['glyph:0', 'glyph:1'].flatMap((k) => itemKeys(overlay, 'shape:T', k))
        for (const k of oldKeys) expect(newKeys).not.toContain(k)
        expect(overlay.shapes[0]).toMatchObject({ state: 'live' })
        expect(liveKeys(doc)).toHaveLength(2)
    })
})

test('a native edit follows only a revision with the same owner of the touched stroke', () => {
    const { doc, overlay } = produce([shapeOp('shape:a'), shapeOp('shape:b')])
    const [first, other] = overlay.shapes
    const ref = first!.rendered[0]!.items[0]!
    const loose = { doc, overlay: { shapes: [] } }
    const unrelated = { doc, overlay: { shapes: [other!] } }
    const claimed = { doc, overlay }
    const detached = { doc, overlay: { shapes: [{ ...first!, state: 'detached' as const }] } }
    const gestures: LocalOp[] = [
        { type: 'remove-ink', items: [ref] },
        { type: 'transform-ink', items: [{ ref, points: [] }] },
    ]
    for (const op of gestures) {
        expect(sameEditInputs(loose, unrelated, [op])).toBe(true)
        expect(sameEditInputs(loose, claimed, [op])).toBe(false)
        expect(sameEditInputs(detached, claimed, [op])).toBe(false)
        expect(sameEditInputs(detached, loose, [op])).toBe(false)
    }
})

describe('transform-ink', () => {
    test('bakes new points as tombstone + re-add with moveId', () => {
        // seed one stroke via a shape, then release it so it is plain ink
        const seed = (doc: RmDocument, overlay: OverlayDocument) => {
            applyOps(doc, overlay, [shapeOp('shape:s', 1, 1)], { authorUuid: AUTHOR })
            applyOps(
                doc,
                overlay,
                [{ type: 'release-shape', shapeId: 'shape:s', version: { ts: 2000, actor: AUTHOR } }],
                { authorUuid: AUTHOR },
            )
        }
        const doc = base()
        const overlay: OverlayDocument = { shapes: [] }
        seed(doc, overlay)
        const before = liveKeys(doc)
        expect(before).toHaveLength(1)
        const [author, clock] = before[0]!.split(':')
        const line = (doc.blocks as unknown as { type: string; line?: { points: { x: number }[] } }[]).find(
            (b) => b.type === 'sceneLineItem',
        )!
        const newPoints = line.line!.points.map((pt) => ({
            ...(pt as object),
            x: (pt as { x: number }).x * 2,
        }))
        applyOps(
            doc,
            overlay,
            [
                {
                    type: 'transform-ink',
                    items: [{ ref: { authorUuid: author!, clock: Number(clock) }, points: newPoints as never }],
                },
            ],
            { authorUuid: AUTHOR },
        )
        // old item dead, one new live item carrying moveId -> old id
        const after = liveKeys(doc)
        expect(after).toHaveLength(1)
        expect(after[0]).not.toBe(before[0])
        const live = (doc.blocks as unknown as {
            type: string
            deletedLength: number
            line?: { moveId: CrdtId | null; points: { x: number }[] }
        }[]).find((b) => b.type === 'sceneLineItem' && b.deletedLength === 0)!
        expect(live.line!.moveId).not.toBeNull()
        expect(live.line!.points[0]!.x).toBeCloseTo((newPoints[0] as { x: number }).x, 1)
        // brush identity survives the re-add AND a serialize/parse round-trip
        // (regression: reading block.line after tombstone() dropped tool/
        // thicknessScale, rendering NaN meta that crashed shape validation)
        const src = live as unknown as { line: { tool: number; thicknessScale: number } }
        const reparsed = RmDocument.parse(doc.serialize())
        const rp = (reparsed.blocks as unknown as {
            type: string
            deletedLength: number
            line?: { tool: number; thicknessScale: number; startingLength: number }
        }[]).find((b) => b.type === 'sceneLineItem' && b.deletedLength === 0)!
        expect(rp.line!.tool).toBe(src.line.tool)
        expect(rp.line!.tool).not.toBe(0)
        expect(rp.line!.thicknessScale).toBe(src.line.thicknessScale)
        expect(Number.isFinite(rp.line!.thicknessScale)).toBe(true)
    })

    test('a baked move retains the unknown header and trailing fields of the source line', () => {
        const { doc } = produce([shapeOp('seed', 1, 1)])
        const first = doc.blocks.find(b => b.type === 'sceneLineItem')
        if (!first?.line) throw Error('Missing seed ink')
        first.headerExtension = Uint8Array.of(0x14, 1)
        first.extraData = Uint8Array.of(0x74, 1, 2, 3, 4)
        first.extraValueData = Uint8Array.of(0x74, 5, 6, 7, 8)
        const ref = { authorUuid: AUTHOR, clock: first.itemId.part2 }
        const points = first.line.points.map(p => ({ ...p, x: p.x * 2 }))
        applyOps(doc, { shapes: [] }, [{ type: 'transform-ink', items: [{ ref, points }] }], { authorUuid: AUTHOR })
        const parsed = RmDocument.parse(doc.serialize(), { strictFraming: true })
        const moved = parsed.blocks.filter(b => b.type === 'sceneLineItem').find(b => !b.deletedLength)
        expect(moved?.line?.moveId).toEqual(first.itemId)
        expect(moved?.headerExtension).toEqual(Uint8Array.of(0x14, 1))
        expect(moved?.extraData).toEqual(Uint8Array.of(0x74, 1, 2, 3, 4))
        expect(moved?.extraValueData).toEqual(Uint8Array.of(0x74, 5, 6, 7, 8))
    })

    test('a transform of a dead/unknown item is a safe no-op', () => {
        const p = produce([
            {
                type: 'transform-ink',
                items: [{ ref: { authorUuid: AUTHOR, clock: 999 }, points: [] }],
            },
        ])
        expect(liveKeys(p.doc)).toHaveLength(0)
    })

    test('a batch matches serial allocation across parents, journal entries and deleted ranges', () => {
        const seed = produce([shapeOp('seed', 1, 2)]).doc
        const first = seed.blocks.find((block) => block.type === 'sceneLineItem')
        if (!first?.line) throw new Error('Missing seed ink')
        const secondLayer = seed.createLayer('Second', { authorUuid: AUTHOR })
        const other = seed.appendLine(first.line, { authorUuid: AUTHOR, parentId: secondLayer })
        const dead = seed.appendLine(first.line, { authorUuid: AUTHOR, parentId: first.parentId })
        seed.tombstone(dead.itemId)
        dead.deletedLength = 12
        // An imported duplicate is tombstoned in both places by the serial path.
        seed.blocks.push({ ...first, parentId: secondLayer })

        const actor = '22100000-0000-4000-a000-000000000007'
        const initialClock = seed.maxClock()
        expect(initialClock).toBe(dead.itemId.part2 + 11)
        const item = (authorUuid: string, clock: number) => ({
            ref: { authorUuid, clock },
            points: first.line!.points.map((p) => ({ ...p, x: p.x + 24.125, y: p.y - 11.125 })),
        })
        const ops: LocalOp[] = [
            { type: 'transform-ink', items: [item(AUTHOR, first.itemId.part2), item(actor, initialClock + 1)] },
            { type: 'transform-ink', items: [item(AUTHOR, other.itemId.part2), item(AUTHOR, dead.itemId.part2)] },
            { type: 'transform-ink', items: [item(AUTHOR, first.itemId.part2), item(actor, initialClock + 1)] },
            { type: 'create-layer', label: 'Intervening clock allocation' },
            { type: 'transform-ink', items: [item(actor, initialClock + 2)] },
        ]
        const serial = RmDocument.parse(seed.serialize())

        for (const op of ops) {
            if (op.type !== 'transform-ink') {
                applyOps(serial, { shapes: [] }, [op], { authorUuid: actor })
                continue
            }
            const refs = new RefResolver(serial)
            for (const { ref, points } of op.items) {
                const id = refs.toId(ref)
                const block = id ? serial.findLineItem(id) : null
                if (!id || !block?.line || block.deletedLength > 0) continue
                const line = {
                    ...block.line,
                    points: points.map((p) => ({ ...p, x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 })),
                    moveId: block.line.moveId ?? id,
                }
                serial.tombstone(id)
                serial.appendLine(line, { authorUuid: actor, parentId: block.parentId })
            }
        }

        const batched = RmDocument.parse(seed.serialize())
        const clockScans = spyOn(batched, 'maxClock')
        const frontierScans = spyOn(batched, 'appendFrontier')
        applyOps(batched, { shapes: [] }, ops, { authorUuid: actor })
        expect(clockScans).toHaveBeenCalledTimes(3) // two move runs and the new layer
        expect(frontierScans).toHaveBeenCalledTimes(4) // three move lookups and the root layer frontier
        expect(batched.serialize()).toEqual(serial.serialize())
    })
})

test('a page-level browser reorder changes only the overlay order', () => {
    const doc = base()
    const overlay: OverlayDocument = { shapes: [] }
    const shape = shapeOp('shape:reordered')
    if (shape.type !== 'upsert-shape') throw new Error('Expected an upsert')
    shape.shape.version.ts = 1
    shape.shape.browserIndex = 'a1'
    applyOps(doc, overlay, [shape], { authorUuid: AUTHOR })
    const native = doc.serialize()
    const ordered = structuredClone(shape)
    ordered.shape.browserIndex = 'a3'
    ordered.shape.version.ts = 2
    applyOps(doc, overlay, [ordered], { authorUuid: AUTHOR })
    expect(doc.serialize()).toEqual(native)

    applyOps(doc, overlay, [shape], { authorUuid: AUTHOR })
    expect(overlay.shapes[0]?.browserIndex).toBe('a3')
    const olderWriter = structuredClone(overlay)
    delete olderWriter.shapes[0]!.browserIndex
    olderWriter.shapes[0]!.version.ts = 3
    expect(mergeBrowserOrder(olderWriter.shapes[0]!, overlay.shapes[0]).browserIndex).toBe('a3')
})


test('materializing a split tie preserves concurrent shape content and ignores a deleted sibling', () => {
    const doc = base()
    const overlay: OverlayDocument = { shapes: [] }
    const seed = shapeOp('shape:tied')
    if (seed.type !== 'upsert-shape') throw new Error('Expected an upsert')
    seed.shape.browserIndex = 'a3'
    seed.shape.version = { ts: 1, actor: 'first' }
    applyOps(doc, overlay, [seed], { authorUuid: AUTHOR })
    const accepted = structuredClone(overlay)
    const native = doc.serialize()
    const normalize: LocalOp = {
        type: 'set-browser-index', shapeId: seed.shape.shapeId, from: 'a3', index: 'a4',
        version: { ts: 2, actor: 'second' },
    }
    applyOps(doc, overlay, [normalize], { authorUuid: AUTHOR })
    const legacy = structuredClone(accepted)
    delete legacy.shapes[0]!.browserIndex
    const direct: LocalOp = { type: 'set-browser-index', shapeId: normalize.shapeId,
        index: normalize.index, version: normalize.version }

    applyOps(doc, legacy, [direct], { authorUuid: AUTHOR })
    expect(legacy.shapes).toEqual(overlay.shapes)
    expect(doc.serialize()).toEqual(native)
    expect(overlay.shapes[0]?.rendered).toEqual(accepted.shapes[0]?.rendered)
    expect(overlay.shapes[0]?.version).toEqual(seed.shape.version)

    const edited = { ...accepted.shapes[0]!, x: 180, props: { color: 'red' }, version: { ts: 3, actor: 'peer' } }
    delete edited.browserIndex
    delete edited.browserIndexVersion
    const merged = { shapes: [mergeBrowserOrder(edited, overlay.shapes[0])] }
    expect(merged.shapes[0]).toMatchObject({ ...edited, browserIndex: 'a4', browserIndexVersion: normalize.version })
    applyOps(doc, merged, [
        { type: 'remove-shape', shapeId: edited.shapeId, version: { ts: 4, actor: 'peer' } }, normalize,
    ], { authorUuid: AUTHOR })
    expect(merged.shapes).toEqual([])
})

test.each([false, true])('fresh shape batches match serial allocation (reserved boundary: %s)', (reservedBoundary) => {
    const seed = base()
    if (reservedBoundary) {
        applyOps(seed, { shapes: [] }, [shapeOp('shape:seed')], { authorUuid: AUTHOR })
        const line = seed.blocks.find((block) => block.type === 'sceneLineItem')!
        line.line!.timestamp = crdtId(line.itemId.part1, RESERVED_CLOCK_FLOOR - 8) // Seven strokes still fit.
    }
    const candidate = RmDocument.parse(seed.serialize())
    const control = RmDocument.parse(seed.serialize())
    const shapes = [shapeOp('shape:a', 1, 2), shapeOp('shape:b', 2, 2), shapeOp('shape:c')]
    const candidateOverlay: OverlayDocument = { shapes: [] }
    const controlOverlay: OverlayDocument = { shapes: [] }
    const opts = { authorUuid: AUTHOR }
    for (const shape of shapes) applyOps(control, controlOverlay, [shape], opts)
    const clockScans = spyOn(candidate, 'maxClock')
    const frontierScans = spyOn(candidate, 'appendFrontier')
    applyOps(candidate, candidateOverlay, shapes, opts)
    expect(clockScans).toHaveBeenCalledTimes(1)
    expect(frontierScans).toHaveBeenCalledTimes(1)
    if (reservedBoundary) {
        expect(() => applyOps(candidate, candidateOverlay, [shapeOp('shape:d')], opts)).toThrow(/clock/)
    }
    expect(candidateOverlay).toEqual(controlOverlay)
    expect(candidate.serialize()).toEqual(control.serialize())
})

test('page capacity includes hidden owners, copied ink and retained history before a projection can be submitted', () => {
    const op = shapeOp('shape:box') as Extract<LocalOp, { type: 'upsert-shape' }>
    const part = op.parts[0]!, stroke = part.strokes[0]!
    const dense = (n: number) => ({ ...op, parts: [{ ...part, strokes: Array(n).fill(stroke) }] })
    const { doc, overlay } = produce([op])
    const source = doc.blocks.find(b => b.type === 'sceneLineItem')!.line!
    const item = overlay.shapes[0]!.rendered[0]!.items[0]!
    const almost = dense(EDITOR_SHAPE_LIMIT - 2)
    expect(() => checkProjectionCapacity(doc, overlay, [almost])).not.toThrow()
    for (const type of ['paste-ink', 'copy-ink', 'restore-ink'] as const) {
        const extra: LocalOp = type === 'paste-ink' ? { type, source } : { type, source, item }
        expect(() => checkProjectionCapacity(doc, overlay, [almost, extra])).toThrow(/native marks/)
    }
    const add: LocalOp = { type: 'paste-ink', source }
    expect(() => checkProjectionCapacity(doc, overlay, Array(EDITOR_SHAPE_LIMIT - 2).fill(add))).toThrow(/native marks/)
    const heavy = { ...stroke, points: Array(250_000).fill(stroke.points[0]!) }
    expect(() => checkProjectionCapacity(doc, overlay, [{ ...op,
        parts: [{ ...part, strokes: Array(10).fill(heavy) }],
    }])).toThrow(/page size/)
    const root = base()
    createRootText(root)
    root.rootTextBlock!.textItems.length = 120_000
    expect(() => checkProjectionCapacity(root, { shapes: [] }, [dense(12_000)])).toThrow(/history/)
    // Each type-2 tree node consumes four records in the merge reader.
    const tombstone = { ...doc.blocks.find(b => b.type === 'sceneLineItem')!, deletedLength: 1, line: null }
    const count = doc.blocks.length + doc.blocks.filter(b => b.type === 'treeNode').length * 3
    for (let i = count; i < 131_070; ++i) doc.blocks.push(tombstone)
    expect(() => checkProjectionCapacity(doc, overlay, [dense(3)])).toThrow(/history/)
    expect(() => checkProjectionCapacity(doc, overlay, [{
        type: 'remove-shape', shapeId: op.shape.shapeId, version: { actor: AUTHOR, ts: 1300 },
    }])).not.toThrow()
})

test('a provisional page after a failed journal write includes pending bytes in the next projection budget', async () => {
    const input = base().serialize()
    const doc = RmDocument.parse(input)
    expect(doc.sourceByteLength).toBe(input.byteLength)
    const session = new OfflineSession({
        revision: 'before', authorUuid: AUTHOR, doc, overlay: { shapes: [] },
        commit: async () => { throw Error('temporary write failure') },
    }, () => {})
    await expect(session.apply([shapeOp('shape:dense', 4, 100)])).rejects.toThrow('temporary write failure')
    const view = session.document
    expect(view.sourceByteLength).toBeUndefined()
    const bytes = view.serialize()
    expect(bytes.byteLength).toBeGreaterThan(input.byteLength + 20_000)
    const next = shapeOp('shape:another')
    if (next.type !== 'upsert-shape') throw Error('Expected projection')
    const stroke = next.parts[0]!.strokes[0]!
    const length = Math.floor(((32 << 20) - input.byteLength - 10 * 192 - 256) / (10 * 14))
    next.parts[0]!.strokes = Array(10).fill({ ...stroke, points: Array(length) })
    expect(() => checkProjectionCapacity(doc, { shapes: [] }, [next])).not.toThrow()
    for (const current of [view, RmDocument.parse(bytes)]) {
        expect(() => checkProjectionCapacity(current, session.currentOverlay, [next])).toThrow(/page size/)
    }
})
