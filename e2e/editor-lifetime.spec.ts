import { expect, test } from '@playwright/test'
import { useCloudMode } from './cloud-mode'

useCloudMode()

test('leaving a notebook releases its editor handles and reopening installs live ones', async ({ page }) => {
    await page.goto('/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const handles = () => page.evaluate(() => {
        const live = window as unknown as { __weftEditor?: unknown; __weftController?: unknown }
        return [!!live.__weftEditor, !!live.__weftController]
    })
    expect(await handles()).toEqual([true, true])
    await page.getByRole('link', { name: 'Back to Library', exact: true }).click()
    await expect(page).toHaveURL(/\/library(?:\?|$)/)
    await expect.poll(handles).toEqual([false, false])
    await expect(page.getByRole('link', { name: 'Centered Notes', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect.poll(handles).toEqual([true, true])
    await expect.poll(() => page.locator('.tl-shape').count()).toBeGreaterThanOrEqual(3)
})

test('turning a PDF page keeps the toolbar visible during the edit guard', async ({ page }) => {
    const doc = '33333333-3333-4333-a333-333333333333'
    const first = 'cccccccc-cccc-4ccc-accc-cccccccccccc'
    const next = 'cccc0001-0000-4000-a000-0000000000cc'
    const release = Promise.withResolvers<void>()
    await page.route(`**/api/documents/${doc}/pages/${next}/**`, async route => {
        if (route.request().method() === 'GET') await release.promise
        await route.continue()
    })

    try {
        await page.goto(`/app/${doc}/${first}`)
        await expect(page.getByTestId('pdf-underlay')).toBeVisible()
        const toolbar = page.locator('.tlui-toolbar').first()
        await expect(toolbar).toBeVisible()
        await page.getByTestId('sync-status').click()
        await expect(page.getByTestId('sync-panel')).toBeVisible()
        const outgoing = await toolbar.elementHandle()
        await page.getByTestId('page-strip').getByRole('link', { name: 'Next page' }).click()

        const opening = page.locator('[data-testid="editor-root"] .wf-editor-opening')
        await expect(opening).toBeVisible()
        expect((await opening.boundingBox())?.height).toBeLessThan(60)
        await expect(toolbar).toBeVisible()
        await expect(page.getByTestId('sync-panel')).toBeHidden()
        expect(await outgoing?.evaluate(node => node.isConnected && !!node.closest('[inert]'))).toBe(true)

        release.resolve()
        await expect(opening).toHaveCount(0)
        expect(await outgoing?.evaluate(node => node.isConnected && !node.closest('[inert]'))).toBe(true)
        await expect(page.locator('.tl-canvas')).toBeVisible()
    } finally {
        release.resolve()
    }
})
