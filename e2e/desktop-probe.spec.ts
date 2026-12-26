import { expect, type Page } from '@playwright/test'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { polylineToPoints } from '../packages/rm-ink/src/pure'
import { createLibrary, openNotebook, test } from './notebook'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]

async function retainedCanvas(page: Page, doc: RmDocument) {
    test.skip(!await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2')), 'Requires WebGL2')
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Scroll.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Scroll')
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByText('Toggle debug mode', { exact: true }).click()
    await page.waitForFunction(() => 'editor' in window)
    const detail = page.locator('[data-retained-page-ink] canvas[data-camera]')
    await expect(detail).toBeVisible()
    return detail
}

test.describe('retained notebook scrolling', () => {
    test.use({ deviceScaleFactor: 1, viewport: { width: 896, height: 640 } })

    test('reuses native row commands and paints exactly the current view across refills and edits', async ({ page }) => {
        const authorUuid = crypto.randomUUID()
        const doc = RmDocument.empty(authorUuid)
        doc.appendLines(Array.from({ length: 25 }, (_, i) => ({
            kind: 'line' as const,
            color: i % 2 ? PenColor.RED : PenColor.BLACK,
            tool: Pen.FINELINER_2,
            points: polylineToPoints(i
                ? [{ x: -300 + i * 24, y: 320 }, { x: -240 + i * 24, y: 560 }]
                : [{ x: -480, y: -260 }, { x: 400, y: 1860 }], { width: 36 }),
            thicknessScale: 1, startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        })), { authorUuid })
        const detail = await retainedCanvas(page, doc)
        const result = await detail.evaluate(async (canvas: HTMLCanvasElement, scale) => {
            const editor = (window as unknown as { editor: Editor }).editor
            const layer = canvas.closest<HTMLElement>('[data-retained-page-ink]')!
            const gl = canvas.getContext('webgl2')!
            const upload = gl.texSubImage2D
            let writes = 0
            gl.texSubImage2D = new Proxy(upload, {
                apply(fn, target, args) {
                    if (args[6] === gl.RGBA_INTEGER) writes++
                    return Reflect.apply(fn, target, args)
                },
            })
            const paint = async (y: number, x = 448, z = 1) => {
                const before = writes
                const prior = Number(layer.dataset.paints)
                editor.setCamera({ x: x / z, y: y / z, z }, { immediate: true })
                await Promise.resolve()
                const camera = JSON.parse(canvas.dataset.camera!)
                if (Number(layer.dataset.paints) !== prior + 1 || !canvas.checkVisibility() ||
                    camera.x !== x || camera.y !== y || camera.width !== 896 || camera.height !== 640 ||
                    Math.abs(camera.scale - scale * z) > 1e-10)
                    throw Error('Unexpected scroll camera')
                const pixels = new Uint8Array(canvas.width * canvas.height * 4)
                gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
                if (!pixels.some(Boolean)) throw Error('Missing ink')
                return { pixels, uploads: writes - before }
            }
            const equal = (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i])
            try {
                // Cross the largest possible margin (160 rows here), then reverse.
                const rows = [0, -1, -2, -42, -87, -132, -161, -162, -163, -164, -120, -42, -1, 0]
                const views = []
                for (const y of rows) views.push(await paint(y))
                for (const [i, y] of rows.entries()) {
                    // Changing x forces a fresh list at the same final camera.
                    await paint(y, 450)
                    if (!equal(views[i]!.pixels, (await paint(y)).pixels)) throw Error('Changed row at ' + y)
                }
                await paint(-16)
                const before = await paint(-44)
                const shape = editor.getCurrentPageShapesSorted().find(s => s.type === 'draw')!
                editor.updateShape({ id: shape.id, type: shape.type, x: shape.x + 72 })
                await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
                const moved = await paint(-48)
                await paint(-48, 450)
                const fresh = await paint(-48)
                const after = await paint(-44)
                const zoomed = await paint(-44, 448, 1.25)
                await paint(-44, 450, 1.25)
                const sharp = await paint(-44, 448, 1.25)
                return {
                    uploads: views.map(v => v.uploads),
                    changed: !equal(before.pixels, after.pixels),
                    moved: equal(moved.pixels, fresh.pixels),
                    zoomed: !equal(after.pixels, zoomed.pixels) && equal(zoomed.pixels, sharp.pixels),
                }
            } finally {
                gl.texSubImage2D = upload
            }
        }, RM_SCALE)
        expect(result).toMatchObject({ changed: true, moved: true, zoomed: true })
        expect(result.uploads.slice(0, 3)).toEqual([1, 1, 0])
        expect(result.uploads.slice(3, 8)).toContain(1)
        expect(result.uploads.slice(8)).toContain(0)
    })
})

test.describe('retained ink at a native tile seam', () => {
    test.use({ deviceScaleFactor: 2, viewport: { width: 896, height: 1030 } })

    test('preserves rounded stroke bounds on a padded paint and on a reverse pan', async ({ page }) => {
        const authorUuid = crypto.randomUUID()
        const doc = RmDocument.empty(authorUuid)
        // One stroke starts at the 1080-row boundary and one ends there.
        for (const [y, side] of [[1082.5, 1], [1077.5, -1]] as const) {
            doc.appendLine({
                kind: 'line', color: PenColor.BLACK, tool: Pen.FINELINER_2,
                points: [16, 115].map(x => ({ x: x * side, y, width: 40, pressure: 130, speed: 0, direction: 0 })),
                thicknessScale: 1, startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
            }, { authorUuid })
        }
        const detail = await retainedCanvas(page, doc)
        // At scales just below and above 1 the translated coordinate crosses
        // 2048 and the same recorded bounds round to a different native tile.
        const differences = await detail.evaluate(async (canvas: HTMLCanvasElement) => {
            const editor = (window as unknown as { editor: Editor }).editor
            const gl = canvas.getContext('webgl2')!
            const counts = []
            for (const z of [0.784722222222222, 0.7847222222222224]) {
                const paint = async (y: number, x = 896) => {
                    editor.setCamera({ x: x / (2 * z), y: y / (2 * z), z }, { immediate: true })
                    await Promise.resolve()
                    const view = JSON.parse(canvas.dataset.camera!)
                    if (view.x !== x || view.y !== y || view.scale !== z * 2 * 144 / 226)
                        throw Error('Unexpected tile camera')
                    const bytes = new Uint8Array(288 * 40 * 4)
                    gl.readPixels(752, 0, 288, 40, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
                    if (!bytes.some(Boolean)) throw Error('Missing ink at tile seam')
                    return bytes
                }
                await paint(962, 898)
                await paint(962)
                const padded = await paint(963)
                await paint(963, 898)
                const exact = await paint(963)
                await paint(969, 898)
                await paint(969)
                await paint(970)
                const reversed = await paint(963)
                counts.push([padded, reversed].map(bytes => bytes.filter((v, i) => v !== exact[i]).length))
            }
            return counts
        })
        expect(differences).toEqual([[0, 0], [0, 0]])
    })
})

test.describe('high-density notebook camera', () => {
    test.use({deviceScaleFactor:3, viewport:{width:1600, height:900}})

    test('grain updates during a pinch and stays still when the fingers stop', async ({ page }) => {
        const authorUuid = crypto.randomUUID()
        const doc = RmDocument.empty(authorUuid)
        doc.appendLine({
            kind: 'line',
            color: PenColor.BLACK,
            tool: Pen.PENCIL_2,
            points: polylineToPoints([{ x: 10, y: 10 }, { x: 90, y: 120 }], { width: 40 }),
            thicknessScale: 1,
            startingLength: 0,
            timestamp: { part1: 0, part2: 0 },
            moveId: null,
        }, { authorUuid })
        await createLibrary(page)
        await page.getByLabel('Import files').setInputFiles({
            name: 'Pencil.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
        })
        await openNotebook(page, 'Pencil')
        // tldraw exposes window.editor while its own debug panel is mounted.
        await page.keyboard.press('ControlOrMeta+k')
        await page.getByText('Toggle debug mode', { exact: true }).click()
        await page.waitForFunction(() => 'editor' in window)
        const detail = page.locator('[data-weft-ink-ready] canvas[data-weft-paper-pro-ink][data-camera]')
        await expect(detail).toBeVisible()
        const clip = { x:745, y:376, width:110, height:148 }
        const atScale = (z: number) => expect.poll(() => detail.evaluate((c: HTMLCanvasElement) =>
            c.dataset.camera ? JSON.parse(c.dataset.camera).scale : NaN
        )).toBeCloseTo(z * RM_SCALE * 3, 8)
        const setView = async (z: number, held: boolean) => {
            const frame = await detail.evaluate(async (canvas: HTMLCanvasElement, {z, held}) => {
                const e = (window as unknown as { editor: Editor }).editor
                const {x, y} = e.getShapePageBounds(e.getCurrentPageShapes().find(s => s.type === 'draw')!)!.center
                const v = e.getViewportScreenBounds()
                const retained = !!canvas.closest('[data-retained-page-ink]')
                e.inputs.isPinching = held
                const start = performance.now()
                e.setCamera({ x:v.w / (2*z) - x, y:v.h / (2*z) - y, z }, {immediate:true})
                if (!retained) return null
                // Retained ink publishes in a microtask. Read it here: another
                // browser round trip can queue behind compositing a 3x frame.
                await Promise.resolve()
                const ready = document.querySelectorAll('[data-weft-ink-ready] canvas[data-camera]')
                return {
                    ms: performance.now() - start,
                    zoom: e.getCamera().z,
                    held: e.inputs.getIsPinching(),
                    scale: canvas.dataset.camera ? JSON.parse(canvas.dataset.camera).scale : NaN,
                    visible: ready.length === 1 && ready[0] === canvas && canvas.checkVisibility(),
                    original: canvas.dataset.originalSurface,
                }
            }, {z, held})
            if (!frame) {
                // The software renderer publishes asynchronously from a worker.
                await atScale(z)
                return
            }
            expect(frame.ms).toBeLessThan(5000)
            expect(frame.zoom).toBeCloseTo(z, 8)
            expect(frame.held).toBe(held)
            expect(frame.visible).toBe(true)
            expect(frame.scale).toBeCloseTo(z * RM_SCALE * 3, 8)
            return frame
        }
        await setView(2, false)
        // Start well below the target and reverse without lifting the fingers.
        // Each publication must contain the pixels generated for that camera.
        for (const z of [0.4, 2.55, 2.4, 2.41]) {
            await setView(z, true)
        }
        const held = await page.screenshot({clip})
        await setView(0.6, false)
        expect(await page.screenshot({clip})).not.toEqual(held)
        await setView(2.41, false)
        expect(await page.screenshot({clip})).toEqual(held)
        // Paint and camera placement stay on the same SDK surface throughout
        // the gesture, including after reversing at the maximum zoom.
        await detail.evaluate(c => { c.dataset.originalSurface = 'true' })
        for (const z of [8, 7.9, 7.97]) {
            const frame = await setView(z, true)
            if (frame) expect(frame.original).toBe('true')
            else await expect(detail).toHaveAttribute('data-original-surface', 'true')
        }
        await setView(2.41, false)
        expect(await page.screenshot({clip})).toEqual(held)
        const canvas = page.locator('canvas[data-original-surface]')
        const retained = await canvas.evaluate(c => !!c.closest('[data-retained-page-ink]'))
        if (retained) {
            await canvas.evaluate((c: HTMLCanvasElement) => {
                const loss = c.getContext('webgl2')?.getExtension('WEBGL_lose_context')
                if (loss) loss.loseContext()
                else c.dispatchEvent(new Event('webglcontextlost'))
            })
            await expect(canvas).toHaveCount(0)
            await expect(page.locator('[data-retained-page-ink]')).toHaveCount(0)
            await expect(detail).toBeVisible()
        } else {
            expect(await canvas.evaluate(c => c.dispatchEvent(new Event('contextlost', {cancelable:true})))).toBe(true)
            await expect(canvas).not.toHaveAttribute('data-camera', /./)
            await canvas.dispatchEvent('contextrestored')
        }
        await atScale(2.41)
        expect(await page.screenshot({clip})).toEqual(held)
    })
})
