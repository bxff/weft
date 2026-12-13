import { expect, test } from '@playwright/test'
import { addText, button, createItem, createLibrary, login, openNotebook, unlock } from './notebook'

test('a saved edit survives an offline reload and reaches another browser from My files', async ({ browser, context, page }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Offline notebook')
    await openNotebook(page, 'Offline notebook')
    await page.evaluate(async () => { await navigator.serviceWorker.ready })
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)

    await context.setOffline(true)
    await addText(page, 'Written offline')
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    await page.reload()
    await unlock(page, key)
    await openNotebook(page, 'Offline notebook')
    await expect(page.locator('.tl-shape[data-shape-type=text]')).toContainText('Written offline')
    await button(page, 'Close').click()
    await expect(button(page, 'Offline notebook')).toBeVisible()
    const upload = page.waitForResponse(r => r.request().method() === 'PUT' && r.ok())
    await context.setOffline(false)
    await upload
    await expect(page.getByText('Edits saved on this device.', { exact: false })).toBeHidden()

    const other = await browser.newPage()
    await login(other)
    await unlock(other, key)
    await openNotebook(other, 'Offline notebook')
    await expect(other.locator('.tl-shape[data-shape-type=text]')).toContainText('Written offline')
    await other.close()
    const cached = await page.evaluate(async () =>
        (await Promise.all((await caches.keys()).map(async id => (await caches.open(id)).keys()))).flat().map(req => new URL(req.url).pathname))
    expect(cached.some(path => path.includes('weft_revisions') && path.endsWith('.wasm'))).toBe(true)
    expect(cached.every(path => !path.startsWith('/api/'))).toBe(true)
})

for (const otherBook of ['Open', 'Other']) {
    test(`a second tab saves ${otherBook} offline and closes while the first notebook is open`, async ({ browser, context, page }) => {
        const key = await createLibrary(page)
        await createItem(page, 'Open')
        await openNotebook(page, 'Open')
        const second = await context.newPage()
        await second.goto('/library')
        await unlock(second, key)
        if (otherBook === 'Other') await createItem(second, otherBook)
        await openNotebook(second, otherBook)
        await context.setOffline(true)
        await addText(second, 'Saved in the closed tab')
        await expect(second.getByText('Saved in this browser.', { exact: true })).toBeVisible()
        await second.close()
        await page.bringToFront()
        const upload = page.waitForResponse(r => r.request().method() === 'PUT' && r.ok())
        await context.setOffline(false)
        await upload

        const other = await browser.newPage()
        await login(other)
        await unlock(other, key)
        await openNotebook(other, otherBook)
        await expect(other.locator('.tl-shape[data-shape-type=text]')).toContainText('Saved in the closed tab')
        await other.close()
        if (otherBook === 'Open') {
            await expect(page.locator('.tl-shape[data-shape-type=text]')).toContainText('Saved in the closed tab', { timeout: 12_000 })
        }
    })
}
