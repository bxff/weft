import { expect, test } from 'bun:test'
import { addInkGroup } from '../../../fixtures/text-group'
import { Schema } from 'effect'
import { decode } from 'fast-png'
import { createRootText, DataStream, encodeStyleExtra, END_MARKER, Pen, PenColor, RmDocument, setParagraphStyle, TagType } from '../../../packages/rm-format/src/index'
import { RefResolver } from '../../../packages/sync-engine/src/refs'
import { RM_SCALE } from '../../../packages/rm-ink/src/pen'
import { parseTextPage } from '../../../packages/sync-engine/src/page-text'
import { describeStroke, render, scene, viewport } from '../src/scene'

async function fixture(name = 'ferrari-bridge-real-page') {
    const bytes = await Bun.file(new URL('../../../fixtures/' + name + '.rm', import.meta.url)).bytes()
    return { doc: parseTextPage(bytes, true), overlay: { shapes: [] }, source: undefined, template: 'Blank' }
}

test('the default view includes real ink below the first screen and reports native image corners', async () => {
    const page = await fixture()
    const { geometry, warnings } = scene(page)
    expect(warnings).toEqual([])
    expect(geometry.paperSize).toEqual([1404, 1872])
    expect(geometry.bounds).toEqual({ left: -936, top: 0, right: 936, bottom: 2954 })
    expect(geometry.inkBounds!.bottom).toBeGreaterThan(2160)
    const result = render(page)
    expect(result.viewport).toEqual(geometry.defaultViewport)
    expect(result.bounds).toEqual(geometry.bounds)
    expect(result.complete).toBe(true)
    const image = decode(Buffer.from(result.png, 'base64'))
    expect(image.data.some(n => n < 255)).toBe(true)
    const crop = { x: -590.5, y: 2150.25, width: 120, height: 60, scale: 0.5 }
    expect(render(page, crop).bounds).toEqual({ left: -590.5, top: 2150.25, right: -350.5, bottom: 2270.25 })
})

test('repeated native scene sizes fit the same sheet in either file order', async () => {
    for (const first of [true, false]) {
        const page = await fixture()
        const info = page.doc.blocks.find(b => b.type === 'sceneInfo')!
        // The older size layout has no trailing stamped field.
        info.extraData = new Uint8Array()
        const index = page.doc.blocks.indexOf(info)
        page.doc.blocks.splice(index + Number(first), 0, { ...info, paperSize: [2160, 1620] })
        const doc = parseTextPage(page.doc.serialize(), true)
        expect(doc.blocks.filter(b => b.type === 'sceneInfo')).toHaveLength(2)
        const { geometry } = scene({ ...page, doc })
        expect(geometry.paperSize).toEqual([2160, 1620])
        expect(geometry.bounds).toMatchObject({ left: -1080, right: 1080 })
    }
})

test('moving all ink to the right keeps the same page frame on classic and Pro notebooks', async () => {
    const page = await fixture()
    for (const stroke of scene(page).strokes) for (const point of stroke.line.points) {
        point.x += 650
        point.y += 3000
    }
    const classic = scene(page).geometry
    expect(classic.bounds.left).toBe(-936)
    expect(classic.bounds.right).toBe(936)
    expect(classic.bounds.bottom).toBeGreaterThan(5500)
    expect(Schema.is(viewport)(classic.defaultViewport)).toBe(true)
    const info = page.doc.blocks.find(b => b.type === 'sceneInfo')!
    info.paperSize = [1620, 2160]
    expect(scene(page).geometry.bounds.left).toBe(-1080)
    const zoom = { centerX: 13, pageWidth: 1250, pageHeight: 6000 }
    const source = { docType: 'pdf' as const, fileIndex: 0, pdfId: 'private', zoom }
    const pdf = scene({ ...page, source })
    expect(pdf.geometry.bounds).toEqual({ left: -625, top: 0, right: 625, bottom: 6000 })
    expect(pdf.geometry.source).toEqual({ type: 'pdf', fileIndex: 0, zoom })
    expect(pdf.complete).toBe(false)
    expect(pdf.warnings.join(' ')).toContain('PDF')
    expect(scene({ ...page, source: { ...source, fileIndex: null } }).complete).toBe(true)
})

test('a detached projection stays protected and legacy browser coordinates are unknown', async () => {
    const page = await fixture()
    const first = scene(page).strokes[0]!
    const shape = {
        shapeId: 'shape:arrow', kind: 'arrow' as const, props: {}, state: 'detached' as const,
        x: 15 * RM_SCALE, y: 27 * RM_SCALE, rotation: 1, version: { ts: 1, actor: 'a' },
        renderRevision: '1', rendered: [{ partKey: 'whole', items: [first.ref!], contentHash: '1' }],
    }
    const legacy = scene({ ...page, overlay: { shapes: [shape] } })
    expect(legacy.shapes[0]).toMatchObject({ strokeIds: [first.id], bounds: first.bounds, x: null, y: null })
    expect(describeStroke(legacy.strokes[0]!)).toMatchObject({ shapeId: shape.shapeId, editable: false })
    const current = scene({ ...page, overlay: { shapes: [{ ...shape, coordinateSpace: 'page' }] } })
    expect(current.shapes[0]!.x).toBeCloseTo(15)
    expect(current.shapes[0]!.y).toBeCloseTo(27)
    expect(current.strokes).toHaveLength(7)
    expect(current.strokes[1]!.editable).toBe(true)
})

test('a native list marker can be the only visible content in a text column', () => {
    const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
    for (const [style, indent, size, marker] of [
        [1, undefined, undefined, false], [2, undefined, undefined, false],
        [4, undefined, undefined, true], [6, undefined, undefined, true], [9, undefined, undefined, true],
        [10, undefined, undefined, true], [1, 0, undefined, true], [7, undefined, 1, false],
    ] as const) {
        const page = RmDocument.empty(authorUuid)
        createRootText(page)
        const extra = size === undefined ? undefined : encodeStyleExtra({ size })
        setParagraphStyle(page, END_MARKER, style, {
            authorUuid, ...(indent !== undefined && { indent }), ...(extra && { extra }),
        })
        const doc = parseTextPage(page.serialize(), true)
        const result = render({ doc, overlay: { shapes: [] }, source: undefined, template: 'Blank' },
            { x: -468, y: 234, width: 128, height: 90, scale: 1 })
        expect(result.complete).toBe(!marker)
        expect(result.warnings).toEqual(marker ? ['Native typed text omitted.'] : [])
    }
})

test('text, template, unsupported ink and opaque records do not silently become editable ink', async () => {
    const typed = await fixture('ferrari-text-sizes-numbered')
    const text = render({ ...typed, template: 'Grid' }, { x: 0, y: 0, width: 32, height: 32, scale: 1 })
    expect(text.complete).toBe(false)
    expect(text.warnings.join(' ')).toMatch(/typed text.*template/)
    const page = await fixture()
    const first = scene(page).strokes[0]!
    const block = page.doc.findLineItem(new RefResolver(page.doc).toId(first.ref!)!)
    if (block?.type !== 'sceneLineItem' || !block.line) throw Error('Missing line')
    block.extraValueData = new Uint8Array([1, 2, 3])
    expect(scene(page).strokes[0]!.editable).toBe(false)
    block.extraValueData = new Uint8Array()
    for (const tool of [Pen.ERASER, Pen.ERASER_AREA, Pen.ZOOM, Pen.SELECTION, Pen.MASKED_ERASER]) {
        block.line.tool = tool
        const saved = scene(page)
        expect(saved.strokes[0]!.editable).toBe(false)
        expect(saved.omitted).toBe(0)
    }
    block.line.tool = Pen.UNDEFINED
    const view = scene(page)
    expect(view.strokes[0]!.editable).toBe(false)
    expect(view.omitted).toBe(1)
    expect(view.warnings.join(' ')).toContain('Unsupported')
})

test('only a complete standalone custom color field can be moved as native ink', async () => {
    const page = await fixture()
    const first = scene(page).strokes[0]!
    const block = page.doc.findLineItem(new RefResolver(page.doc).toId(first.ref!)!)
    if (block?.type !== 'sceneLineItem' || !block.line) throw Error('Missing line')
    const data = new DataStream()
    data.writeTag(8, TagType.Byte4)
    data.writeUint32(0x80aabbcc)
    const tag = data.getBytes()
    block.line.color = PenColor.HIGHLIGHT
    block.extraValueData = tag
    expect(scene(page).strokes[0]).toMatchObject({ editable: true, argb: 0x80aabbcc })
    for (const extra of [new Uint8Array(), tag.subarray(0, 5), new Uint8Array([...tag, 1]), new Uint8Array(6)]) {
        block.extraValueData = extra
        expect(scene(page).strokes[0]!.editable).toBe(false)
    }
    block.extraValueData = tag
    block.line.color = PenColor.BLACK
    expect(scene(page).strokes[0]!.editable).toBe(false)
})

test('an older solid line can be previewed while a textured segment requires a private mask', async () => {
    const page = await fixture()
    const first = scene(page).strokes[0]!
    const block = page.doc.findLineItem(new RefResolver(page.doc).toId(first.ref!)!)
    if (block?.type !== 'sceneLineItem' || !block.line) throw Error('Missing line')
    block.line.tool = Pen.BALLPOINT_1
    for (const p of block.line.points) p.pressure = 204
    expect(scene(page).omitted).toBe(0)
    expect(scene(page).strokes[0]!.editable).toBe(false)
    block.line.points[1]!.pressure--
    expect(scene(page).omitted).toBe(1)
})

test('a very tall page warns if the bounded overview clips visible ink', async () => {
    const page = await fixture()
    for (const stroke of scene(page).strokes) for (const point of stroke.line.points) point.y += 40000
    const result = render(page)
    expect(Schema.is(viewport)(result.viewport)).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.warnings.join(' ')).toContain('additional crops')
})

test('saved erasers restore the right group in PNG previews and stay read-only', () => {
    const authorUuid = '88d9ec19-979a-4d44-8056-bfd889d42f93'
    const doc = RmDocument.empty(authorUuid)
    const point = (x: number, y: number, width: number) => ({ x, y, width, speed: 0, pressure: 128, direction: 0 })
    const blue = doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, thicknessScale: 2, startingLength: 0,
        timestamp: END_MARKER, moveId: null, points: [point(10, 50, 40), point(70, 50, 40)],
    }, { authorUuid })
    const parentId = addInkGroup(doc, authorUuid).nodeId
    doc.appendLine({ ...blue.line!, color: PenColor.RED }, { authorUuid, parentId })
    const erase = { ...blue.line!, tool: Pen.ERASER, color: PenColor.BLACK, points: [point(30, 50, 20), point(30, 60, 20)] }
    const inner = doc.appendLine(erase, { authorUuid, parentId })
    const page = () => ({ doc: RmDocument.parse(doc.serialize()), template: 'Blank', source: undefined, overlay: { shapes: [] } })
    const center = () => {
        const png = render(page(), { x: 0, y: 20, width: 80, height: 60, scale: 1 })
        expect(png.complete).toBe(true)
        const { data } = decode(Buffer.from(png.png, 'base64'))
        const offset = (30 * 80 + 30) * 4
        return [...data.slice(offset, offset + 4)]
    }
    const { strokes } = scene(page())
    expect(strokes.map(s => s.editable)).toEqual([true, false, false])
    expect(strokes[2]!.supported).toBe(true)
    expect(strokes[2]!.layer).toBe(strokes[0]!.layer)
    expect(center()).toEqual([0, 0, 255, 255])
    doc.tombstone(inner.itemId)
    expect(center()).toEqual([255, 0, 0, 255])
    doc.appendLine(erase, { authorUuid })
    expect(center()).toEqual([255, 255, 255, 255])
})
