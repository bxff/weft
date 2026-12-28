import { expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, download, downloadProjection, freshEditor, openEditor, profile, syncEditor,
    type Debug, type ShapeId } from './projection'
import { boards, layout, measure, styles } from './paint-grid'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

type Grid = ReturnType<typeof layout>
const sha256 = (data: Uint8Array | Uint8ClampedArray) => createHash('sha256').update(data).digest('hex')

async function populate(page: Page, grid: Grid) {
    const schema = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        type Util = { props: Record<string, { values: string[] }> }
        const geo = (editor.getShapeUtil('geo').constructor as unknown as Util).props
        const arrow = (editor.getShapeUtil('arrow').constructor as unknown as Util).props
        const options = (props: Util['props']) => ({
            dash: [...props.dash!.values], fill: [...props.fill!.values], size: [...props.size!.values],
        })
        return { kinds: [...geo.geo!.values], geo: options(geo), arrow: options(arrow),
            start: [...arrow.arrowheadStart!.values], end: [...arrow.arrowheadEnd!.values],
            routes: [...arrow.kind!.values] }
    })
    const { heads, ...options } = styles
    expect(new Set(schema.kinds).size).toBe(20)
    expect(schema.kinds).toHaveLength(20)
    expect(schema.geo).toEqual(options)
    expect(schema.arrow).toEqual(options)
    expect(schema.start).toEqual(heads)
    expect(schema.end).toEqual(heads)
    expect(schema.routes).toEqual(['arc', 'elbow'])
    await page.evaluate(({ grid: { box, cells }, kinds }) => {
        const { editor } = window as unknown as Debug
        type Geo = Extract<ReturnType<typeof editor.getCurrentPageShapes>[number], { type: 'geo' }>
        editor.run(() => {
            editor.createShape({ id: 'shape:grid-back' as ShapeId, type: 'geo', x: box.left - 8, y: box.top - 8,
                props: { geo: 'rectangle', color: 'red', w: box.w + 16, h: box.h + 16, dash: 'none', fill: 'fill' } })
            for (const [i, cell] of cells.entries()) {
                const { dx, dy, rotation } = cell
                const x = cell.x - dx / 2 * Math.cos(rotation) + dy / 2 * Math.sin(rotation)
                const y = cell.y - dx / 2 * Math.sin(rotation) - dy / 2 * Math.cos(rotation)
                const base = { id: cell.id as ShapeId, x, y, rotation }
                if (cell.type === 'geo') editor.createShape({ ...base, type: 'geo',
                    props: { ...cell.props, geo: kinds[i] as Geo['props']['geo'] } })
                else editor.createShape({ ...base, type: 'arrow', props: cell.props })
            }
            editor.selectNone()
        })
    }, { grid, kinds: schema.kinds })
    return schema
}

async function source(page: Page, grid: Grid) {
    await expect(page.locator('.tl-shape[data-shape-type=geo], .tl-shape[data-shape-type=arrow]'))
        .toHaveCount(grid.cells.length + 1)
    return page.evaluate(cells => {
        const { editor } = window as unknown as Debug
        if (editor.getColorMode() !== 'light') throw Error('Expected the light editor')
        const { blue, red, solid } = editor.getCurrentTheme().colors.light
        const palette = { back: red.fill, stroke: blue.solid, semi: solid, solid: blue.semi, fill: blue.fill,
            'lined-fill': blue.linedFill, pattern: blue.pattern }
        const shapes = cells.map(cell => {
            const s = editor.getShape(cell.id as ShapeId)
            if (!s || (s.type !== 'geo' && s.type !== 'arrow')) throw Error('Lost editable source ' + cell.id)
            const { x, y, rotation, id, opacity } = s
            const base = { x, y, rotation, id, opacity }
            if (s.type === 'geo') return { ...base, type: s.type, props: s.props }
            if (editor.getBindingsFromShape(s, 'arrow').length) throw Error('Unexpected bound terminal')
            const transform = editor.getShapePageTransform(s)
            const tips = [s.props.start, s.props.end].map(p => {
                const { x, y } = transform.applyToPoint(p)
                return { x, y }
            })
            // The SDK multiplies a zero coordinate by the signed resize.
            // JSON writes -0 as 0. Keep every nonzero coordinate exact.
            const point = (p: typeof s.props.start) => ({
                ...p, x: p.x === 0 ? 0 : p.x, y: p.y === 0 ? 0 : p.y,
            })
            const props = { ...s.props, start: point(s.props.start), end: point(s.props.end) }
            return { ...base, type: s.type, props, tips }
        })
        return { palette, shapes }
    }, grid.cells)
}

async function capture(page: Page, name: string, grid: Grid, schema: Awaited<ReturnType<typeof populate>>,
    stage: 'initial' | 'edited') {
    const state = await source(page, grid)
    for (const [i, s] of state.shapes.entries()) {
        const c = grid.cells[i]!
        expect(s.type).toBe(c.type)
        expect(s.opacity).toBe(1)
        const { size, dash, fill, color, scale } = c.props
        expect(s.props).toMatchObject({ size, dash, fill, color, scale })
        const edited = stage === 'edited'
        const angle = c.rotation + (edited ? c.delta : 0)
        expect(Math.cos(s.rotation - angle)).toBeCloseTo(1, 10)
        if (s.type === 'geo' && c.type === 'geo') {
            expect(s.props.geo).toBe(schema.kinds[i])
            expect(s.props.flipX).toBe(c.props.flipX !== (edited && c.resize.x < 0))
            expect(s.props.flipY).toBe(c.props.flipY !== (edited && c.resize.y < 0))
            expect(s.props.w).toBeCloseTo(c.dx * (edited ? Math.abs(c.resize.x) : 1), 8)
            expect(s.props.h).toBeCloseTo(c.dy * (edited ? Math.abs(c.resize.y) : 1), 8)
        } else if (s.type === 'arrow' && c.type === 'arrow') {
            const { kind, arrowheadStart, arrowheadEnd } = c.props
            expect(s.props).toMatchObject({ kind, arrowheadStart, arrowheadEnd })
            expect(s.props.end.x - s.props.start.x).toBeCloseTo(c.dx * (edited ? c.resize.x : 1), 8)
            expect(s.props.end.y - s.props.start.y).toBeCloseTo(c.dy * (edited ? c.resize.y : 1), 8)
        }
    }
    if (state.shapes.some(s => s.props.fill === 'pattern')) {
        await expect(page.locator('[data-testid="ready-pattern-fill-defs"] pattern image[href^="blob:"]').first())
            .toBeAttached()
    }
    const firstAttachment = test.info().attachments.length
    const strokes = await download(page)
    const image = await comparePaint(page, strokes, grid.box)
    const { width, height, z } = image
    const metrics = state.shapes.map((shape, i) => {
        const col = i % grid.cols, row = Math.floor(i / grid.cols)
        const rect = { x0: Math.round(col * width / grid.cols), x1: Math.round((col + 1) * width / grid.cols),
            y0: Math.round(row * height / grid.rows), y1: Math.round((row + 1) * height / grid.rows) }
        const cell = measure(image, rect, state.palette, shape.props.fill)
        if (shape.type === 'geo') return { id: shape.id, cell }
        // Inclusive of nearby shaft ink. Short arrows can have overlapping windows.
        const radius = Math.ceil(46 * z)
        const tips = shape.tips.map(({ x, y }) => {
            const pixel = image.offset(x, y) / 4, u = pixel % width, v = Math.floor(pixel / width)
            return measure(image, { x0: Math.max(rect.x0, u - radius), y0: Math.max(rect.y0, v - radius),
                x1: Math.min(rect.x1, u + radius + 1), y1: Math.min(rect.y1, v + radius + 1) }, state.palette, shape.props.fill)
        })
        const [a, b] = tips.map(t => t.rect)
        const overlaps = a!.x0 < b!.x1 && a!.x1 > b!.x0 && a!.y0 < b!.y1 && a!.y1 > b!.y0
        return { id: shape.id, cell, tips, overlaps }
    })
    const artifacts = test.info().attachments.slice(firstAttachment)
    const bytes = artifacts.find(a => a.name === 'Generated native page')?.body
    const png = artifacts.find(a => a.name === 'Mounted editor')?.body
    const camera = artifacts.find(a => a.name === 'Editor crop camera')?.body
    if (!bytes || !png || !camera) throw Error('Missing generated page, editor PNG or camera attachment')
    const report = { camera: JSON.parse(camera.toString()), sdkPngSha256: sha256(png), comparison: 'mounted SDK / Weft Paper Pro model', name, stage, schema, grid, state,
        width, height, z, strokeCount: strokes.length, rmSha256: sha256(bytes),
        sdkRgbaSha256: sha256(image.sdk), modelRgbaSha256: sha256(image.native), metrics }
    const file = (ext: string) => test.info().outputPath('grid-' + stage + '.' + ext)
    if (process.env.WEFT_SHAPE_ARTIFACTS === '1') {
        await writeFile(file('rm'), bytes)
        await writeFile(file('sdk.png'), png)
        await writeFile(file('model.rgba.gz'), gzipSync(image.native))
    }
    const path = file('json')
    await writeFile(path, JSON.stringify(report))
    await test.info().attach('Paint grid ' + stage, { path, contentType: 'application/json' })
    // These are support and measurement-integrity gates, not a visual parity
    // threshold. Preserve reports and complete both captures on any discrepancy.
    const aggregate = metrics.reduce((a, { cell: { foreground: f } }) =>
        ({ sdk: a.sdk + f.sdk, missing: a.missing + f.missing2, shifted: a.shifted + f.shiftedMissing2 }),
    { sdk: 0, missing: 0, shifted: 0 })
    if (aggregate.sdk) expect.soft(aggregate.shifted, 'shift control').toBeGreaterThan(aggregate.missing)
    for (const [i, m] of metrics.entries()) {
        const label = name + ' ' + stage + ' ' + m.id
        const { foreground: f } = m.cell
        const s = state.shapes[i]!
        const blank = s.props.dash === 'none' && (s.type === 'geo' ? s.props.fill === 'none'
            : [s.props.arrowheadStart, s.props.arrowheadEnd].every(h => h === 'pipe' || h === 'none'))
        expect.soft(f.sdkOnRim + f.nativeOnRim, label + ' touches cell boundary').toBe(0)
        expect.soft(Boolean(f.sdk), label + ' SDK visibility').toBe(!blank)
        expect.soft(Boolean(f.native), label + ' downloaded visibility').toBe(!blank)
        if (!blank) expect.soft(f.both, label + ' no shared support').toBeGreaterThan(0)
        for (const [j, t] of (m.tips ?? []).entries()) {
            expect.soft(Boolean(t.foreground.native), label + ' tip window ' + j).toBe(Boolean(t.foreground.sdk))
        }
        if (process.env.WEFT_SHAPE_SUPPORT === '1') {
            expect.soft(f.missing2 + f.extra2, label + ' unmatched foreground beyond 2px').toBe(0)
        }
        if (process.env.WEFT_SHAPE_EXACT === '1') expect.soft(m.cell.rgb.changed, label + ' RGB differences').toBe(0)
    }
    return { strokes, state }
}

// Retain both actual reload downloads for offline comparison of source and
// live lines. Opaque archive metadata can differ across downloads.
async function checkReload(page: Page, name: string, grid: Grid, stage: 'initial' | 'edited',
    original: Awaited<ReturnType<typeof capture>>) {
    const state = await source(page, grid)
    const { bytes, strokes } = await downloadProjection(page)
    if (process.env.WEFT_SHAPE_ARTIFACTS === '1') {
        const file = (ext: string) => test.info().outputPath('grid-' + stage + '.reload.' + ext)
        await writeFile(file('rm'), bytes)
        await writeFile(file('json'), JSON.stringify({ name, stage, state, rmSha256: sha256(bytes) }))
    }
    expect(state).toEqual(original.state)
    expect(strokes).toEqual(original.strokes)
}

for (const board of process.env.WEFT_SHAPE_COVERAGE ? boards(process.env.WEFT_SHAPE_COVERAGE) : []) {
    test('paint grid ' + board.name + ' compares SDK and downloaded ink before and after a signed resize', async ({ page, browser }) => {
        test.setTimeout(300_000)
        const grid = layout(board)
        const key = await createLibrary(page)
        await createItem(page, 'Paint grid')
        await openEditor(page, 'Paint grid')
        const schema = await populate(page, grid)
        const first = await capture(page, board.name, grid, schema, 'initial')
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, 'Paint grid')).toBeVisible()
        let edited: typeof first
        await freshEditor(browser, key, 'Paint grid', async other => {
            await checkReload(other, board.name, grid, 'initial', first)
            await other.evaluate(cells => {
                const { editor } = window as unknown as Debug
                editor.run(() => {
                    for (const c of cells) {
                        const id = c.id as ShapeId
                        editor.resizeShape(id, c.resize)
                        editor.rotateShapesBy([id], c.delta, { center: { x: c.x, y: c.y } })
                    }
                    editor.selectNone()
                })
            }, grid.cells)
            edited = await capture(other, board.name, grid, schema, 'edited')
            if (board.dash !== 'none' || board.fill !== 'none' || board.type !== 'geo') {
                expect(edited.strokes).not.toEqual(first.strokes)
            }
        })
        await freshEditor(browser, key, 'Paint grid', async third => {
            await checkReload(third, board.name, grid, 'edited', edited)
        })
    })
}
