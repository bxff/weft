import { expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, downloadProjection, freshEditor, openEditor, profile, syncEditor,
    type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

const heads = ['bar', 'arrow', 'triangle', 'dot', 'diamond', 'inverted', 'square', 'none', 'pipe'] as const
const boards = {
    heads: { left: -162, top: 60, w: 324, h: 180, z: 3, cols: 9, rows: 5, cut: 128 },
    taper: { left: -42, top: 280, w: 84, h: 96, z: 8, cols: 7, rows: 1, cut: 170 },
}
type Image = Awaited<ReturnType<typeof comparePaint>>
type Role = 'bar' | 'paint' | 'blank' | 'resolve'
const sha = (b: Uint8Array | Uint8ClampedArray) => createHash('sha256').update(b).digest('hex')

function cases(edited: boolean) {
    const arrow = (name: string, kind: 'arc' | 'elbow', x: number, bend: number, role: Role,
        head: typeof heads[number] = 'bar', side: 'start' | 'end' = 'end', y = 0) => {
        const invisible = head === 'none' || head === 'pipe'
        const end = edited ? { x, y } : { x: name === 'epsilon' ? 0.0001 : 8, y: 0 }
        return { name, side, role: invisible ? 'blank' : edited ? role : 'paint', props: { kind, bend, end,
            arrowheadStart: side === 'start' ? head : 'none', arrowheadEnd: side === 'end' ? head : 'none' } } as const
    }
    const examples = [
        ...(['arc', 'elbow'] as const).flatMap(kind => (['end', 'start'] as const).flatMap(side =>
            heads.map(head => arrow([kind, side, head].join('-'), kind, kind === 'arc' ? 4 : 0,
                kind === 'arc' ? 8.5 : 0, 'resolve', head, side)))),
        arrow('chord', 'arc', 7, 8.5, 'resolve'), arrow('longer', 'arc', 8, 8.5, 'paint'),
        arrow('straight-zero', 'arc', 0, 0, 'blank'), arrow('straight-tiny', 'arc', 0.00009, 0, 'blank'),
        arrow('epsilon', 'elbow', 0.00009, 0, 'bar'), arrow('threshold', 'elbow', 0.0001, 0, 'bar'),
        arrow('vertical', 'elbow', 0, 0, 'resolve', 'bar', 'end', 0.00009),
        arrow('epsilon-start', 'elbow', 0.00009, 0, 'bar', 'bar', 'start'),
        arrow('negative-bend', 'arc', 4, -8.5, 'resolve'),
    ]
    const paint = { dash: 'none', size: 'xl', color: 'black', scale: 1 } as const
    const arrows = examples.map(({ name, side, props, role }, i) => {
        const tip = side === 'end' ? props.end : { x: 0, y: 0 }
        const x = -144 + 36 * (i % 9), y = 78 + 36 * Math.floor(i / 9)
        return { role, input: { id: 'shape:' + name, type: 'arrow', x: x - tip.x, y: y - tip.y,
            props: { ...paint, ...props, start: { x: 0, y: 0 }, fill: 'none' } } } as const
    })
    const tapers = (['triangle', 'triangle', 'diamond', 'triangle', 'star', 'rectangle', 'triangle'] as const).map((geo, i) => {
        const w = i === 3 ? 2.25 : 1.15, h = 88.8, flipY = (i === 1) !== edited
        const [a, b] = i === 2 || i === 3 ? [7, 11] as const : [14, 23] as const
        const blank = i === 6
        return { role: blank ? 'blank' : 'paint', band: flipY ? [h - b, h - a] as const : [a, b] as const,
            input: { id: 'shape:taper-' + i, type: 'geo', x: -36 + 12 * i - w / 2, y: 283.6,
                props: { ...paint, geo, w, h, flipY, fill: blank ? 'none' : 'fill' } } } as const
    })
    return { heads: arrows, taper: tapers }
}

// Work only in the fixed crop. Never fit the source to the downloaded strokes.
function measure(image: Image, x0: number, y0: number, x1: number, y1: number, cut: number) {
    let sdk = 0, model = 0, both = 0, rim = 0, shift = 0, error = 0
    const source = [x1, y1, -1, -1], target = [...source]
    const extend = (bounds: number[], x: number, y: number) => {
        bounds[0] = Math.min(bounds[0]!, x)
        bounds[1] = Math.min(bounds[1]!, y)
        bounds[2] = Math.max(bounds[2]!, x)
        bounds[3] = Math.max(bounds[3]!, y)
    }
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (x + image.width * y) * 4
        const a = image.sdk[i]! < cut, b = image.native[i]! < cut
        error += Math.abs(image.sdk[i]! - image.native[i]!)
        if (a) { sdk++; extend(source, x, y) }
        if (b) { model++; extend(target, x, y) }
        if (a && b) both++
        if ((a || b) && (x === x0 || y === y0 || x === x1 - 1 || y === y1 - 1)) rim++
        if (a && x + 30 < x1 && image.native[i + 120]! < cut) shift++
    }
    return { sdk, model, both, shift, rim, error, sdkBox: sdk ? source : null, modelBox: model ? target : null }
}

async function capture(page: Page, stage: 'initial' | 'edited' | 'reloaded') {
    const grid = cases(stage !== 'initial')
    const info = test.info()
    const save = (suffix: string, bytes: Uint8Array) => writeFile(info.outputPath(stage + '.' + suffix), bytes)
    const { bytes, strokes } = await downloadProjection(page)
    await save('rm', bytes)
    const results = []
    for (const name of ['heads', 'taper'] as const) {
        const box = boards[name], cells = grid[name]
        expect(cells.length).toBe(box.cols * box.rows)
        await page.evaluate(({ left, top, w, h, z }) => {
            const { editor } = window as unknown as Debug
            const v = editor.getViewportScreenBounds()
            editor.setCamera({ x: v.w / (2 * z) - left - w / 2, y: v.h / (2 * z) - top - h / 2, z }, { immediate: true })
        }, box)
        const start = info.attachments.length
        const image = await comparePaint(page, strokes, box)
        const attachments = info.attachments.slice(start)
        const png = attachments.find(a => a.name === 'Mounted editor')?.body
        const cameraData = attachments.find(a => a.name === 'Editor crop camera')?.body
        if (!png || !cameraData) throw Error('Missing SDK paint evidence')
        const camera = JSON.parse(cameraData.toString()) as { x: number; y: number; scale: number }
        await save(name + '.sdk.png', png)
        await save(name + '.model.rgba.gz', gzipSync(image.native))
        expect(image.z).toBeCloseTo(box.z, 6)
        const state = await page.evaluate((ids: string[]) => {
            const { editor } = window as unknown as Debug
            if (editor.getColorMode() !== 'light') throw Error('Expected the light editor')
            return ids.map(id => {
                const s = editor.getShape(id as ShapeId)
                if (!s || (s.type !== 'geo' && s.type !== 'arrow')) throw Error('Lost editable source ' + id)
                if (editor.getBindingsFromShape(s, 'arrow').length) throw Error('Unexpected binding')
                const root = document.querySelector('.tl-shape:not(.tl-shape-background)[data-shape-id="' + id + '"]')
                const paths = [...(root?.querySelectorAll<SVGPathElement>('svg path') ?? [])]
                    .filter(p => !p.closest('defs,clipPath')).map(p => {
                        let length: number | null = null
                        try { length = p.getTotalLength() } catch { /* Keep the SVG and pixel evidence if measurement fails. */ }
                        return { d: p.getAttribute('d'), length, cap: getComputedStyle(p).strokeLinecap,
                            width: getComputedStyle(p).strokeWidth }
                    })
                return { id, mounted: !!root, type: s.type, props: s.props as object, opacity: s.opacity, x: s.x, y: s.y, paths }
            })
        }, cells.map(c => c.input.id))
        const metrics = cells.map((cell, i) => {
            const label = stage + ' ' + cell.input.id
            const s = state[i]!
            expect.soft(s, label).toMatchObject({ ...cell.input, opacity: 1, mounted: true })
            const w = image.width / box.cols, h = image.height / box.rows
            const x = i % box.cols * w, y = Math.floor(i / box.cols) * h
            const m = measure(image, x, y, x + w, y + h, box.cut)
            expect.soft(m.rim, label + ' crosses crop boundary').toBe(0)
            if (cell.role === 'resolve') {
                expect.soft(s.paths, label + ' mounted head').toHaveLength(1)
                expect.soft(s.paths[0]?.length, label + ' collapsed path').toBe(0)
                expect.soft(s.paths[0]?.cap, label + ' linecap').toBe('round')
            } else expect.soft(Boolean(m.sdk), label + ' SDK control').toBe(cell.role !== 'blank')
            expect.soft(Boolean(m.model), label + ' exported visibility').toBe(Boolean(m.sdk))
            if (m.sdk && m.model) expect.soft(m.both, label + ' shared support').toBeGreaterThan(0)
            if (cell.role === 'bar') for (const dy of [-8, 8]) {
                const at = 4 * (x + w / 2 + image.width * (y + h / 2 + dy * image.z))
                expect.soft(image.sdk[at]!, label + ' SDK full bar ' + dy).toBeLessThan(box.cut)
                expect.soft(image.native[at]!, label + ' native full bar ' + dy).toBeLessThan(box.cut)
            }
            const row = (dy: number) => Math.round(camera.y + (cell.input.y + dy) * image.z)
            const band = 'band' in cell ? measure(image, x, row(cell.band[0]), x + w, row(cell.band[1]), box.cut) : undefined
            if (band && cell.role !== 'blank') {
                expect.soft(band.sdk, label + ' SDK tapered strip').toBeGreaterThan(0)
                expect.soft(band.both, label + ' recovered strip').toBeGreaterThan(0)
            }
            const lines = strokes.filter(({ line }) => {
                const p = line.points[0]!
                const u = camera.x + p.x * camera.scale, v = camera.y + p.y * camera.scale
                return u >= x && u < x + w && v >= y && v < y + h
            })
            return { ...s, role: cell.role, ...m, band, wireWidths: lines.map(l => l.line.points[0]!.width) }
        })
        expect.soft(metrics.reduce((sum, m) => sum + m.both - m.shift, 0), name + ' shifted control').toBeGreaterThan(0)
        results.push({ name, box, camera, sdkPng: sha(png), modelRgba: sha(image.native), metrics })
    }
    const path = info.outputPath(stage + '.json')
    await writeFile(path, JSON.stringify({ stage, pageSha256: sha(bytes), lineCount: strokes.length, results }))
    await info.attach('Geometry ' + stage, { path, contentType: 'application/json' })
    return strokes
}

test('collapsed SDK arrowheads and tapered fills survive File download and fresh reload', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Geometry controls')
    await openEditor(page, 'Geometry controls')
    for (const edited of [false, true]) {
        const grid = cases(edited)
        await page.evaluate(({ inputs, edited }) => {
            const { editor } = window as unknown as Debug
            editor.run(() => {
                for (const s of inputs) {
                    const shape = { ...s, id: s.id as ShapeId }
                    if (edited) editor.updateShape(shape)
                    else editor.createShape(shape)
                }
                editor.selectNone()
            })
        }, { inputs: [...grid.heads, ...grid.taper].map(c => c.input), edited })
        const strokes = await capture(page, edited ? 'edited' : 'initial')
        if (!edited) continue
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, 'Geometry controls')).toBeVisible()
        await freshEditor(browser, key, 'Geometry controls', async other => {
            expect(await capture(other, 'reloaded')).toEqual(strokes)
        })
    }
})

// Reduced seed 147. The SDK deliberately offsets one point when creating
// a new coincident line. Applying the same hook during restore changes an
// already accepted edit, even if the native strokes still match.
test('coincident line handles keep their exact positions on re-open and re-edit', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Handles')
    await openEditor(page, 'Handles')
    type Line = Extract<ReturnType<Debug['editor']['getCurrentPageShapes']>[number], { type: 'line' }>
    const points = (pairs: [number, number][]) => Object.fromEntries(pairs.map(([x, y], i) => {
        const index = 'a' + (i + 1)
        return [index, { id: index, index, x, y }]
    }))
    const initial = points([[0, 0], [4.23828125, 26.51953125], [-31.79296875, 3.109375]])
    const collapsed = points(Array.from({ length: 4 }, () => [0, 0]))
    const id = 'shape:subject'
    const read = (p: Page) => p.evaluate(id => {
        const shape = (window as unknown as Debug).editor.getShape(id as ShapeId)
        if (shape?.type !== 'line') throw Error('Missing editable line')
        return shape.props.points
    }, id)
    await page.evaluate(({ id, points }) => {
        const { editor } = window as unknown as Debug
        editor.createShape({ id: id as ShapeId, type: 'line', x: 0, y: 0, props: { points: points as Line['props']['points'] } })
    }, { id, points: initial })
    expect((await downloadProjection(page)).strokes.length).toBeGreaterThan(0)
    await page.evaluate(({ id, points }) => {
        const { editor } = window as unknown as Debug
        editor.updateShape({ id: id as ShapeId, type: 'line', props: { points: points as Line['props']['points'] } })
    }, { id, points: collapsed })
    const saved = await downloadProjection(page)
    expect(await read(page)).toEqual(collapsed)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Handles')).toBeVisible()
    await freshEditor(browser, key, 'Handles', async other => {
        expect((await downloadProjection(other)).strokes).toEqual(saved.strokes)
        expect(await read(other)).toEqual(collapsed)
        await other.evaluate(id => {
            const { editor } = window as unknown as Debug
            const line = editor.getShape(id as ShapeId)
            if (line?.type !== 'line') throw Error('Missing restored line')
            editor.markHistoryStoppingPoint()
            const points = { ...line.props.points, a4: { ...line.props.points.a4!, x: 60, y: 30 } }
            editor.updateShape({ id: line.id, type: 'line', props: { points } })
        }, id)
        expect(await read(other)).toEqual({ ...collapsed, a4: { ...collapsed.a4, x: 60, y: 30 } })
        expect((await downloadProjection(other)).strokes).not.toEqual(saved.strokes)
        await other.keyboard.press('ControlOrMeta+z')
        expect(await read(other)).toEqual(collapsed)
        const undone = (await downloadProjection(other)).strokes
        // Undo writes new native items under the second profile's clock.
        // Every brush field and every sample must still match the original.
        const marks = (strokes: typeof undone) => strokes.map(({ line: { timestamp, ...mark }, argb }) => [mark, argb])
        expect(undone.map(s => s.line.timestamp)).not.toEqual(saved.strokes.map(s => s.line.timestamp))
        expect(marks(undone)).toEqual(marks(saved.strokes))
    })
})
