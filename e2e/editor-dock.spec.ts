import { expect, test } from '@playwright/test'
import type { Editor, TLShapeId } from 'tldraw'
import { useCloudMode } from './cloud-mode'

useCloudMode()

test('notebook panels dismiss with Escape and return focus to the trigger', async ({ page }) => {
    await page.goto('/app/11111111-1111-4111-a111-111111111111/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const layers = page.getByRole('button', { name: 'Layers', exact: true })
    const panel = page.getByRole('region', { name: 'Layers' })
    await layers.press('Enter')
    await expect(panel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(layers).toBeFocused()
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'Notebook', exact: true }).hover()
    await page.getByRole('menuitem', { name: 'Layers', exact: true }).click()
    await expect(panel).toBeVisible()
})

for (const width of [1440, 1280, 720, 390]) {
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
        await page.evaluate(() => document.fonts.ready.then(() => {}))

        for (const name of ['layers', 'history', 'template', 'sync']) {
            const toggle = page.getByTestId(`${name}-toggle`)
            const bounds = (await toggle.boundingBox())!
            expect(bounds.width).toBeGreaterThanOrEqual(40)
            expect(bounds.height).toBe(40)
            const icon = (await toggle.locator('svg').boundingBox())!
            expect(icon.width).toBe(20)
            expect(icon.height).toBe(20)
        }

        for (const name of ['layers', 'history', 'template']) {
            const toggle = page.getByTestId(`${name}-toggle`)
            await toggle.click()
            await expect(page.getByTestId(`${name}-panel`)).toBeVisible()
            if (name === 'history') await page.keyboard.press('Escape')
            else await toggle.click()
            await expect(page.getByTestId(`${name}-panel`)).toBeHidden()
        }
        if (width === 1440) {
            await synced.hover()
            const tooltip = page.getByRole('tooltip', { name: 'Sync status' })
            await expect(tooltip).toBeVisible()
            expect((await tooltip.boundingBox())!.x).toBeLessThan((await synced.boundingBox())!.x)
        }
        await synced.click()
        await expect(page.getByTestId('sync-panel'))
            .toContainText('does not confirm which edits are saved on a tablet')
        await synced.click()
        await page.getByTestId('tools.draw').click()

        const dock = await page.locator('.wf-dock').boundingBox()
        expect(dock?.x).toBeGreaterThanOrEqual(8)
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
            await layers.getByRole('button', { name: 'New layer', exact: true }).click()
            await expect(rows).toHaveCount(before + 1)
            await toggle.click()
        }
    }
})
