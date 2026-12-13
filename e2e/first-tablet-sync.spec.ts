import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
    await page.addInitScript((user) => {
        localStorage.setItem('weft-dev-user', user)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-server-url', location.origin)
    }, 'first-sync-' + crypto.randomUUID())
})

test('install, tablet contact, empty list, and arriving notebook are distinct', async ({ page, request }) => {
    // This browser cannot subscribe to updates. The guided view still recovers.
    await page.routeWebSocket('**/ws?*', (ws) => ws.close())
    const user = await page.goto('/library?setup=1').then(() => page.evaluate(() => localStorage.getItem('weft-dev-user')))
    const { token } = await (await request.post('/api/pair', { headers: { authorization: 'Bearer dev:' + user } })).json()
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Waiting for your tablet' })).toBeVisible()
    const headers = { 'x-device-token': token }
    expect((await request.get('/api/sync-exclusions', { headers })).ok()).toBe(true)
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByRole('heading', { name: 'A tablet reached Weft' })).toBeVisible()

    expect((await request.put('/api/documents', { headers, data: { documents: [] } })).ok()).toBe(true)
    await page.reload()
    await expect(page.getByText('No notebooks have appeared yet.', { exact: false })).toBeVisible()
    const doc = crypto.randomUUID()
    const firstPage = crypto.randomUUID()
    expect((await request.put('/api/documents', { headers, data: { documents: [{
        id: doc, name: 'First tablet notebook', type: 'notebook', parent: '',
        lastModified: Date.now(), pages: [{ id: firstPage, template: 'Blank' }],
    }] } })).ok()).toBe(true)

    await expect(page.getByText('First tablet notebook', { exact: true })).toBeVisible({ timeout: 15_000 })
    const hint = page.getByText('Notebook names can appear before their pages and files finish uploading.')
    await expect(hint).toBeVisible()
    await page.getByRole('button', { name: 'Dismiss' }).click()
    await expect(hint).toHaveCount(0)
    await expect(page).toHaveURL(/\/library$/)
})

test('a cached empty list cannot hide a failed request; retry restores setup', async ({ page }) => {
    // Isolate the manual Retry path from automatic refresh on socket reconnect.
    await page.routeWebSocket('**/ws?*', ws => ws.close())
    const setup = page.getByRole('heading', { name: 'Set up your tablet to sync' })
    await page.goto('/library')
    await expect(setup).toBeVisible()

    const docs = '**/api/documents'
    await page.route(docs, (route) => route.fulfill({ status: 503, json: { error: 'temporarily unavailable' } }))
    await page.reload()
    await expect(page.getByText('Couldn’t load your notebooks.')).toBeVisible()
    await expect(setup).toHaveCount(0)
    await page.unroute(docs)
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(setup).toBeVisible()
})

test('old relay shows neutral copy instead of asking users to set up again', async ({ page }) => {
    await page.route('**/api/tablet-setup', (route) => route.fulfill({ status: 404 }))
    await page.goto('/library')
    await expect(page.getByRole('heading', { name: 'No notebooks in Weft yet' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Set up your tablet to sync' })).toHaveCount(0)
})
