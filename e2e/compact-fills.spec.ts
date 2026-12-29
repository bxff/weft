import { expect } from '@playwright/test'
import { RmDocument, Pen } from '../packages/rm-format/src/index'
import { sequenceAuthors } from '../packages/rm-format/src/crdt-sequence'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

test('solid geometry keeps its silhouette, native elements and editable sources through a fresh client', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Solid edges')
    await openEditor(page, 'Solid edges')
    const { kinds, target } = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        type Geo = Extract<ReturnType<typeof editor.getCurrentPageShapes>[number], { type: 'geo' }>
        const schema = editor.getShapeUtil('geo').constructor as unknown as {
            props: { geo: { values: Geo['props']['geo'][] } }
        }
        const kinds = [...schema.props.geo.values]
        const viewport = editor.getViewportScreenBounds()
        editor.setCamera({ x: viewport.w / 1.4, y: 56, z: 0.7 }, { immediate: true })
        editor.run(() => {
            for (const [i, geo] of kinds.entries()) {
                editor.createShape({ id: ('shape:solid-' + i) as ShapeId, type: 'geo',
                    x: -424 + (i % 4) * 216, y: 72 + Math.floor(i / 4) * 216,
                    props: { geo, w: 200, h: 200, fill: 'fill', dash: 'none', color: 'black' } })
            }
        })
        editor.selectNone()
        return { kinds, target: 'shape:solid-' + (kinds.length - 1) }
    })
    expect(kinds).toHaveLength(20)
    const initial = await downloadProjection(page)
    // The same unjoined 20 silhouettes wrote 1,735 native lines and 12,660 samples.
    expect(initial.strokes.length).toBeLessThanOrEqual(80)
    expect(initial.bytes.length).toBeLessThan(205_000)
    expect(initial.strokes.reduce((n, s) => n + s.line.points.length, 0)).toBe(12_660)
    const { sdk, native, width, height } = await comparePaint(page, initial.strokes,
        { left: -432, top: 64, w: 864, h: 1080 })
    const cells = kinds.map(geo => ({ geo, both: 0, either: 0, error: 0 }))
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const offset = (x + y * width) * 4 + 1
        const a = sdk[offset]!, b = native[offset]!
        const cell = cells[Math.floor(y * 5 / height) * 4 + Math.floor(x * 4 / width)]!
        if (a < 140 && b < 140) cell.both++
        if (a < 140 || b < 140) cell.either++
        cell.error += Math.abs(a - b)
    }
    await test.info().attach('Solid fill comparison at the SDK camera', {
        body: JSON.stringify(cells), contentType: 'application/json',
    })
    for (const cell of cells) {
        expect(cell.both, cell.geo).toBeGreaterThan(3000)
        expect(cell.both / cell.either, cell.geo).toBeGreaterThan(0.97)
    }
    expect(initial.strokes.every(s => s.line.tool === Pen.FINELINER_2)).toBe(true)
    await syncEditor(page)
    await button(page, 'Close').click()
    // A second writer can renumber the page's author slots. Compare the
    // persistent identity of every mark along with its order and full ink.
    function stable(page: typeof initial) {
        const authors = sequenceAuthors(RmDocument.parse(page.bytes, { strictFraming: true }).blocks)
        const key = (id: typeof page.strokes[number]['id']) => {
            const author = authors.get(id.part1)
            if (!author) throw Error('Missing native author')
            return { author, counter: id.part2 }
        }
        return page.strokes.map(({ id, line, ...ink }) => ({
            id: key(id), ...ink, line: { ...line, timestamp: key(line.timestamp) },
        }))
    }
    const original = stable(initial)
    let changed: typeof original = []
    await freshEditor(browser, key, 'Solid edges', async other => {
        expect(stable(await downloadProjection(other))).toEqual(original)
        const source = await other.evaluate(id => {
            const { editor } = window as unknown as Debug
            const shape = editor.getShape(id as ShapeId)
            if (shape?.type !== 'geo') throw Error('Lost editable geometry')
            editor.updateShape({ id: shape.id, type: 'geo', props: { color: 'red' } })
            return shape.props.geo
        }, target)
        expect(source).toBe(kinds.at(-1)!)
        const updated = await downloadProjection(other)
        changed = stable(updated)
        const firstChanged = changed.findIndex(s => s.argb === 0xffe03131)
        expect(firstChanged).toBeGreaterThan(0)
        expect(changed).toHaveLength(initial.strokes.length)
        expect(initial.strokes.length - firstChanged).toBeLessThanOrEqual(10)
        expect(changed.slice(0, firstChanged)).toEqual(original.slice(0, firstChanged))
        expect(changed.slice(firstChanged).every(s => s.argb === 0xffe03131)).toBe(true)
        const blocks = RmDocument.parse(updated.bytes, { strictFraming: true }).blocks
        const records = blocks.filter(block => block.type === 'sceneLineItem')
        expect(records.length).toBeGreaterThan(changed.length)
        expect(records.length - changed.length).toBeLessThanOrEqual(10)
    })
    await freshEditor(browser, key, 'Solid edges', async other => {
        expect(stable(await downloadProjection(other))).toEqual(changed)
        const colors = await other.evaluate(() => (window as unknown as Debug).editor.getCurrentPageShapes()
            .flatMap(shape => shape.type === 'geo' ? [shape.props.color] : []))
        expect(colors).toHaveLength(kinds.length)
        expect(colors.filter(c => c === 'red')).toHaveLength(1)
    })
})
