import { expect } from '@playwright/test'
import { createItem, createLibrary, test } from './notebook'
import {
    comparePaint, downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId,
} from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

test('small arrowheads retain the ends of clipped pattern dashes through a fill edit and reopen', async ({ page, browser }) => {
    // Edited row 143 of the persisted arrow pairs, in opaque blue so the
    // pattern is distinguishable from the paper in a browser screenshot.
    const key = await createLibrary(page)
    await createItem(page, 'Head patterns')
    await openEditor(page, 'Head patterns')
    const id = 'shape:cross-arrow-143'
    const { tips, hatch } = await page.evaluate(name => {
        const id = name as ShapeId
        const { editor } = window as unknown as Debug
        const start = { x: 0, y: 0 }, end = { x: 128.35, y: 105.8 }
        editor.createShape({ id, type: 'arrow', x: -99.596, y: 177.439, rotation: -0.178, props: {
            start, end, bend: -77.05, kind: 'arc', size: 's', scale: 1.4, color: 'blue',
            arrowheadStart: 'triangle', arrowheadEnd: 'dot', fill: 'pattern', dash: 'draw',
        } })
        const t = editor.getShapePageTransform(id)
        return {
            tips: [start, end].map(p => {
                const { x, y } = t.applyToPoint(p)
                return { x, y }
            }),
            hatch: parseInt(editor.getCurrentTheme().colors.light.blue.pattern.slice(1), 16) + 0xff000000,
        }
    }, id)
    const capture = async () => {
        const { strokes } = await downloadProjection(page)
        const images = []
        for (const { x, y } of tips) {
            await page.evaluate(({ x, y }) => {
                const { editor } = window as unknown as Debug
                const v = editor.getViewportScreenBounds()
                editor.setCamera({ x: v.w / 16 - x, y: v.h / 16 - y, z: 8 }, { immediate: true })
            }, { x, y })
            await expect(page.getByTestId('ready-pattern-fill-defs').first()).toBeAttached()
            images.push(await comparePaint(page, strokes, { left: x - 13, top: y - 13, w: 26, h: 26 }))
        }
        return { images, wires: strokes.filter(s => s.argb === hatch) }
    }
    const pattern = await capture()
    expect(pattern.wires.length).toBeGreaterThan(1)
    expect(pattern.wires.length).toBeLessThan(11)
    expect(pattern.wires.reduce((n, s) => n + s.line.points.length, 0)).toBe(22)
    const change = (fill: 'pattern' | 'semi') => page.evaluate(({ id, fill }) => {
        const { editor } = window as unknown as Debug
        editor.updateShape({ id: id as ShapeId, type: 'arrow', props: { fill } })
    }, { id, fill })
    await change('semi')
    const paper = await capture()
    expect(paper.wires).toHaveLength(0)
    // Isolate the pattern by comparing the same arrow against paper in
    // each renderer. Only grade the light interior, away from the outline.
    const cells = pattern.images.map((a, i) => {
        const b = paper.images[i]!
        expect(a.z).toBe(8)
        expect(b.z).toBe(a.z)
        let sdk = 0, native = 0, both = 0
        for (let k = 0; k < a.sdk.length; k += 4) {
            if (b.sdk[k]! <= 235 || b.native[k]! <= 235) continue
            const s = b.sdk[k]! - a.sdk[k]! > 50
            const n = b.native[k]! - a.native[k]! > 50
            if (s) sdk++
            if (n) native++
            if (s && n) both++
        }
        return { sdk, native, both }
    })
    console.log('Pattern tips', JSON.stringify(cells))
    expect(cells[0]!.both).toBeGreaterThanOrEqual(4)
    expect(cells[1]!.both).toBeGreaterThanOrEqual(11)
    for (const cell of cells) {
        expect(cell.sdk).toBeGreaterThan(0)
        expect(cell.both).toBeGreaterThan(0)
    }
    await change('pattern')
    const restored = await downloadProjection(page)
    expect(restored.strokes.filter(s => s.argb === hatch).map(s => s.line.points))
        .toEqual(pattern.wires.map(s => s.line.points))
    await syncEditor(page)
    await freshEditor(browser, key, 'Head patterns', async other => {
        expect((await downloadProjection(other)).bytes).toEqual(restored.bytes)
        const props = await other.evaluate(id => {
            const shape = (window as unknown as Debug).editor.getShape(id as ShapeId)
            if (shape?.type !== 'arrow') throw Error('Missing arrow')
            const { fill, arrowheadStart, arrowheadEnd } = shape.props
            return { fill, arrowheadStart, arrowheadEnd }
        }, id)
        expect(props).toMatchObject({ fill: 'pattern', arrowheadStart: 'triangle', arrowheadEnd: 'dot' })
    })
})
