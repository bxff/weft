import { expect, test } from '@playwright/test'
import type { Editor, TLShapeId } from 'tldraw'
import { useCloudMode } from './cloud-mode'

useCloudMode()

for (const width of [1440, 1280, 720, 390, 320]) {
    test(`editor and toolbar controls are both clickable at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 720 })
        // CI's seeded tablet ages out during the suite. Make the longest
        // status deterministic here instead of depending on test runtime.
        await page.route('**/api/sync-heartbeat', (route) =>
            route.fulfill({ json: { msAgo: 0, devices: [0, 120_000] } }),
        )
        await page.goto('/app/11111111-1111-4111-a111-111111111111/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')
        await expect(page.getByTestId('tablet-status')).toHaveText('a tablet offline')
        const synced = page.getByRole('button', { name: 'Cloud synced', exact: true })
        await expect(synced).toBeVisible()
        await expect(synced.getByText('A tablet offline', { exact: true })).toBeVisible()
        await page.evaluate(() => document.fonts.ready.then(() => {}))

        for (const name of ['layers', 'history', 'template']) {
            const toggle = page.getByTestId(`${name}-toggle`)
            await toggle.click()
            await expect(page.getByTestId(`${name}-panel`)).toBeVisible()
            await toggle.click()
        }
        await synced.click()
        await expect(page.getByTestId('sync-panel'))
            .toContainText('Check the tablet to confirm its saved edits.')
        if (width <= 390) {
            const status = synced.locator('.wf-sync-text')
            const statusHeight = (await status.boundingBox())!.height
            const lineHeight = await status.evaluate(node => parseFloat(getComputedStyle(node).lineHeight))
            expect(statusHeight).toBeLessThanOrEqual(lineHeight + 1)
            const menu = (await page.getByTestId('main-menu.button').boundingBox())!
            const panel = (await page.getByTestId('sync-panel').boundingBox())!
            expect(panel.x).toBeGreaterThan(menu.x + menu.width)
        }
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('sync-panel')).toHaveCount(0)
        await expect(synced).toBeFocused()
        await page.getByRole('link', { name: 'Back to Files' }).click({ trial: true })
        await page.getByTestId('tools.draw').click()
        if (width === 390) {
            await page.getByTestId('tools.device-text').click({ trial: true })
        }
        if (width === 320) {
            const more = page.getByTestId('tools.more-button')
            await more.focus()
            await more.press('Enter')
            const nativeText = page.getByTestId('tools.more.device-text')
            await expect(nativeText).toBeVisible()
            await nativeText.click({ trial: true })
            await page.keyboard.press('Escape')
        }

        const dock = await page.locator('.wf-dock').boundingBox()
        const canvas = await page.locator('.tl-canvas').boundingBox()
        expect(dock!.x).toBeGreaterThanOrEqual(8)
        expect(dock!.y + dock!.height).toBeLessThanOrEqual(canvas!.y + 1)
    })
}

test('layers actions stay clear of the style panel in short and mobile viewports', async ({ page }) => {
    const created = await page.request.post('/api/documents/new', { data: { name: 'Dock action test' } })
    expect(created.ok()).toBe(true)
    const { id, doc } = await created.json()
    await page.goto(`/app/${id}/${doc.pages[0].id}`)
    await expect(page.getByRole('button', { name: 'Cloud synced', exact: true })).toBeVisible()
    await page.evaluate(() => document.fonts.ready.then(() => {}))
    const shape = 'shape:dock-selection' as TLShapeId
    await page.evaluate((id) => {
        const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
        editor.createShape({ id, type: 'geo', x: 90, y: 140, props: { geo: 'rectangle', w: 100, h: 120 } })
    }, shape)

    const layers = page.getByTestId('layers-panel')
    const toggle = page.getByTestId('layers-toggle')
    const rail = page.locator('.tlui-style-panel__wrapper')
    const rows = layers.getByTestId(/^layer-row-/)
    for (const [width, height] of [[841, 450], [840, 450], [641, 320], [390, 650]]) {
        await page.setViewportSize({ width, height })
        for (const selection of [[], [shape]]) {
            await page.evaluate((ids) => {
                const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
                editor.select(...ids)
            }, selection)
            await toggle.click()
            await expect(layers).toBeVisible()
            const box = (await layers.boundingBox())!
            expect(box.x).toBeGreaterThanOrEqual(8)
            expect(box.y).toBeGreaterThanOrEqual(0)
            expect(box.x + box.width).toBeLessThanOrEqual(width - 8)
            expect(box.y + box.height).toBeLessThanOrEqual(height)
            if (width > 640) {
                await expect(rail).toBeVisible()
                expect(box.x + box.width).toBeLessThan((await rail.boundingBox())!.x)
            }
            const before = await rows.count()
            await layers.getByRole('button', { name: '+ layer', exact: true }).click()
            await expect(rows).toHaveCount(before + 1)
            await toggle.click()
        }
    }
})
