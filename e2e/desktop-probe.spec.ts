import { expect } from '@playwright/test'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { polylineToPoints } from '../packages/rm-ink/src/pure'
import { createLibrary, openNotebook, test } from './notebook'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]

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
