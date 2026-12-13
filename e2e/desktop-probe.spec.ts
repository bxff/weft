// Tablet-width guide and paper geometry regression checks.
import { test, expect } from '@playwright/test'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { useCloudMode } from './cloud-mode'
import { devicePut, deviceToken, inkRm } from './device-blob'

useCloudMode()
test.use({ viewport: { width: 1600, height: 900 } })

test('tablet-width guides show mid-drag', async ({ page }) => {
    await page.goto('/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb')
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30000 })
    const border = page.getByTestId('editor-page-border')
    await expect.poll(() => border.evaluate(el => parseFloat(el.style.width))).toBeCloseTo(1872 * RM_SCALE)
    await expect(page.getByTestId('tablet-width-guide')).toHaveCount(0)
    // drag from the center of the FLATTEST stroke (a near-horizontal line's
    // box center is guaranteed to sit ON the ink; a tall X-shape's isn't)
    await page.keyboard.press('v')
    const shapes = page.locator('.tl-shape')
    const n = await shapes.count()
    let best: { x: number; y: number; h: number } | null = null
    for (let i = 0; i < n; i++) {
        const b = await shapes.nth(i).boundingBox()
        if (b && b.width > 40 && (best === null || b.height < best.h)) {
            best = { x: b.x + b.width / 2, y: b.y + b.height / 2, h: b.height }
        }
    }
    await page.mouse.move(best!.x, best!.y)
    await page.mouse.down()
    await page.mouse.move(best!.x + 80, best!.y + 40, { steps: 8 })
    const guides = page.getByTestId('tablet-width-guide')
    await expect(guides).toHaveCount(2)
    const measurements = await guides.evaluateAll(elements => elements.map(el => {
        const { left, width } = (el as HTMLElement).style
        return { center: parseFloat(left) + parseFloat(width) / 2, screenWidth: el.getBoundingClientRect().width }
    }))
    expect(measurements[0]!.center).toBeCloseTo(-810 * RM_SCALE, 2)
    expect(measurements[1]!.center).toBeCloseTo(810 * RM_SCALE, 2)
    for (const guide of measurements) expect(guide.screenWidth).toBeCloseTo(2, 1)
    await page.mouse.up()
    await expect(page.getByTestId('tablet-width-guide')).toHaveCount(0)
})

test('supported notebook ink uses the native surface at both paper sizes', async ({ page }) => {
    const { RmDocument, Pen, lww, crdtId } = await import('../packages/rm-format/src/index')
    const notebook = '11111111-1111-4111-a111-111111111111'
    const token = await deviceToken()
    const bytes = await inkRm(1)
    const existing = RmDocument.parse(bytes)
    const classic = RmDocument.parse(bytes)
    const scene = RmDocument.parse(bytes)
    const dense = RmDocument.parse(await inkRm(180))
    for (const [doc, paperSize] of [[classic, [1404, 1872]], [scene, [1620, 2160]]] as const) {
        doc.blocks.push({
            type: 'sceneInfo', version: { min: 0, current: 1 }, extraData: new Uint8Array(),
            currentLayer: lww(crdtId(0, 0), doc.defaultLayerId()!),
            backgroundVisible: lww(crdtId(0, 0), true), rootDocumentVisible: lww(crdtId(0, 0), true),
            paperSize: [...paperSize],
        })
    }
    const legacy = RmDocument.parse(classic.serialize())
    const legacyStroke = legacy.blocks.find(block => block.type === 'sceneLineItem' && block.line)
    if (legacyStroke?.type !== 'sceneLineItem' || !legacyStroke.line) throw new Error('Missing test stroke')
    legacyStroke.line.tool = Pen.PENCIL_1
    const cases = [
        { doc: existing, width: 1404, left: 0, margin: 263, template: 'P Lines small', nativeInk: false },
        { doc: scene, width: 2160, left: -1080, margin: 497, template: 'P Lines small', nativeInk: false },
        { doc: scene, width: 2160, left: -1080, margin: 312, template: 'LS Lines small', nativeInk: false },
        { doc: existing, width: 1404, left: 0, margin: null, template: 'Blank', nativeInk: true },
        { doc: classic, width: 1404, left: 0, margin: null, template: 'Blank', nativeInk: true },
        { doc: dense, width: 1404, left: 0, margin: null, template: 'Blank', nativeInk: true },
        { doc: legacy, width: 1404, left: 0, margin: null, template: 'Blank', nativeInk: false },
        { doc: scene, width: 2160, left: -1080, margin: null, template: 'Blank', nativeInk: true },
    ].map(item => ({ ...item, id: crypto.randomUUID() }))
    const listing = await (await page.request.get('/api/documents')).json() as {
        documents: { id: string; pages: { id: string; template?: string }[] }[]
    }
    const entry = listing.documents.find(item => item.id === notebook)!
    entry.pages.push(...cases.map(({ id, template }) => ({ id, template })))
    await page.route(url => url.pathname === '/api/documents', route => route.fulfill({ json: listing }))
    await page.route(url => decodeURIComponent(url.pathname) === '/api/templates/P Lines small', route => route.fulfill({
        json: { items: [{ type: 'path', data: [
            'M', 'templateWidth / 2 - templateHeight / 2 + 497', 100,
            'L', 'templateWidth', 100,
        ] }] },
    }))
    await page.route(url => decodeURIComponent(url.pathname) === '/api/templates/LS Lines small', route => route.fulfill({
        json: {
            orientation: 'landscape',
            items: [{ type: 'path', data: ['M', 312, 100, 'L', 'templateWidth', 100] }],
        },
    }))
    for (const { id, doc, width, left, margin, nativeInk } of cases) {
        await devicePut(token, notebook, id, doc.serialize())
        await page.goto(`/app/${notebook}/${id}`)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const border = page.getByTestId('editor-page-border')
        await expect.poll(() => border.evaluate(el => parseFloat(el.style.width))).toBeCloseTo(width * RM_SCALE)
        expect(await border.evaluate(el => parseFloat(el.style.left))).toBeCloseTo(left * RM_SCALE)
        const nativeCanvas = page.locator('[data-weft-ink-ready] canvas[data-weft-paper-pro-ink]')
        const svgInk = page.locator('[data-shape-type="draw"] svg :is(path, polyline, circle)')
        if (nativeInk) {
            await expect(nativeCanvas).toHaveAttribute('data-camera', /"scale":/)
            expect(await nativeCanvas.evaluate((canvas: HTMLCanvasElement) => {
                const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d')!
                copy.drawImage(canvas, 0, 0)
                const { data } = copy.getImageData(0, 0, canvas.width, canvas.height)
                return new Uint32Array(data.buffer).some(pixel => pixel !== 0)
            })).toBe(true)
            await expect(svgInk).toHaveCount(0)
            await expect(page.locator('.tl-shape[data-shape-type="draw"]')).toHaveCount(doc === dense ? 0 : 1)
            const selectable = await page.evaluate(() => {
                const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
                const s = e.getCurrentPageShapes().find(shape => shape.type === 'draw')!
                const points = e.getShapeGeometry(s).vertices
                const pt = e.getShapePageTransform(s).applyToPoint(points[0]!)
                const hit = e.getShapeAtPoint(pt, { margin: 4, renderingOnly: true })
                if (!hit || hit.type !== 'draw') return false
                e.select(hit.id)
                return e.getSelectedShapeIds().includes(hit.id)
            })
            expect(selectable).toBe(true)
            if (doc === dense) {
                // Move one line on every animation frame. Check pixels since
                // the retained canvas keeps the same dimensions while editing.
                const frames = await nativeCanvas.evaluate(async (c: HTMLCanvasElement) => {
                    const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
                    const s = e.getSelectedShapes()[0]!
                    const center = e.getShapePageBounds(s)!.center
                    const viewport = e.getViewportScreenBounds()
                    e.setCamera({x: viewport.w / 2 - center.x, y: viewport.h / 2 - center.y, z: 1}, {immediate: true})
                    const probe = new OffscreenCanvas(64, 192).getContext('2d', {willReadFrequently: true})!
                    const observed = new Set<number>()
                    for (let i = 1; i <= 36; i++) {
                        e.updateShape({id: s.id, type: s.type, y: s.y + i * 3})
                        await new Promise(requestAnimationFrame)
                        const rect = c.getBoundingClientRect()
                        if (!rect.width || !rect.height) continue
                        const sx = c.width / rect.width, sy = c.height / rect.height
                        const x = viewport.x + viewport.w / 2 - rect.x - 32
                        const y = viewport.y + viewport.h / 2 - rect.y - 96
                        probe.clearRect(0, 0, 64, 192)
                        probe.drawImage(c, x * sx, y * sy, 64 * sx, 192 * sy, 0, 0, 64, 192)
                        const { data } = probe.getImageData(0, 0, 64, 192)
                        let hash = 0
                        for (let j = 3; j < data.length; j += 4) hash = Math.imul(hash ^ data[j]!, 16_777_619)
                        observed.add(hash)
                    }
                    return observed.size
                })
                expect(frames).toBeGreaterThan(3)
            }
        } else {
            await expect(svgInk.first()).toBeAttached()
            await expect(nativeCanvas).toHaveCount(0)
        }
        if (margin === null) continue
        const underlay = page.getByTestId('template-underlay')
        await expect.poll(() => underlay.evaluate(async (node: HTMLImageElement) => {
            await node.decode()
            const canvas = document.createElement('canvas')
            canvas.width = node.naturalWidth
            canvas.height = 101
            const context = canvas.getContext('2d')!
            context.drawImage(node, 0, 0)
            const row = context.getImageData(0, 100, canvas.width, 1).data
            return Math.floor(row.findIndex((value, i) => i % 4 === 3 && value > 0) / 4)
        })).toBe(margin)
    }
})

for (const cold of [false, true]) {
    test(`a held gesture reveals offscreen ink with ${cold ? 'delayed worker replies' : 'the default renderer'}`, async ({ page }) => {
        if (cold) {
            await page.addInitScript(() => {
                const getContext = HTMLCanvasElement.prototype.getContext
                HTMLCanvasElement.prototype.getContext = function(this: HTMLCanvasElement, type: string, ...options: unknown[]) {
                    if (type === 'webgl2' && this.hasAttribute('data-weft-paper-pro-ink')) return null
                    return Reflect.apply(getContext, this, [type, ...options])
                } as typeof getContext
                const BrowserWorker = window.Worker
                window.Worker = class extends BrowserWorker {
                    constructor(url: string | URL, options?: WorkerOptions) {
                        super(url, options)
                        this.addEventListener('message', event => {
                            if (event.data?.empty && document.body.dataset.delayEmpty) {
                                event.stopImmediatePropagation()
                                document.addEventListener('release-empty-frame', () => {
                                    delete document.body.dataset.delayEmpty
                                    this.dispatchEvent(new MessageEvent('message', { data: event.data }))
                                }, {once: true})
                                document.body.dataset.emptyPending = 'true'
                            }
                        }, {capture: true})
                    }
                }
            })
        }
        const doc = '11111111-1111-4111-a111-111111111111'
        const sheet = crypto.randomUUID()
        const listing = await (await page.request.get('/api/documents')).json()
        listing.documents.find((d: { id: string }) => d.id === doc).pages.push({id: sheet, template: 'Blank'})
        await page.route(url => url.pathname === '/api/documents', route => route.fulfill({ json: listing }))
        await devicePut(await deviceToken(), doc, sheet, await inkRm(1))
        await page.goto(`/app/${doc}/${sheet}`)
        const detail = page.locator('[data-weft-ink-ready] canvas[data-weft-paper-pro-ink]')
        await expect(detail).toHaveAttribute('data-camera', /"scale":/)
        const target = await page.evaluate(outsidePaper => {
            const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
            const stroke = e.getCurrentPageShapes().find(s => s.type === 'draw')!
            if (outsidePaper) e.updateShape({id:stroke.id, type:stroke.type, x:stroke.x + 2400})
            const { x, y } = e.getShapePageBounds(stroke.id)!.center
            const { w, h } = e.getViewportScreenBounds()
            e.setCamera({x: 5000, y: 5000, z: 2}, {immediate: true})
            return {x: w / 6 - x, y: h / 6 - y, z: 3}
        }, cold)
        const clip = { x: 750, y: 400, width: 100, height: 100 }
        const blank = () => detail.evaluate((c: HTMLCanvasElement) => {
            const view = c.dataset.camera && JSON.parse(c.dataset.camera)
            return !!view && view.x === Math.round(10000 * devicePixelRatio) && view.y === view.x
        })
        await expect.poll(blank).toBe(true)
        const darkPixels = async () => {
            const png = await page.screenshot({clip})
            return page.evaluate(async data => {
                const img = new Image()
                img.src = 'data:image/png;base64,' + data
                await img.decode()
                const c = document.createElement('canvas')
                c.width = img.width
                c.height = img.height
                const ctx = c.getContext('2d')!
                ctx.drawImage(img, 0, 0)
                const rgba = ctx.getImageData(0, 0, c.width, c.height).data
                return rgba.reduce((n, v, i) => n + Number(i % 4 === 0 && v < 100), 0)
            }, png.toString('base64'))
        }
        expect(await darkPixels()).toBe(0)
        await page.evaluate(camera => {
            const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
            e.inputs.setIsPinching(true)
            e.setCamera(camera, {immediate: true})
        }, target)
        await expect.poll(darkPixels).toBeGreaterThan(60)
        await expect.poll(blank).toBe(false)
        await page.evaluate(() => {
            (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor.inputs.setIsPinching(false)
        })
        await expect.poll(blank).toBe(false)
        expect(await darkPixels()).toBeGreaterThan(60)
        if (cold) {
            // Reverse direction before a blank viewport's worker reply arrives.
            await page.evaluate(() => {
                const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
                document.body.dataset.delayEmpty = 'true'
                e.inputs.setIsPinching(true)
                e.setCamera({x: 5000, y: 5000, z: 2}, {immediate: true})
            })
            await page.waitForFunction(() => document.body.dataset.emptyPending)
            await page.evaluate(async camera => {
                const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
                e.setCamera(camera, {immediate: true})
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                document.dispatchEvent(new Event('release-empty-frame'))
            }, target)
            expect(await blank()).toBe(false)
            expect(await darkPixels()).toBeGreaterThan(60)
        }
    })
}

test.describe('high-density notebook camera', () => {
    test.use({deviceScaleFactor:3, viewport:{width:1600, height:900}})

    test('grain updates during a pinch and stays still when the fingers stop', async ({ page }) => {
        const { RmDocument, Pen } = await import('../packages/rm-format/src/index')
        const notebook = '11111111-1111-4111-a111-111111111111'
        const sheet = crypto.randomUUID()
        const doc = RmDocument.parse(await inkRm(1))
        const stroke = doc.blocks.find(block => block.type === 'sceneLineItem')
        if (stroke?.type !== 'sceneLineItem' || !stroke.line) throw Error('Missing synthetic stroke')
        stroke.line.tool = Pen.PENCIL_2
        const listing = await (await page.request.get('/api/documents')).json()
        listing.documents.find((item: { id: string }) => item.id === notebook).pages.push({id: sheet, template: 'Blank'})
        await page.route(url => url.pathname === '/api/documents', route => route.fulfill({json: listing}))
        await devicePut(await deviceToken(), notebook, sheet, doc.serialize())
        await page.goto(`/app/${notebook}/${sheet}`)
        await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30_000 })
        const detail = page.locator('[data-weft-ink-ready] canvas[data-camera]')
        await expect(detail).toBeVisible()
        const setView = (z: number, held: boolean) => page.evaluate(({z, held}) => {
            const e = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
            const {x, y} = e.getShapePageBounds(e.getCurrentPageShapes().find(s => s.type === 'draw')!)!.center
            const v = e.getViewportScreenBounds()
            e.inputs.setIsPinching(held)
            e.setCamera({ x:v.w / (2*z) - x, y:v.h / (2*z) - y, z }, {immediate:true})
        }, {z, held})
        await setView(2, false)
        const clip = { x:745, y:376, width:110, height:148 }
        const sample = () => page.evaluate(() => {
            const editor = (window as unknown as { __weftEditor: import('tldraw').Editor }).__weftEditor
            return {
                zoom: editor.getCamera().z,
                pinching: editor.inputs.getIsPinching(),
                dpr: devicePixelRatio,
                surfaces: Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas[data-weft-paper-pro-ink]'), c => ({
                    scale: c.dataset.camera && JSON.parse(c.dataset.camera).scale,
                    original: c.dataset.originalSurface === 'true',
                    visible: c.checkVisibility(),
                    ready: !!c.closest('[data-weft-ink-ready]'),
                    retained: !!c.closest('[data-retained-page-ink]'),
                })),
            }
        })
        const atScale = async (z: number) => {
            const started = Date.now()
            const expected = z * RM_SCALE * 3
            let attempts = 0
            try {
                await expect.poll(async () => {
                    attempts++
                    const state = await sample()
                    if (z > 7) console.log('Pinch sample', JSON.stringify({ z, expected, attempts, ms: Date.now() - started, ...state }))
                    return state.surfaces[0]?.scale ?? NaN
                }).toBeCloseTo(expected, 8)
            } catch (error) {
                console.log('Pinch timeout', JSON.stringify({ z, expected, attempts, ms: Date.now() - started }))
                const state = await sample()
                console.log('After timeout', JSON.stringify({ z, ms: Date.now() - started, ...state }))
                throw error
            }
        }
        await atScale(2)
        // Start well below the target and reverse without lifting the fingers.
        // Each publication must contain the pixels generated for that camera.
        for (const z of [0.4, 2.55, 2.4, 2.41]) {
            await setView(z, true)
            await atScale(z)
        }
        const held = await page.screenshot({clip})
        await setView(0.6, false)
        await atScale(0.6)
        expect(await page.screenshot({clip})).not.toEqual(held)
        await setView(2.41, false)
        await atScale(2.41)
        expect(await page.screenshot({clip})).toEqual(held)
        // Paint and camera placement stay on the same SDK surface throughout
        // the gesture, including after reversing at the maximum zoom.
        await detail.evaluate(c => { c.dataset.originalSurface = 'true' })
        for (const z of [8, 7.9, 7.97]) {
            await setView(z, true)
            await atScale(z)
            await expect(detail).toHaveAttribute('data-original-surface', 'true')
        }
        await setView(2.41, false)
        await atScale(2.41)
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

test('tablet-width guides show while ZOOMING (camera trigger)', async ({ page }) => {
    // guides must appear on any camera move (getCameraState()==='moving'), not just shape drags
    await page.goto('/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb')
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30000 })
    await expect(page.getByTestId('tablet-width-guide')).toHaveCount(0)
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    // ctrl+wheel = zoom in tldraw; a burst keeps the camera in 'moving'
    await page.keyboard.down('Control')
    // Observe the guide during the gesture. Once the final wheel event settles
    // the SDK can already have returned to idle on a busy browser.
    await Promise.all([
        page.getByTestId('tablet-width-guide').first().waitFor({ state: 'visible' }),
        (async () => {
            for (let i = 0; i < 6; i++) {
                await page.mouse.wheel(0, -40)
                await page.waitForTimeout(30)
            }
        })(),
    ])
    await page.keyboard.up('Control')
    await expect(page.getByTestId('tablet-width-guide')).toHaveCount(0)
})
