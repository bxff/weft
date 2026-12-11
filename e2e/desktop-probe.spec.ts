// Desktop visual-review screenshots (authenticated, real fixtures).
import { test, expect } from '@playwright/test'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { useCloudMode } from './cloud-mode'
import { devicePut, deviceToken, inkRm } from './device-blob'

useCloudMode()
// Keep the visual review screenshots on a wide canvas.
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
    await page.screenshot({ path: 'e2e/artifacts/drag-guides.png' })
    await page.mouse.up()
    await expect(page.getByTestId('tablet-width-guide')).toHaveCount(0)
})

test('native Paper Pro paper size selects the ink surface and page geometry', async ({ page }) => {
    const { RmDocument, lww, crdtId } = await import('../packages/rm-format/src/index')
    const notebook = '11111111-1111-4111-a111-111111111111'
    const token = await deviceToken()
    const bytes = await inkRm(1)
    const existing = RmDocument.parse(bytes)
    const scene = RmDocument.parse(bytes)
    scene.blocks.push({
        type: 'sceneInfo', version: { min: 0, current: 1 }, extraData: new Uint8Array(),
        currentLayer: lww(crdtId(0, 0), scene.defaultLayerId()!),
        backgroundVisible: lww(crdtId(0, 0), true), rootDocumentVisible: lww(crdtId(0, 0), true),
        paperSize: [1620, 2160],
    })
    const cases = [
        { doc: existing, width: 1404, left: 0, margin: 263, template: 'P Lines small', nativeInk: false },
        { doc: scene, width: 2160, left: -1080, margin: 497, template: 'P Lines small', nativeInk: false },
        { doc: scene, width: 2160, left: -1080, margin: 312, template: 'LS Lines small', nativeInk: false },
        { doc: existing, width: 1404, left: 0, margin: null, template: 'Blank', nativeInk: false },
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
        await expect(nativeCanvas).toHaveCount(nativeInk ? 1 : 0)
        if (nativeInk) await expect(nativeCanvas).toHaveAttribute('data-camera', /"scale":/)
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
        page.getByTestId('tablet-width-guide').first().waitFor({ state: 'visible' })
            .then(() => page.screenshot({ path: 'e2e/artifacts/zoom-guides.png' })),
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

test('move dialog screenshot (visual review)', async ({ page }) => {
    await page.goto('/library')
    await expect(page.getByText('Dev Notebook')).toBeVisible({ timeout: 20000 })
    await page.getByRole('button', { name: 'Actions for Dev Notebook', exact: true }).click()
    await page.getByTestId('move-open-11111111-1111-4111-a111-111111111111').click()
    await expect(page.getByTestId('move-dialog')).toBeVisible()
    await page.screenshot({ path: 'e2e/artifacts/move-dialog.png' })
    await page.getByText('Cancel').click()
    await expect(page.getByTestId('move-dialog')).not.toBeVisible()
})

test('panel consistency screenshots (visual review)', async ({ page }) => {
    await page.goto('/app/11111111-1111-4111-a111-111111111111/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30000 })
    await page.getByTestId('layers-toggle').click()
    await page.waitForTimeout(300)
    await page.screenshot({ path: 'e2e/artifacts/panel-layers.png' })
    await page.getByTestId('history-toggle').click()
    await page.waitForTimeout(600)
    await page.screenshot({ path: 'e2e/artifacts/panel-history.png' })
    await page.getByRole('dialog', { name: 'Page history' }).getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Cloud synced', exact: true })).toBeVisible()
    await page.getByTestId('sync-toggle').click()
    await expect(page.getByTestId('sync-panel')).toContainText('does not confirm which edits are saved on a tablet')
    await page.screenshot({ path: 'e2e/artifacts/panel-sync.png' })
    await page.getByTestId('template-toggle').click()
    await page.waitForTimeout(600)
    await page.screenshot({ path: 'e2e/artifacts/panel-template.png' })
})
