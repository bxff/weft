import { expect, test } from '@playwright/test'

import { onePagePdf } from './pdf-fixture'

test('a cached source underlay remains offline-readable only in its original account', async ({ page, request, baseURL }) => {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const file = `/api/documents/${doc}/file`
    const notebook = `/app/${doc}/${sheet}`
    const first = 'pdf-a', second = 'pdf-b'
    for (const user of [first, second]) {
        const response = await request.put('/api/documents', {
            headers: { authorization: 'Bearer dev:' + user },
            data: { documents: [{ id: doc, name: 'PDF fixture', type: 'pdf', parent: '',
                pages: [{ id: sheet, fileIndex: 0 }], lastModified: 1 }] },
        })
        expect(response.ok()).toBe(true)
    }
    const uploaded = await request.put(file, {
        headers: { authorization: 'Bearer dev:' + first, 'content-type': 'application/pdf' },
        data: onePagePdf(),
    })
    expect(uploaded.ok()).toBe(true)
    await page.addInitScript(({ relay, user }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        if (!localStorage.getItem('weft-dev-user')) localStorage.setItem('weft-dev-user', user)
    }, { relay: baseURL!, user: first })
    await page.goto(notebook)
    const image = page.locator('img[src^="data:image/jpeg"]')
    await expect(image).toHaveCount(1)
    const original = await image.getAttribute('src')
    await page.route('**' + file, (route) => route.abort('connectionfailed'))
    const select = async (user: string) => {
        await page.evaluate((value) => localStorage.setItem('weft-dev-user', value), user)
        await page.reload()
    }
    const unavailable = page.waitForEvent('console', (message) =>
        message.text().includes('pdf underlay failed')).then(() => 'unavailable')
    await select(second)
    expect(await Promise.race([unavailable, image.waitFor().then(() => 'rendered')])).toBe('unavailable')
    await expect(image).toHaveCount(0)

    await select(first)
    await expect(image).toHaveAttribute('src', original!)
})

test('an open tablet-only PDF resumes watching after temporary relay failures', async ({ page, request, baseURL }) => {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const user = 'pdf-reopen'
    const headers = { authorization: 'Bearer dev:' + user }
    const file = `/api/documents/${doc}/file`
    const path = `/app/${doc}/${sheet}`
    const catalog = await request.put('/api/documents', {
        headers,
        data: { documents: [{ id: doc, name: 'Tablet-only PDF', type: 'pdf',
            parent: '', pages: [{ id: sheet, fileIndex: 0 }], lastModified: 1 }] },
    })
    expect(catalog.ok()).toBe(true)
    await page.addInitScript(({ relay, user }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', user)
    }, { relay: baseURL!, user })
    await page.goto(path)
    await expect(page.getByRole('application', { name: 'tldraw' })).toBeVisible({ timeout: 30_000 })
    const banner = page.getByTestId('cold-source-banner')
    await expect(banner).toBeVisible()
    const image = page.locator('img[src^="data:image/jpeg"]')
    await expect(image).toHaveCount(0)
    let failures = 0
    await page.route('**' + file, route => {
        if (failures >= 3) return route.continue()
        failures++
        return route.fulfill({ status: 503 })
    })
    const uploaded = await request.put(file, {
        headers: { ...headers, 'content-type': 'application/pdf' }, data: onePagePdf(),
    })
    expect(uploaded.ok()).toBe(true)
    await expect(image).toHaveCount(1, { timeout: 25_000 })
    expect(failures).toBe(3)
    await expect(banner).toHaveCount(0)
    await expect(page).toHaveURL(new URL(path, baseURL!).href)
})
