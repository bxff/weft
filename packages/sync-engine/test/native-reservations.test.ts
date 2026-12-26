import { expect, test } from 'bun:test'
import {
    Pen, PenColor, ParagraphStyle, RmDocument, crdtId, crdtIdKey, imageMoveOrigin,
    linearizeRootText, rootTextCharPositions, type Line,
} from '@weft/rm-format'
import { applyOps, layerIdToRef, type LocalOp } from '../src/apply-ops'
import { pageText } from '../src/page-text'

const author = 'ca5e00a0-0000-4000-a000-000000000001'
const tablet = 'fce100aa-0000-4000-a000-000000000002'
const source: Line = {
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.RED, thicknessScale: 2,
    startingLength: 0, moveId: null, timestamp: crdtId(0, 0),
    points: [{ x: 14, y: 60, pressure: 1, speed: 0, width: 10, direction: 0 }],
}

for (const actual of [author, tablet]) {
    const opts = { authorUuid: actual, plannedAuthor: author, clockFloor: 900 }
    test('reserved native IDs keep earlier items and remap layers, lines and image moves for ' + actual, () => {
        const doc = RmDocument.empty(tablet)
        const old = doc.appendLine(source, { authorUuid: author })
        const planned = (n: number) => ({ authorUuid: author, clock: old.itemId.part2 + n })
        const vertices = [0, 0, 0, 0, 40, 0, 1, 0, 40, 30, 1, 1, 0, 30, 0, 1]
        const ops: LocalOp[] = [
            { type: 'create-layer', label: 'New' },
            { type: 'paste-ink', layer: planned(1), source },
            { type: 'insert-image', layer: planned(1), assetUuid: tablet, filename: tablet + '.png', vertices },
            { type: 'move-image', item: planned(7), vertices: vertices.map((n, i) => i % 4 ? n : n + 1) },
            { type: 'remove-ink', items: [planned(0), planned(5)] },
            { type: 'set-layer-visible', layer: planned(1), visible: false },
        ]
        const original = RmDocument.parse(doc.serialize())
        const opsBefore = structuredClone(ops)
        const { nativeIds } = applyOps(doc, { shapes: [] }, ops, opts)
        expect(ops).toEqual(opsBefore)
        expect([...nativeIds!.values()]).toEqual([{ authorUuid: actual, clock: 905 }, { authorUuid: actual, clock: 908 }])
        const page = RmDocument.parse(doc.serialize())
        const slot = page.resolveAuthor(actual)
        expect(page.layers()[1]).toMatchObject({ nodeId: crdtId(slot, 901), visible: false })
        expect(page.blocks.filter(b => b.type === 'sceneLineItem' && b.deletedLength === 1)).toHaveLength(2)
        const [image] = page.blocks.filter(b => b.type === 'sceneImageItem' && !b.deletedLength)
        if (image?.type !== 'sceneImageItem') throw Error('Missing image')
        expect(image.itemId).toEqual(crdtId(slot, 908))
        expect(image.parentId).toEqual(crdtId(slot, 901))
        expect(imageMoveOrigin(image.extraValueData)).toEqual(crdtId(slot, 907))
        applyOps(original, { shapes: [] }, ops, opts)
        expect(original.serialize()).toEqual(page.serialize())
    })

    test('new provisional text writer resolves paragraph and character anchors for ' + actual, () => {
        const doc = RmDocument.empty(tablet)
        const plan = RmDocument.parse(doc.serialize())
        const first: LocalOp = { type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'a🦆\nabc' }] }
        applyOps(plan, { shapes: [] }, [first], { authorUuid: author })
        const keys = rootTextCharPositions(plan.rootTextBlock!.text).map(c => crdtIdKey(c.id))
        applyOps(doc, { shapes: [] }, [first, {
            type: 'edit-root-text', styles: [[keys[2]!, ParagraphStyle.HEADING]],
            inserts: [{ afterKey: keys[3]!, text: 'X' }], deleteKeys: [keys[4]!],
        }], opts)
        const page = RmDocument.parse(doc.serialize())
        expect(pageText(page)).toBe('a🦆\naXc')
        expect(linearizeRootText(page.rootTextBlock!.text)[1]?.style).toBe(ParagraphStyle.HEADING)
        expect(rootTextCharPositions(page.rootTextBlock!.text).every(c =>
            c.id.part1 === page.resolveAuthor(actual) && c.id.part2 > 900)).toBe(true)
        if (actual === tablet) expect(page.authorTable().size).toBe(1)
    })
}

test('reservation cannot lower the page maximum or wrap around the clock limit', () => {
    const doc = RmDocument.empty(tablet)
    const op = { type: 'paste-ink' as const, source }
    applyOps(doc, { shapes: [] }, [op], { authorUuid: author, clockFloor: 1 })
    expect(doc.maxClock()).toBe(14)
    const before = doc.serialize()
    const apply = (clockFloor: number) => applyOps(doc, { shapes: [] }, [op], { authorUuid: tablet, clockFloor })
    for (const value of [NaN, -1, 0.5, 2 ** 48, 2 ** 48 - 3]) {
        expect(() => apply(value)).toThrow(/clock/i)
        expect(doc.serialize()).toEqual(before)
    }
})

test('a paste scans each layer once and mints the same marks as separate appends', () => {
    const doc = RmDocument.empty(tablet)
    const lower = layerIdToRef(doc, doc.defaultLayerId()!)
    const upper = layerIdToRef(doc, doc.createLayer('Upper', { authorUuid: tablet }))
    const old = doc.appendLine(source, { authorUuid: tablet })
    const control = RmDocument.parse(doc.serialize())
    const ops = Array.from({ length: 90 }, (_, i) => ({
        type: 'paste-ink' as const,
        ...(i % 3 === 1 ? { layer: upper } : i % 3 === 2 ? { layer: lower } : {}),
        ...(i % 2 ? { argb: 0xff123456 } : {}),
        source: { ...source, moveId: old.itemId, points: [{ ...source.points[0]!, x: i }] },
    }))
    const unchanged = structuredClone(ops)
    const opts = { authorUuid: author, clockFloor: 900 }
    const expected = ops.map(op => applyOps(control, { shapes: [] }, [op], opts).nativeIds!.get(op))
    let scans = 0, clocks = 0
    const frontier = doc.appendFrontier.bind(doc), clock = doc.maxClock.bind(doc)
    doc.appendFrontier = parent => { scans++; return frontier(parent) }
    doc.maxClock = () => { clocks++; return clock() }
    const result = applyOps(doc, { shapes: [] }, ops, opts)
    expect(ops.map(op => result.nativeIds!.get(op))).toEqual(expected)
    expect(ops).toEqual(unchanged)
    expect(doc.serialize()).toEqual(control.serialize())
    expect(doc.blocks.filter(b => b.type === 'sceneLineItem' && b.line?.moveId)).toHaveLength(0)
    expect(scans).toBe(2)
    expect(clocks).toBeLessThanOrEqual(2)
})

test('a layer creation ends the old paste run and a missing target still rejects the next paste', () => {
    const doc = RmDocument.empty(tablet)
    const home = doc.defaultLayerId()!
    const ops: LocalOp[] = [
        { type: 'paste-ink', source }, { type: 'paste-ink', source },
        { type: 'create-layer', label: 'New' },
        { type: 'paste-ink', source, onNewLayer: true }, { type: 'paste-ink', source },
        { type: 'paste-ink', source, onNewLayer: true },
    ]
    const options = { authorUuid: author, clockFloor: 900 }
    const { nativeIds } = applyOps(doc, { shapes: [] }, ops, options)
    const added = doc.layers()[1]!.nodeId
    expect([...nativeIds!.values()].map(id => id.clock)).toEqual([901, 902, 907, 908, 909])
    expect(doc.blocks.flatMap(b => b.type === 'sceneLineItem' ? [b.parentId] : []))
        .toEqual([home, home, added, home, added])
    const missing = { authorUuid: author, clock: 800 }
    expect(() => applyOps(doc, { shapes: [] }, [
        { type: 'paste-ink', source }, { type: 'paste-ink', source, layer: missing },
    ], options)).toThrow('The selected layer is no longer available')
    expect(() => applyOps(doc, { shapes: [] }, [
        { type: 'paste-ink', source }, { type: 'paste-ink', source, onNewLayer: true },
    ], options)).toThrow('Expected a layer created in this batch')
})
