import { expect, type Browser, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { crdtIdKey, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { rasterizePaperProInk, readViewerInkArgb } from '../packages/rm-ink/src/paper-pro'
import { button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { saveThroughReader } from './page-resave'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
type Debug = { editor: Editor }
type ShapeId = ReturnType<Editor['getSelectedShapeIds']>[number]

const profile = { serviceWorkers: 'block', viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1 } as const
test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

async function syncEditor(page: Page) {
    await button(page, 'Sync').click()
    await expect(button(page, 'Sync')).toBeEnabled({ timeout: 90_000 })
    await expect(page.getByRole('alert')).toHaveCount(0)
}

async function freshEditor(browser: Browser, key: string, name: string, check: (page: Page) => Promise<void>) {
    const page = await browser.newPage(profile)
    try {
        await login(page)
        await unlock(page, key)
        await openEditor(page, name)
        await check(page)
        // Finish uploading before discarding this temporary browser profile.
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, name)).toBeVisible()
    } finally {
        await page.close()
    }
}

async function openEditor(page: Page, name: string) {
    await openNotebook(page, name)
    if (!await page.evaluate(() => 'editor' in window)) {
        await page.keyboard.press('ControlOrMeta+k')
        await page.getByText('Toggle debug mode', { exact: true }).click()
    }
    await page.waitForFunction(() => 'editor' in window)
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const v = editor.getViewportScreenBounds()
        editor.setCamera({ x: v.w / 2.5, y: 70, z: 1.25 }, { immediate: true })
    })
}

async function download(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    const bytes = await readFile(await (await downloading).path())
    await test.info().attach('Generated native page', { body: bytes, contentType: 'application/octet-stream' })
    const read = (data: Uint8Array) => {
        const doc = RmDocument.parse(data, { strictFraming: true })
        const tags = new Map(doc.blocks.flatMap(block => block.type === 'sceneLineItem'
            ? [[crdtIdKey(block.itemId), readViewerInkArgb(block.extraValueData)] as const] : []))
        return [...doc.tree().walk()].flatMap(([id, line]) => line.kind === 'line'
            ? [{ id, line, argb: tags.get(crdtIdKey(id)) }] : [])
    }
    const strokes = read(bytes)
    // Only generated pages go through the optional, external stock file reader.
    if (process.env.WEFT_TEST_PAGE_READER) expect(read(saveThroughReader(bytes))).toEqual(strokes)
    return strokes
}

/** Compare the mounted SDK's own paint with a raster of the native download.
 * This is the local Paper Pro model. No browser geometry feeds the renderer.
 * Count both missing and extra foreground at the fixed camera, per grid cell. */
async function compareGrid(page: Page, strokes: Awaited<ReturnType<typeof download>>) {
    await page.mouse.move(20, 20)
    const { left, top, x, y, z } = await page.evaluate(async () => {
        const editor = (window as unknown as Debug).editor
        editor.selectNone()
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        const { x, y } = editor.pageToScreen({ x: 0, y: 0 })
        const z = editor.getZoomLevel()
        return { left: Math.round(x - 318 * z), top: Math.round(y + 40 * z), x, y, z }
    })
    const width = Math.round(636 * z), height = Math.round(560 * z)
    const image = await page.screenshot({ clip: { x: left, y: top, width, height } })
    const raster = rasterizePaperProInk(strokes, { width, height, x: x - left, y: y - top, scale: z * RM_SCALE })
    const results = await page.evaluate(async ({ width, height, image, model }) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(image), c => c.charCodeAt(0))], { type: 'image/png' }))
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        const sdk = ctx.getImageData(0, 0, width, height).data
        const native = Uint8Array.from(atob(model), c => c.charCodeAt(0))
        const cells = Array.from({ length: 12 }, () => ({ sdk: 0, native: 0, missing: 0, extra: 0, overlap: 0 }))
        const dark = (data: Uint8Array | Uint8ClampedArray, x: number, y: number) =>
            x >= 0 && x < width && y >= 0 && y < height && data[(x + width * y) * 4]! < 180
        const near = (data: Uint8Array | Uint8ClampedArray, x: number, y: number) => {
            for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) if (dark(data, x + i, y + j)) return true
            return false
        }
        let shifted = 0
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const c = cells[Math.floor(x * 3 / width) + 3 * Math.floor(y * 4 / height)]!
            if (dark(sdk, x, y)) {
                c.sdk++
                if (dark(native, x, y)) c.overlap++
                if (!near(native, x, y)) c.missing++
                if (!near(native, x + 24, y + 18)) shifted++
            }
            if (dark(native, x, y)) {
                c.native++
                if (!near(sdk, x, y)) c.extra++
            }
        }
        return { cells, shifted }
    }, { width, height, image: image.toString('base64'), model: Buffer.from(raster).toString('base64') })
    await test.info().attach('SDK and native foreground', { body: JSON.stringify(results), contentType: 'application/json' })
    expect(results.shifted).toBeGreaterThan(0.5 * results.cells.reduce((sum, cell) => sum + cell.sdk, 0))
    for (const [i, c] of results.cells.entries()) {
        expect(c.sdk, 'browser cell ' + i).toBeGreaterThan(80)
        expect(c.native, 'native cell ' + i).toBeGreaterThan(80)
        expect(c.missing / c.sdk, 'missing in cell ' + i).toBeLessThan(0.005)
        expect(c.extra / c.native, 'extra in cell ' + i).toBeLessThan(0.005)
        expect(c.overlap / (c.sdk + c.native - c.overlap), 'pixel intersection over union in cell ' + i).toBeGreaterThan(0.7)
    }
}

test('SDK arrows, dashed corners, a flipped geo and a cubic line survive native export and a fresh editor', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    await createItem(page, 'Paths')
    await openEditor(page, 'Paths')
    const heads = ['arrow', 'triangle', 'square', 'dot', 'pipe', 'diamond', 'inverted', 'bar', 'none'] as const
    await page.evaluate(heads => {
        const editor = (window as unknown as Debug).editor
        // Use the installed SDK to create valid defaults, IDs, and handles.
        for (const [i, arrowheadEnd] of heads.entries()) {
            const row = Math.floor(i / 3)
            const col = i % 3
            editor.createShape({
                type: 'arrow', x: -292 + col * 212, y: 92 + row * 140, rotation: col === 1 ? -0.12 : 0,
                props: { kind: row === 2 ? 'elbow' : 'arc', bend: row === 1 ? (col === 1 ? -35 : 35) : 0,
                    start: { x: 0, y: 0 }, end: { x: 155, y: 47 }, size: 'l', scale: 1.15,
                    arrowheadStart: heads[(i + 3) % heads.length], arrowheadEnd, fill: 'none',
                    dash: (['solid', 'dashed', 'dotted', 'draw'] as const)[i % 4] },
            })
        }
        editor.createShape({ type: 'geo', x: -293, y: 500, props: {
            geo: 'rectangle', dash: 'dashed', fill: 'none', w: 160, h: 76, size: 'm',
        } })
        editor.createShape({ type: 'geo', x: -83, y: 498, rotation: 0.08, props: {
            geo: 'arrow-right', dash: 'solid', flipX: true, fill: 'none', w: 158, h: 74, size: 'm',
        } })
        const points = [[0, 30], [45, 1], [108, 74], [156, 38]].map(([x, y], i) => {
            const index = 'a' + (i + 1)
            return [index, { id: index, index, x, y }]
        })
        editor.createShape({ type: 'line', x: 135, y: 502, props: {
            dash: 'solid', spline: 'cubic', points: Object.fromEntries(points), size: 'm',
        } })
        editor.selectNone()
    }, heads)
    const arrows = (target: Page) => target.locator('.tl-shape[data-shape-type=arrow]')
    await expect(arrows(page)).toHaveCount(9)
    const first = await download(page)
    await compareGrid(page, first)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Paths')).toBeVisible()
    let edited: typeof first = []
    await freshEditor(browser, key, 'Paths', async other => {
        await expect(arrows(other)).toHaveCount(9)
        expect(await download(other)).toEqual(first)
        await other.evaluate(() => {
            const editor = (window as unknown as Debug).editor
            const arrow = editor.getCurrentPageShapes().find(s => s.type === 'arrow' && s.props.arrowheadEnd === 'diamond')
            if (arrow?.type !== 'arrow' || !arrow.props.bend) throw Error('Missing curved source arrow')
            editor.updateShape({ id: arrow.id, type: 'arrow', props: { bend: -28, arrowheadEnd: 'square' } })
        })
        edited = await download(other)
        expect(edited).not.toEqual(first)
        await compareGrid(other, edited)
    })
    await freshEditor(browser, key, 'Paths', async third => {
        await expect(arrows(third)).toHaveCount(9)
        expect(await download(third)).toEqual(edited)
    })
})

test('a bound elbow reroutes around a taller target with neither terminal moving', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    await createItem(page, 'Elbow')
    await openEditor(page, 'Elbow')
    const ids = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        editor.createShape({ type: 'geo', x: -170, y: 180, props: { w: 170, h: 80, dash: 'solid' } })
        editor.createShape({ type: 'arrow', x: 0, y: 220, props: {
            kind: 'elbow', dash: 'solid', start: { x: 0, y: 0 }, end: { x: -190, y: 100 },
        } })
        const shapes = editor.getCurrentPageShapes()
        const arrow = shapes.find(s => s.type === 'arrow')!
        const target = shapes.find(s => s.type === 'geo')!
        editor.createBinding({ type: 'arrow', fromId: arrow.id, toId: target.id, props: {
            terminal: 'start', normalizedAnchor: { x: 1, y: 0.5 }, isExact: false, isPrecise: true, snap: 'none',
        } })
        editor.selectNone()
        return { arrow: String(arrow.id), target: String(target.id) }
    })
    // The longest path on the mounted arrow is its shaft. The other visible
    // path is the short head. Ignore segments in the SVG clip definition.
    const checkRoute = async (target: Page, bottom: number) => {
        const strokes = await download(target)
        const svg = await target.evaluate(async ids => {
            const editor = (window as unknown as Debug).editor
            const [binding] = editor.getBindingsFromShape(ids.arrow as ShapeId, 'arrow')
            if (binding?.toId !== ids.target) throw Error('Elbow lost its target')
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
            const paths = document.querySelectorAll<SVGPathElement>('.tl-shape[data-shape-type=arrow] svg path')
            const path = [...paths].filter(p => !p.closest('defs, clipPath')).sort((a, b) => b.getTotalLength() - a.getTotalLength())[0]!
            const ctm = path.getScreenCTM()!
            return Array.from({ length: 61 }, (_, i) => {
                const screen = path.getPointAtLength(i / 60 * path.getTotalLength()).matrixTransform(ctm)
                const { x, y } = editor.screenToPage(screen)
                return { x, y }
            })
        }, ids)
        const shaft = strokes.map(s => s.line.points.map(p => ({ x: p.x * RM_SCALE, y: p.y * RM_SCALE })))
            .find(line => line[0] && Math.abs(line[0].x) < 0.01 && Math.abs(line[0].y - 220) < 0.01)!
        expect(shaft).toBeDefined()
        expect(shaft.at(-1)!.x).toBeCloseTo(-190, 1)
        expect(shaft.at(-1)!.y).toBeCloseTo(320, 1)
        expect(Math.max(...shaft.map(p => p.y))).toBeCloseTo(bottom, 1)
        const errors = svg.map(p => Math.min(...shaft.slice(1).map((b, i) => {
            const a = shaft[i]!, dx = b.x - a.x, dy = b.y - a.y
            const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
            return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
        })))
        await test.info().attach('Elbow centerline', { body: JSON.stringify({
            samples: errors.length, bottom, maxError: Math.max(...errors),
        }), contentType: 'application/json' })
        expect(Math.max(...errors)).toBeLessThan(0.2)
        return strokes
    }
    await checkRoute(page, 320)
    await page.evaluate(({ target }) => {
        const editor = (window as unknown as Debug).editor
        editor.updateShape({ id: target as ShapeId, type: 'geo', x: -160, y: 125, props: { w: 160, h: 190 } })
    }, ids)
    const taller = await checkRoute(page, 351)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Elbow')).toBeVisible()
    await freshEditor(browser, key, 'Elbow', async other => {
        expect(await checkRoute(other, 351)).toEqual(taller)
    })
})

test('collapsing a labeled arrow retires its ink and keeps the source editable after reload', async ({ page }) => {
    test.setTimeout(180_000)
    await createLibrary(page)
    await createItem(page, 'Collapsed')
    await openEditor(page, 'Collapsed')
    const id = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        editor.createShape({ type: 'arrow', x: 40, y: 100, props: {
            start: { x: 0, y: 0 }, end: { x: 180, y: 0 }, dash: 'solid', font: 'sans',
            richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep' }] }] },
        } })
        return String(editor.getCurrentPageShapes().find(s => s.type === 'arrow')!.id)
    })
    const setLength = (x: number) => page.evaluate(({ id, x }) => {
        const editor = (window as unknown as Debug).editor
        const shape = editor.getShape(id as ShapeId)
        if (shape?.type !== 'arrow' || !JSON.stringify(shape.props.richText).includes('Keep')) throw Error('Missing source')
        editor.updateShape({ id: shape.id, type: 'arrow', props: { end: { x, y: 0 } } })
    }, { id, x })
    const first = await download(page)
    expect(first.length).toBeGreaterThan(5)
    await setLength(0)
    expect(await download(page)).toHaveLength(0)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Collapsed')).toBeVisible()
    await openEditor(page, 'Collapsed')
    expect(await download(page)).toHaveLength(0)
    await setLength(180)
    const restored = await download(page)
    // Recreating erased strokes has to allocate fresh native clocks.
    const paint = (strokes: typeof first) => strokes.map(({ line: { timestamp, ...line }, argb }) => ({ line, argb }))
    expect(paint(restored)).toEqual(paint(first))
    const erased = new Set(first.map(s => crdtIdKey(s.id)))
    expect(restored.some(s => erased.has(crdtIdKey(s.id)))).toBe(false)
    await page.evaluate(id => {
        const editor = (window as unknown as Debug).editor
        editor.updateShape({ id: id as ShapeId, type: 'arrow', props: { dash: 'none', arrowheadEnd: 'none' } })
    }, id)
    const label = await download(page)
    expect(label.length).toBeGreaterThanOrEqual(4)
    expect(label.length).toBeLessThan(first.length)

    // Now only the target moves. Both the authored props and the stored
    // fallback points are identical on the valid and invalid arrow.
    const target = await page.evaluate(id => {
        const editor = (window as unknown as Debug).editor
        editor.createShape({ type: 'geo', x: 20, y: 80, props: { w: 40, h: 40, dash: 'solid' } })
        const target = editor.getCurrentPageShapes().find(s => s.type === 'geo')!
        editor.createBinding({ type: 'arrow', fromId: id as ShapeId, toId: target.id, props: {
            terminal: 'start', normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: true, isPrecise: true, snap: 'none',
        } })
        return String(target.id)
    }, id)
    const move = (x: number) => page.evaluate(({ target, x }) => {
        const editor = (window as unknown as Debug).editor
        editor.updateShape({ id: target as ShapeId, type: 'geo', x })
    }, { target, x })
    expect(await download(page)).toHaveLength(label.length + 1)
    await move(200)
    expect(await download(page)).toHaveLength(1)
    await move(20)
    expect(await download(page)).toHaveLength(label.length + 1)
})
