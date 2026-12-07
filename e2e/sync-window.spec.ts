import { expect, test } from '@playwright/test'
import { useCloudMode } from './cloud-mode'

useCloudMode()
test.use({ serviceWorkers: 'block' })

const doc = '11111111-1111-4111-a111-111111111111'
const sheet = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const notebook = `/app/${doc}/${sheet}`

test('a tablet-only notebook stays listed and waits for the original to come back', async ({ page }) => {
    let availability: 'on-tablet' | 'fetching' | 'ready' = 'ready'
    let tabletOnline = false
    let fetchAttempts = 0
    const confirmedOpens: unknown[] = []
    const fetchQueued = Promise.withResolvers<void>()
    const allowRestore = Promise.withResolvers<void>()
    const freshSnapshotRequested = Promise.withResolvers<boolean>()
    const allowSnapshot = Promise.withResolvers<void>()
    let holdSnapshot = false

    await page.route('**/api/sync-window', async route => {
        if (availability === 'fetching') {
            await allowRestore.promise
            availability = 'ready'
        }
        await route.fulfill({ json: {
            enabled: true,
            usedBytes: 1024 ** 3,
            capBytes: 2 * 1024 ** 3,
            documents: availability === 'ready' ? {} : { [doc]: availability },
        } })
    })
    await page.route('**/api/documents', async route => {
        const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } })
        const body = await response.json()
        const entry = body.documents.find((item: { id: string }) => item.id === doc)
        if (entry && availability !== 'ready') entry.availability = availability
        await route.fulfill({ response, json: body })
    })
    await page.route(`**/api/documents/${doc}/open`, async route => {
        confirmedOpens.push(route.request().postDataJSON())
        await route.continue()
    })
    await page.route(`**/api/documents/${doc}/fetch`, async route => {
        expect(route.request().method()).toBe('POST')
        fetchAttempts++
        if (!tabletOnline) {
            await route.fulfill({ status: 503, json: { error: 'tablet-unavailable' } })
            return
        }
        availability = 'fetching'
        fetchQueued.resolve()
        await route.fulfill({ status: 202, json: { availability } })
    })
    await page.route(`**/api/documents/${doc}/pages/${sheet}/snapshot`, async route => {
        if (holdSnapshot) {
            freshSnapshotRequested.resolve(!route.request().headers()['x-if-snapshot-seq-gt'])
            await allowSnapshot.promise
        }
        await route.continue()
    })

    try {
        await page.goto('/settings')
        const settings = page.getByTestId('storage-section')
        await expect(settings.getByRole('heading', { name: '50-day sync window' })).toBeVisible()
        await expect(settings.getByText(/Hosted storage 1.00 GB of 2.00 GB/)).toBeVisible()
        await expect(settings.getByText(/If you lose or reset your tablet/)).toBeVisible()

        await page.goto(notebook)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect.poll(() => confirmedOpens).toEqual([{ page: sheet, current: true }])
        availability = 'on-tablet'

        await page.goto('/library')
        const card = page.locator(`a[href="${notebook}"]`)
        await expect(card).toBeVisible()
        await expect(page.getByText('On tablet', { exact: true })).toBeVisible()
        await card.click()
        await expect(page).toHaveURL(new RegExp(notebook + '$'))
        await expect(page.getByRole('status').filter({ hasText: 'Wake it, connect it to Wi-Fi' })).toBeVisible()
        await expect(page.locator('.tl-canvas')).toHaveCount(0)
        expect(fetchAttempts).toBe(1)

        tabletOnline = true
        await page.getByRole('button', { name: 'Try again' }).click()
        await fetchQueued.promise
        await expect(page.getByText('Fetching this notebook from your tablet…')).toBeVisible()
        await expect(page.locator('.tl-canvas')).toHaveCount(0)
        holdSnapshot = true
        allowRestore.resolve()
        expect(await freshSnapshotRequested.promise).toBe(true)
        await expect(page.locator('.tl-canvas:not([inert] *)')).toHaveCount(0)
        expect(confirmedOpens).toHaveLength(1)
        allowSnapshot.resolve()
        await expect(page.locator('.tl-canvas:not([inert] *)').first()).toBeVisible()
        await expect(page).toHaveURL(new RegExp(notebook + '$'))
        expect(fetchAttempts).toBe(2)
        await expect.poll(() => confirmedOpens).toEqual([{ page: sheet, current: true }, { page: sheet, current: true }])
    } finally {
        allowRestore.resolve()
        allowSnapshot.resolve()
    }
})
