import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Editor, TLShapeId } from 'tldraw'
import { useCloudMode } from './cloud-mode'

useCloudMode()

const panelLabels = { layers: 'Layers', history: 'Page history', template: 'Page templates' }

async function openNotebookPanel(page: Page, name: keyof typeof panelLabels, touch = false) {
    const activate = (locator: Locator) => touch ? locator.tap() : locator.click()
    if (page.viewportSize()!.width > 460) {
        await activate(page.getByTestId(`${name}-toggle`))
        return
    }
    await activate(page.getByTestId('main-menu.button'))
    await activate(page.getByRole('menuitem', { name: panelLabels[name], exact: true }))
}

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

test('the editor menu runs tldraw Undo and Redo and lists Weft shortcuts', async ({ page }) => {
    const created = await page.request.post('/api/documents/new', { data: { name: 'Editor menu test' } })
    expect(created.ok()).toBe(true)
    const { id, doc } = await created.json()
    await page.goto(`/app/${id}/${doc.pages[0].id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const shapeId = 'shape:menu-undo-test' as TLShapeId
    await page.evaluate((id) => {
        const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
        editor.markHistoryStoppingPoint('menu test shape')
        editor.createShape({ id, type: 'geo', x: 90, y: 140 })
    }, shapeId)
    const shapePresent = () => page.evaluate((id) => {
        const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
        return !!editor.getShape(id)
    }, shapeId)
    const menu = page.getByTestId('main-menu.button')
    for (const [label, present] of [['Undo', false], ['Redo', true]] as const) {
        await menu.click()
        await page.getByRole('menuitem', { name: 'Edit', exact: true }).hover()
        await page.getByRole('menuitem', { name: new RegExp(`^${label}\\b`) }).click()
        await expect(menu).toHaveAttribute('aria-expanded', 'false')
        await expect.poll(shapePresent).toBe(present)
    }
    await menu.click()
    await page.getByRole('menuitem', { name: 'Keyboard shortcuts', exact: true }).click()
    const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect(shortcuts.getByText('reMarkable text', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(shortcuts).toBeHidden()
})

for (const [width, touch] of [[1440, false], [390, true]] as const) {
    test.describe(`focus mode at ${width}px`, () => {
        test.use({ viewport: { width, height: 720 }, hasTouch: touch, isMobile: touch })

        test('keeps notebook sync accessible and the exit button reachable', async ({ page }) => {
            await page.goto('/app/11111111-1111-4111-a111-111111111111/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')
            await expect(page.getByTestId('sync-status')).toHaveText('synced')
            const tools = page.getByTestId('tools.draw')
            const activate = (control: Locator) => touch ? control.tap() : control.click()
            await activate(page.getByTestId('main-menu.button'))
            const preferences = page.getByRole('menuitem', { name: 'Preferences', exact: true })
            if (touch) await preferences.tap()
            else await preferences.hover()
            await activate(page.getByRole('menuitemcheckbox', { name: /^Focus mode\b/i }))
            await expect(tools).toBeHidden()
            const sync = page.getByTestId('sync-toggle')
            await activate(sync)
            await expect(page.getByTestId('sync-panel')).toBeVisible()
            await activate(sync)
            if (touch) {
                await page.route('**/translations/ar.json', route => route.fulfill({
                    path: 'apps/web/node_modules/@tldraw/assets/translations/ar.json',
                    headers: { 'Access-Control-Allow-Origin': '*' },
                }))
                await page.evaluate(() => {
                    const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
                    editor.user.updateUserPreferences({ locale: 'ar' })
                })
                await expect(page.locator('.tl-container')).toHaveAttribute('dir', 'rtl')
                await openNotebookPanel(page, 'layers', touch)
                await expect(page.getByTestId('layers-panel')).toBeVisible()
                await page.keyboard.press('Escape')
                await expect(page.getByTestId('layers-panel')).toBeHidden()
            }
            await activate(page.locator('.tlui-focus-button'))
            await expect(tools).toBeVisible()
        })
    })
}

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
            if (width <= 460 && name !== 'sync') {
                await expect(toggle).toBeHidden()
                continue
            }
            const bounds = (await toggle.boundingBox())!
            expect(bounds.width).toBeGreaterThanOrEqual(40)
            expect(bounds.height).toBe(40)
            const icon = (await toggle.locator('svg').boundingBox())!
            expect(icon.width).toBe(16)
            expect(icon.height).toBe(16)
        }

        for (const name of ['layers', 'history', 'template'] as const) {
            await openNotebookPanel(page, name)
            await expect(page.getByTestId(`${name}-panel`)).toBeVisible()
            await page.keyboard.press('Escape')
            await expect(page.getByTestId(`${name}-panel`)).toBeHidden()
            if (width <= 460) await expect(page.getByTestId('main-menu.button')).toBeFocused()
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
    const rail = page.locator('.tlui-style-panel__wrapper')
    const rows = layers.getByTestId(/^layer-row-/)
    for (const [width, height] of [[841, 450], [840, 450], [641, 320], [390, 650]]) {
        await page.setViewportSize({ width, height })
        for (const selection of [[], [shape]]) {
            await page.evaluate((ids) => {
                const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
                editor.select(...ids)
            }, selection)
            await openNotebookPanel(page, 'layers')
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
            await page.keyboard.press('Escape')
            await expect(layers).toBeHidden()
        }
    }
})
