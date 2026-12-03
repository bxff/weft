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
        if (width === 320) {
            const created = await page.request.post('/api/documents/new', {
                data: { name: 'Keyboard text choices' },
            })
            expect(created.ok()).toBe(true)
            const { id, doc } = await created.json()
            await page.goto(`/app/${id}/${doc.pages[0].id}`)
        } else {
            await page.goto('/app/11111111-1111-4111-a111-111111111111/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')
        }
        await expect(page.getByTestId('tablet-status')).toHaveText('a tablet offline')
        const synced = page.getByRole('button', { name: 'Cloud synced', exact: true })
        await expect(synced).toBeVisible()
        await expect(synced.getByText('A tablet offline', { exact: true })).toBeVisible()
        await page.evaluate(() => document.fonts.ready.then(() => {}))

        const menu = page.getByTestId('main-menu.button')
        await expect(page.getByTestId('style.panel')).toHaveCount(0)
        for (const name of ['layers', 'history', 'template']) {
            await expect(page.getByTestId(`main-menu.${name}`)).toHaveCount(0)
            await menu.click()
            await page.getByTestId(`main-menu.${name}`).click()
            await expect(page.getByTestId(`${name}-panel`)).toBeVisible()
            await expect(page.getByTestId(`${name}-panel`).getByRole('heading')).toBeFocused()
            await page.keyboard.press('Escape')
            await expect(page.getByTestId(`${name}-panel`)).toHaveCount(0)
            await expect(menu).toBeFocused()
        }
        await synced.click()
        const syncPanel = page.getByTestId('sync-panel')
        await expect(syncPanel).toContainText('Check the tablet to confirm its saved edits.')
        await expect(syncPanel).toContainText('A tablet is offline.')
        if (width <= 390) {
            const status = synced.locator('.wf-sync-text')
            const statusHeight = (await status.boundingBox())!.height
            const lineHeight = await status.evaluate(node => parseFloat(getComputedStyle(node).lineHeight))
            expect(statusHeight).toBeLessThanOrEqual(lineHeight + 1)
        }
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('sync-panel')).toHaveCount(0)
        await expect(synced).toBeFocused()
        await page.getByRole('link', { name: 'Back to Library' }).click({ trial: true })
        await page.getByTestId('tools.draw').click()
        const style = page.getByTestId('mobile-styles.button')
        await style.focus()
        await style.press('Enter')
        await expect(page.getByTestId('style.panel')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('style.panel')).toHaveCount(0)
        await expect(style).toBeFocused()
        if (width === 390) {
            await page.getByTestId('tools.device-text').click({ trial: true })
        }
        if (width === 320) {
            const more = page.getByTestId('tools.more-button')
            await more.focus()
            await more.press('Enter')
            const nativeText = page.getByTestId('tools.more.device-text')
            await expect(nativeText).toBeVisible()
            const focusedTool = page.getByTestId('tools.more-content').locator('button:focus')
            await expect(focusedTool).toHaveCount(1)
            for (let i = 0; i < 6; i++) {
                const previous = await focusedTool.getAttribute('data-testid')
                if (previous === 'tools.more.device-text') break
                await page.keyboard.press('ArrowRight')
                await expect(focusedTool).not.toHaveAttribute('data-testid', previous!)
            }
            await expect(nativeText).toBeFocused()
            await page.keyboard.press('Enter')
            await expect.poll(() => page.evaluate(() =>
                (window as unknown as { __weftEditor: Editor }).__weftEditor.getEditingShapeId()
            )).toBe('shape:device-text')
            await expect(page.locator('[contenteditable="true"][role="textbox"]')).toBeFocused()
            await page.keyboard.press('Escape')
        }

        if (width === 1440 || width === 390) {
            const hide = page.getByRole('button', { name: 'Hide tools', exact: true })
            const show = page.getByRole('button', { name: 'Show tools', exact: true })
            await synced.click()
            await expect(syncPanel).toBeVisible()
            const hideBox = (await hide.boundingBox())!
            await hide.focus()
            await hide.press('Enter')
            await expect(show).toBeFocused()
            const showBox = (await show.boundingBox())!
            const hideCenter = hideBox.x + hideBox.width / 2
            expect(Math.abs(showBox.x + showBox.width - hideBox.x - hideBox.width)).toBeLessThan(2)
            expect(hideCenter).toBeGreaterThanOrEqual(showBox.x)
            expect(hideCenter).toBeLessThanOrEqual(showBox.x + showBox.width)
            await expect(menu).toHaveCount(0)
            await expect(page.getByTestId('tools.draw')).toHaveCount(0)
            await expect(syncPanel).toBeVisible()
            await expect(page.getByRole('link', { name: 'Back to Library' })).toBeVisible()
            await show.press('Enter')
            await expect(hide).toBeFocused()
            await expect(menu).toBeVisible()
            await page.keyboard.press('Escape')
            await expect(syncPanel).toHaveCount(0)
        }

        const dock = await page.locator('.wf-dock').boundingBox()
        const canvas = await page.locator('.tl-canvas').boundingBox()
        expect(dock!.x).toBeGreaterThanOrEqual(8)
        expect(dock!.x + dock!.width).toBeLessThanOrEqual(width - 40)
        expect(canvas!.y).toBe(0)
    })
}

test('layers actions stay reachable in short and mobile viewports', async ({ page }) => {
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
    const menu = page.getByTestId('main-menu.button')
    const rows = layers.getByTestId(/^layer-row-/)
    for (const [width, height] of [[841, 450], [840, 450], [641, 320], [390, 650]]) {
        await page.setViewportSize({ width, height })
        for (const selection of [[], [shape]]) {
            await page.evaluate((ids) => {
                const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
                editor.select(...ids)
            }, selection)
            await menu.click()
            await page.getByTestId('main-menu.layers').click()
            await expect(layers).toBeVisible()
            const box = (await layers.boundingBox())!
            expect(box.x).toBeGreaterThanOrEqual(8)
            expect(box.y).toBeGreaterThanOrEqual(0)
            expect(box.x + box.width).toBeLessThanOrEqual(width - 8)
            expect(box.y + box.height).toBeLessThanOrEqual(height)
            await expect(page.getByTestId('style.panel')).toHaveCount(0)
            const before = await rows.count()
            await layers.getByRole('button', { name: '+ layer', exact: true }).click()
            await expect(rows).toHaveCount(before + 1)
            await page.keyboard.press('Escape')
        }
    }
})

test.describe('touch tools', () => {
    test.use({ hasTouch: true, isMobile: true })

    for (const width of [390, 320]) {
        test(`the overflow labels both text tools at ${width}px`, async ({ page }) => {
            await page.setViewportSize({ width, height: 740 })
            const created = await page.request.post('/api/documents/new', {
                data: { name: 'Touch text choices' },
            })
            expect(created.ok()).toBe(true)
            const { id, doc } = await created.json()
            await page.goto(`/app/${id}/${doc.pages[0].id}`)
            await expect(page.getByTestId('sync-status')).toHaveText('synced')

            const menu = page.getByTestId('main-menu.button')
            await menu.tap()
            await expect(page.getByRole('menu').getByText('Touch text choices', { exact: true })).toBeVisible()
            await expect(page.getByRole('menuitem').first()).toHaveText('Fit page')
            await page.keyboard.press('Escape')
            if (width === 390) await expect(page.getByTestId('tools.device-text')).toBeVisible()

            const more = page.getByTestId('tools.more-button')
            await more.tap()
            const device = page.getByTestId('tools.more.device-text')
            const canvas = page.getByTestId('tools.more.text')
            for (const [button, label] of [[device, 'reMarkable text'], [canvas, 'Canvas text']] as const) {
                await expect(button).toBeVisible()
                const caption = await button.evaluate(node => getComputedStyle(node, '::before').content)
                expect(caption).toBe(JSON.stringify(label))
                expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44)
            }
            await canvas.tap()
            await expect.poll(() => page.evaluate(() =>
                (window as unknown as { __weftEditor: Editor }).__weftEditor.getCurrentToolId()
            )).toBe('text')
            await more.tap()
            await device.tap()
            await expect.poll(() => page.evaluate(() =>
                (window as unknown as { __weftEditor: Editor }).__weftEditor.getEditingShapeId()
            )).toBe('shape:device-text')
            await expect(page.locator('[contenteditable="true"][role="textbox"]')).toBeFocused()
        })
    }
})
