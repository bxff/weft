import { expect, test } from 'bun:test'
import { RmDocument, Pen, PenColor, crdtIdKey, type CrdtId } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { applyOps, hashStrokes, layerIdToRef, matchesProjectedStroke, type LocalOp } from '../src/apply-ops'
import { RefResolver } from '../src/refs'
import { checkProjectionCapacity } from '../src/projection-capacity'
import { itemRefKey, type ItemRef, type OverlayDocument } from '../src/types'
import { auditOverlay } from './audit-overlay'

const authorUuid = 'dcba0001-0000-4000-a000-000000000001'
const peer = 'dcba0002-0000-4000-a000-000000000002'
const version = (ts: number) => ({ actor: authorUuid, ts })
const shapeId = (name: string) => 'shape:' + name
function draw(name: string, browserIndex: string, ts = 1, parts = ['whole']): Extract<LocalOp, { type: 'upsert-shape' }> {
    return {
        type: 'upsert-shape',
        shape: {
            shapeId: shapeId(name), kind: 'geo', x: 0, y: 0, rotation: 0, coordinateSpace: 'page',
            props: { color: name }, browserIndex, renderRevision: name + ts, version: version(ts),
        },
        parts: parts.map((partKey, i) => ({
            partKey, strokes: [{
                points: polylineToPoints([{ x: 40, y: 10 * i }, { x: 50, y: 20 }], { width: 4 }),
                color: name,
            }],
        })),
    }
}

const order = (name: string, index: string, ts: number) => ({
    type: 'set-browser-index' as const, shapeId: shapeId(name), index, version: version(ts),
})

function fixture() {
    let doc = RmDocument.empty(authorUuid)
    let overlay: OverlayDocument = { shapes: [] }
    const apply = (...ops: LocalOp[]) => {
        const result = applyOps(doc, overlay, ops, { authorUuid })
        expect(auditOverlay(doc, overlay)).toEqual([])
        return result
    }
    const view = () => {
        doc = RmDocument.parse(doc.serialize())
        overlay = JSON.parse(JSON.stringify(overlay))
        expect(auditOverlay(doc, overlay)).toEqual([])
        const refs = new RefResolver(doc)
        const owner = new Map<string, string>()
        for (const shape of overlay.shapes) for (const part of shape.rendered) for (const ref of part.items) {
            const key = itemRefKey(ref)
            expect(owner.has(key)).toBe(false)
            owner.set(key, shape.shapeId.slice(6) + (part.partKey === 'whole' ? '' : '/' + part.partKey))
        }
        return [...doc.tree().walk()].flatMap(([id, mark]) =>
            mark.kind === 'line' ? [owner.get(itemRefKey(refs.toRef(id)!)) ?? 'pen'] : [])
    }
    const items = (name: string) => overlay.shapes.find(s => s.shapeId === shapeId(name))!.rendered.flatMap(p => p.items)
    const line = (item: ItemRef) => doc.findLineItem(new RefResolver(doc).toId(item)!)!
    const pen = () => {
        const sample = doc.blocks.find(b => b.type === 'sceneLineItem')!
        const block = doc.appendLine({ ...sample.line!, color: PenColor.GRAY }, { authorUuid: peer })
        return new RefResolver(doc).toRef(block.itemId)!
    }
    return { get doc() { return doc }, get overlay() { return overlay }, apply, view, items, line, pen }
}

test('insert between blue and red, reorder, undo, redo and reopen retain unaffected native records', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'), draw('red', 'a2'))
    const blue = structuredClone(f.items('blue')[0]!)
    const red = structuredClone(f.line(f.items('red')[0]!))
    f.apply(draw('green', 'a1V'))
    expect(f.view()).toEqual(['blue', 'green', 'red'])
    const green = structuredClone(f.line(f.items('green')[0]!))
    expect(green.leftId).toEqual(f.line(blue).itemId)
    expect(green.rightId).toEqual(red.itemId)
    f.apply(order('blue', 'a3', 2))
    expect(f.view()).toEqual(['green', 'red', 'blue'])
    expect(f.line(blue).deletedLength).toBe(1)
    expect(f.line(f.items('blue')[0]!).line!.moveId).toEqual(f.line(blue).itemId)
    const moved = f.doc.serialize()
    f.apply(order('blue', 'a3', 2), order('blue', 'a4', 3))
    expect(f.doc.serialize()).toEqual(moved)
    for (const [ts, index, expected] of [
        [4, 'a1', ['blue', 'green', 'red']], [5, 'a3', ['green', 'red', 'blue']],
        [6, 'a1Z', ['green', 'blue', 'red']], [7, 'a0', ['blue', 'green', 'red']],
    ] as const) {
        f.apply(order('blue', index, ts))
        expect(f.view()).toEqual([...expected])
        expect(f.line(f.items('blue')[0]!).line!.moveId).toEqual(f.line(blue).itemId)
        expect(f.line(f.items('green')[0]!)).toEqual(green)
        expect(f.line(f.items('red')[0]!)).toEqual(red)
    }
})

test('single and batch projection, edit and reorder keep native ARGB, cap width and provenance together', () => {
    const f = fixture()
    const color = (name: string, index: string, ts: number, argb: number) => {
        const op = draw(name, index, ts)
        const stroke = op.parts[0]!.strokes[0]!
        stroke.argb = argb
        stroke.pen = Pen.FINELINER_2
        stroke.points[1]!.width = 64
        return op
    }
    const check = (op: ReturnType<typeof color>, expected: number[]) => {
        const name = op.shape.shapeId.slice(6)
        const live = f.line(f.items(name)[0]!)
        const line = live.line!
        const stroke = op.parts[0]!.strokes[0]!
        expect(line.color).toBe(PenColor.HIGHLIGHT)
        expect(line.tool).toBe(Pen.FINELINER_2)
        expect(line.thicknessScale).toBe(6)
        expect([...live.extraValueData]).toEqual([0x84, 1, ...expected])
        expect(matchesProjectedStroke(line, stroke, undefined, live.extraValueData)).toBe(true)
        expect(matchesProjectedStroke(line, stroke)).toBe(false)
        for (const extra of [[0x84, 1, 1], [0x84, 1, ...expected, 0], [0xa4, 1, ...expected],
            [0x84, 1, ...expected.slice(0, 3), expected[3]! ^ 1]]) {
            expect(matchesProjectedStroke(line, stroke, undefined, Uint8Array.from(extra))).toBe(false)
        }
        expect(matchesProjectedStroke({ ...line, thicknessScale: 2 }, stroke, undefined, live.extraValueData)).toBe(false)
        return live.itemId
    }
    const clear = color('black', 'a1', 1, 0)
    const solid = color('red', 'a2', 1, 0xff123456)
    f.apply(clear, solid)
    expect(f.view()).toEqual(['black', 'red'])
    const first = check(clear, [0, 0, 0, 0])
    const red = check(solid, [0x56, 0x34, 0x12, 255])
    const half = color('black', 'a1', 2, 0x80000000)
    expect(hashStrokes(clear.parts[0]!.strokes)).not.toEqual(hashStrokes(half.parts[0]!.strokes))
    f.apply(half)
    expect(f.view()).toEqual(['black', 'red'])
    const changed = check(half, [0, 0, 0, 128])
    expect(changed).not.toEqual(first)
    expect(check(solid, [0x56, 0x34, 0x12, 255])).toEqual(red)
    f.apply({ ...color('black', 'a1', 3, 0x80000000), exactProjection: true })
    expect(check(half, [0, 0, 0, 128])).toEqual(changed)
    f.apply(order('black', 'a3', 4))
    expect(f.view()).toEqual(['red', 'black'])
    expect(check(half, [0, 0, 0, 128])).not.toEqual(changed)
    expect(check(solid, [0x56, 0x34, 0x12, 255])).toEqual(red)
})

test('moving several unindexed script shapes together preserves native order across reopen', () => {
    const f = fixture()
    const unindexed = (name: string, ts: number) => {
        const op = draw(name, 'a1', ts)
        delete op.shape.browserIndex
        op.shape.x = ts * 10
        for (const part of op.parts) for (const stroke of part.strokes) for (const p of stroke.points) p.x += ts * 10
        return op
    }
    f.apply(unindexed('red', 1), unindexed('blue', 1))
    const pen = f.pen()
    const untouched = structuredClone(f.line(pen))
    f.apply(unindexed('green', 1), unindexed('black', 1))
    const before = ['red', 'blue', 'pen', 'green', 'black']
    expect(f.view()).toEqual(before)
    f.apply(unindexed('black', 2), unindexed('green', 2), unindexed('blue', 2), unindexed('red', 2))
    expect(f.view()).toEqual(before)
    expect(f.line(pen)).toEqual(untouched)
})

test('mixed peers, file normalization, layer visibility and detached ink leave pen marks in place', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const pen = f.pen()
    const untouched = structuredClone(f.line(pen))
    f.apply(draw('red', 'a3'))
    f.doc.normalizeLayout()
    const layer = layerIdToRef(f.doc, f.doc.createLayer('Upper', { authorUuid: peer }))
    f.apply({ ...draw('black', 'a0'), layer }, { type: 'set-layer-visible', layer, visible: false })
    f.apply({ ...draw('green', 'a2'), paint: { before: pen, rank: 1 } })
    expect(f.view()).toEqual(['blue', 'green', 'pen', 'red', 'black'])
    f.apply({ ...order('red', 'a0', 2), paint: { before: f.items('blue')[0]!, rank: 0 } })
    expect(f.view()).toEqual(['red', 'blue', 'green', 'pen', 'black'])
    f.apply({ ...order('blue', 'a8', 3), paint: { before: null, rank: 99 } })
    expect(f.view()).toEqual(['red', 'green', 'pen', 'blue', 'black'])
    const dark = f.overlay.shapes.find(s => s.shapeId === shapeId('black'))!
    dark.state = 'detached'
    const before = f.doc.serialize()
    f.apply(order('black', 'a9', 5))
    expect(f.doc.serialize()).toEqual(before)
    expect(f.line(pen)).toEqual(untouched)
    expect(f.doc.layers()[1]!.visible).toBe(false)
})

test('a partial re-projection stays below other objects and preserves its live prefix', () => {
    const f = fixture()
    const parts = ['fill:0', 'contour:0', 'label:glyph:0']
    const expected = ['blue/fill:0', 'blue/contour:0', 'blue/label:glyph:0', 'pen', 'red']
    f.apply(draw('blue', 'a1', 1, parts))
    f.pen()
    f.apply(draw('red', 'a3'))
    const fill = f.items('blue')[0]!
    const prior = f.items('blue')[2]!
    const changed = draw('blue', 'a1', 2, parts)
    changed.parts[2]!.strokes[0]!.color = 'red'
    f.apply(changed)
    expect(f.view()).toEqual(expected)
    expect(f.items('blue')[0]).toEqual(fill)
    expect(f.line(prior).deletedLength).toBe(1)
    f.apply(order('blue', 'a5', 3))
    expect(f.view()).toEqual(['pen', 'red', ...expected.slice(0, 3)])
    f.apply(order('blue', 'a0', 4))
    expect(f.view()).toEqual(['pen', ...expected.slice(0, 3), 'red'])
})

test('insert anywhere among five parts without retiring their strokes or changing either paint order', () => {
    const parts = ['fill:0', 'fill:1', 'contour:0', 'label:glyph:0', 'label:glyph:1']
    for (let mask = 1; mask < 64; mask++) {
        const f = fixture()
        const base = draw('blue', 'a1', 1, parts)
        const edge = base.parts[2]!
        edge.strokes.push(structuredClone(edge.strokes[0]!))
        f.apply(base)
        const loose = f.pen()
        f.apply(draw('red', 'a3'))
        const before = f.items('blue')
        const op = structuredClone(base)
        op.shape = draw('blue', 'a1', 2).shape
        for (let i = parts.length; i >= 0; i--) if (mask & (1 << i)) {
            op.parts.splice(i, 0, draw('green', 'a1', 2, ['new:' + i]).parts[0]!)
        }
        const count = f.doc.blocks.length
        f.apply(op)
        const names = op.parts.flatMap(p => p.strokes.map(() => 'blue/' + p.partKey))
        expect(f.view()).toEqual([...names, 'pen', 'red'])
        const after = f.items('blue')
        expect(f.doc.blocks.length - count).toBe(after.length - before.length)
        expect(after.filter((_, i) => !names[i]!.startsWith('blue/new:'))).toEqual(before)
        const file = f.doc.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line ? [b.itemId] : [])
        expect(file).toEqual([...after, loose, ...f.items('red')].map(ref => f.line(ref).itemId))
    }
})

function addingFill() {
    const f = fixture()
    const outline = draw('blue', 'a1', 1, ['contour', 'label'])
    outline.parts[0]!.strokes[0]!.argb = 0xff123456
    f.apply(outline)
    const edit = draw('blue', 'a1', 2, ['fill'])
    edit.parts.push(...structuredClone(outline.parts))
    return { f, edit, edge: f.items('blue')[0]!, label: f.items('blue')[1]! }
}

test('only insert into a complete, stationary projection with matching source and native payload', () => {
    for (const bad of ['erased', 'unknown', 'hash', 'point', 'width', 'color', 'moved', 'layer', 'reordered', 'removed', 'changed']) {
        const { f, edit, edge, label } = addingFill()
        const old = f.line(edge)
        if (bad === 'erased') f.doc.tombstone(old.itemId)
        if (bad === 'unknown') old.extraData = Uint8Array.of(1)
        if (bad === 'hash') f.overlay.shapes[0]!.rendered[0]!.contentHash = 'v1'
        if (bad === 'point') old.line!.points[0]!.x++
        if (bad === 'width') old.line!.points[0]!.width++
        if (bad === 'color') old.extraValueData[2] = 0
        if (bad === 'moved') edit.shape.browserIndex = 'a5'
        if (bad === 'layer') edit.onNewLayer = true
        if (bad === 'reordered') edit.parts.push(edit.parts.splice(1, 1)[0]!)
        if (bad === 'removed') edit.parts.splice(1, 1)
        if (bad === 'changed') edit.parts[1]!.strokes[0]!.argb = 0xffabcdef
        if (edit.onNewLayer) f.apply({ type: 'create-layer', label: 'second' }, edit)
        else f.apply(edit)
        expect(f.line(label).deletedLength, bad).toBe(1)
        expect(f.line(edge).deletedLength, bad).toBe(1)
        expect(f.view()).toEqual(edit.parts.map(p => 'blue/' + p.partKey))
    }
})

test('a normalized or interleaved file cannot put a new fill above old ink', () => {
    for (const split of [false, true]) {
        const { f, edit, edge, label } = addingFill()
        const pen = f.pen()
        const blocks = f.doc.blocks
        const a = blocks.indexOf(f.line(split ? label : edge))
        const b = blocks.indexOf(f.line(split ? pen : label))
        ;[blocks[a], blocks[b]] = [blocks[b]!, blocks[a]!]
        expect(f.view()).toEqual(['blue/contour', 'blue/label', 'pen'])
        f.apply(edit)
        expect(f.view()).toEqual(['blue/fill', 'blue/contour', 'blue/label', 'pen'])
        const file = f.doc.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line ? [b.itemId] : [])
        expect(file).toEqual([...f.items('blue'), pen].map(ref => f.line(ref).itemId))
    }
})

test('a native edit or release of the same marks in this batch keeps the established allocation', () => {
    for (const action of ['remove', 'transform', 'release']) {
        const { f, edit, label } = addingFill()
        const op: LocalOp = action === 'remove' ? { type: 'remove-ink', items: [label] } :
            action === 'transform' ? { type: 'transform-ink', items: [{ ref: label, points: [] }] } :
                { type: 'release-shape', shapeId: edit.shape.shapeId, version: version(3) }
        f.apply(edit, op)
        expect(f.line(label).deletedLength).toBe(1)
        expect(f.view()).toEqual(action === 'release' ? ['pen', 'pen', 'pen'] : ['blue/fill', 'blue/contour', 'blue/label'])
    }
})

test('appending a stale erase to a pending fill plus paste cannot redirect a provisional move', () => {
    const { f, edit, label } = addingFill()
    const paste: LocalOp = { type: 'paste-ink', source: structuredClone(f.line(label).line!) }
    const trial = RmDocument.parse(f.doc.serialize())
    const loose = applyOps(trial, structuredClone(f.overlay), [edit, paste], { authorUuid }).nativeIds!.get(paste)!
    const move = { ref: loose, points: paste.source.points.map(p => ({ ...p, x: 77 })) }
    const result = f.apply(edit, paste, { type: 'remove-ink', items: [label] }, { type: 'transform-ink', items: [move] })
    expect(f.line(loose).deletedLength).toBe(1)
    expect(f.line(result.nativeIds!.get(move)!).line!.points[0]!.x).toBe(77)
    expect(f.view()).toEqual(['blue/fill', 'blue/contour', 'blue/label', 'pen'])
})

test('duplicate part names fail before any batch mutations', () => {
    const { f, edit } = addingFill()
    const snapshot = f.doc.serialize()
    const old = structuredClone(f.overlay)
    edit.parts.push(edit.parts[1]!)
    expect(() => f.apply(draw('green', 'a2'), edit)).toThrow(/duplicate projected part/i)
    expect(f.overlay).toEqual(old)
    expect(f.doc.serialize()).toEqual(snapshot)
})

test('reverse allocation and equal fractional keys use shape ID, never a future neighbor', () => {
    const f = fixture()
    f.apply(draw('red', 'a4'), draw('green', 'a1'), draw('blue', 'a1'), draw('black', 'a0'))
    expect(f.view()).toEqual(['black', 'blue', 'green', 'red'])
    const ids = new Set<string>(['0:0'])
    const lines = f.doc.blocks.filter(b => b.type === 'sceneLineItem').sort((a, b) => a.itemId.part2 - b.itemId.part2)
    for (const line of lines) {
        for (const neighbor of [line.leftId, line.rightId] as CrdtId[]) expect(ids.has(crdtIdKey(neighbor))).toBe(true)
        ids.add(crdtIdKey(line.itemId))
    }
    f.apply(order('black', 'a9', 2), order('red', 'a0', 2))
    expect(f.view()).toEqual(['red', 'blue', 'green', 'black'])
})

test('local grouped children order by ancestor slots and sibling index', () => {
    const f = fixture()
    const group = draw('group', 'a2', 1, [])
    group.shape.kind = 'group'
    const child = (name: string, index: string) => {
        const op = draw(name, index)
        op.shape.parentId = group.shape.shapeId
        return op
    }
    f.apply(draw('blue', 'a1'), draw('red', 'a3'), group, child('green', 'a0'), child('black', 'a9'))
    expect(f.view()).toEqual(['blue', 'green', 'black', 'red'])
    f.apply(order('black', 'Zz', 2))
    expect(f.view()).toEqual(['blue', 'black', 'green', 'red'])
    f.apply(order('group', 'a0', 3))
    expect(f.view()).toEqual(['black', 'green', 'blue', 'red'])
})

test('a stale order supplied during a newer redraw cannot override the accepted native slot', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'), draw('red', 'a2'))
    f.apply(order('red', 'a9', 25))
    const changed = draw('red', 'a0', 5)
    changed.shape.browserIndexVersion = version(3)
    changed.paint = { rank: 0, before: f.items('blue')[0]! }
    changed.parts[0]!.strokes[0]!.points[0]!.x++
    f.apply(changed)
    expect(f.view()).toEqual(['blue', 'red'])
    expect(f.overlay.shapes.find(s => s.shapeId === shapeId('red'))!.browserIndex).toBe('a9')
})

test('an exact edit cannot replace or silently claim an opaque predecessor even when part hashes agree', () => {
    for (const field of ['header', 'tail', 'v1', 'future', 'wrong tag', 'truncated', 'trailing', 'missing']) {
        const f = fixture()
        const mark = (ts: number) => {
            const op = draw('red', 'a1', ts)
            op.parts[0]!.strokes[0]!.argb = 0xff62c6ed
            return op
        }
        f.apply(mark(1))
        const line = f.line(f.items('red')[0]!)
        if (field === 'header') line.headerExtension = Uint8Array.of(0x14, 1)
        if (field === 'tail') line.extraData = Uint8Array.of(0x14, 2)
        if (field === 'v1') line.version.current = 1
        if (field === 'future') line.version.current = 3
        if (field === 'wrong tag') line.extraValueData[0] = 0xa4
        if (field === 'truncated') line.extraValueData = line.extraValueData.slice(0, 5)
        if (field === 'trailing') line.extraValueData = Uint8Array.of(...line.extraValueData, 0)
        if (field === 'missing') line.extraValueData = new Uint8Array()
        const original = structuredClone(f.doc.blocks)
        const overlay = structuredClone(f.overlay)
        for (const changed of [false, true]) {
            const op = mark(2)
            if (changed) op.parts[0]!.strokes[0]!.points[0]!.x++
            expect(() => f.apply({ ...op, exactProjection: true }), field).toThrow(/unsupported encoding/)
            expect(f.doc.blocks).toEqual(original)
            expect(f.overlay).toEqual(overlay)
        }
    }
})

test('a legacy named Marker retains its accepted paint through order changes until the first content edit', () => {
    const f = fixture()
    const legacy = draw('red', 'a1')
    f.apply(legacy, draw('blue', 'a2'))
    const old = f.line(f.items('red')[0]!)
    expect(old.line!.tool).toBe(Pen.MARKER_2)
    expect(old.line!.color).toBe(PenColor.RED)
    expect(old.extraValueData.length).toBe(0)
    expect(f.view()).toEqual(['red', 'blue'])
    f.apply(order('red', 'a3', 2))
    expect(f.view()).toEqual(['blue', 'red'])
    const ordered = f.line(f.items('red')[0]!)
    expect(ordered.line!.points).toEqual(old.line!.points)
    expect(ordered.line!.tool).toBe(Pen.MARKER_2)
    expect(ordered.line!.color).toBe(PenColor.RED)
    expect(ordered.extraValueData.length).toBe(0)
    expect(f.overlay.shapes.find(s => s.shapeId === 'shape:red')?.renderRevision).toBe(legacy.shape.renderRevision)
    const update = draw('red', 'a3', 3)
    const stroke = update.parts[0]!.strokes[0]!
    stroke.pen = Pen.FINELINER_2
    stroke.argb = 0xffe16919
    f.apply(update)
    expect(f.view()).toEqual(['blue', 'red'])
    const repainted = f.line(f.items('red')[0]!)
    expect(repainted.line!.tool).toBe(Pen.FINELINER_2)
    expect([...repainted.extraValueData]).toEqual([0x84, 1, 0x19, 0x69, 0xe1, 0xff])
})

test('the history budget includes moved projections and their descendants, with room to undo a rejected move', () => {
    const f = fixture()
    const group = draw('group', 'a1', 1, [])
    group.shape.kind = 'group'
    const child = draw('green', 'a0', 1, ['fill', 'dashes', 'edge'])
    child.shape.parentId = group.shape.shapeId
    f.apply(group, child, draw('red', 'a2'))
    expect(f.view()).toEqual(['green/fill', 'green/dashes', 'green/edge', 'red'])
    const move = { ...order('green', 'a3', 2), paint: { before: null, rank: 2 } }
    const reorder = order('group', 'a4', 2)
    const source = f.doc.serialize()
    for (const op of [move, reorder]) {
        const candidate = RmDocument.parse(source)
        const baseline = candidate.blocks.length
        applyOps(candidate, structuredClone(f.overlay), [op], { authorUuid })
        expect(candidate.blocks.length - baseline).toBe(3)
    }
    const page = f.doc
    const count = page.blocks.reduce((n, b) => n + (b.type === 'treeNode' ? 4 : 1), 0)
    // Model retained historical records without allocating any page samples.
    const retained = page.blocks.find(b => b.type === 'pageInfo')!
    for (let i = count; i < 131_070; i++) page.blocks.push(retained)
    const original = structuredClone(f.overlay)
    for (const op of [move, reorder]) {
        expect(() => checkProjectionCapacity(page, f.overlay, [op])).toThrow(/history/)
    }
    expect(() => checkProjectionCapacity(page, f.overlay, [order('group', 'a1', 3)])).not.toThrow()
    const opacity = { type: 'set-opacity' as const, shapeId: child.shape.shapeId, opacity: 1, version: version(4) }
    expect(() => checkProjectionCapacity(page, f.overlay, [order('green', 'a0', 3), opacity])).not.toThrow()
    const restored = structuredClone(child)
    restored.shape.version = version(4)
    restored.shape.browserIndexVersion = version(4)
    expect(() => checkProjectionCapacity(page, f.overlay, [restored, opacity])).not.toThrow()
    expect(f.overlay).toEqual(original)
    for (const shape of original.shapes) delete shape.browserIndex
    const undo = { ...order('green', 'a0', 4), paint: { before: f.items('red')[0]!, rank: 1 } }
    expect(() => checkProjectionCapacity(page, original, [undo, opacity])).not.toThrow()
    expect(() => checkProjectionCapacity(page, original, [{ ...restored, paint: undo.paint }])).not.toThrow()
    expect(() => checkProjectionCapacity(page, original, [move])).toThrow(/history/)
    // Replacing the child already includes the fresh ink in the new slot.
    const fewer = draw('green', 'a1', 3, ['fill', 'edge'])
    fewer.shape.parentId = group.shape.shapeId
    expect(() => checkProjectionCapacity(page, f.overlay, [fewer, reorder])).not.toThrow()
})
