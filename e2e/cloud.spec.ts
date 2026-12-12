/**
 * Cloud mode E2E: the same static build flips to a hosted store via settings.
 * Runs a real weft-cloud server in dev-token mode (CLOUD_DEV_USER=1, the
 * no-Clerk-keys path). Covers sign-in gate, doc browsing, drawing, pairing.
 */

import { test, expect, type Page } from '@playwright/test'
import { startTestRelay } from './test-relay'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const USER = 'e2e-cloud-user'
const AUTH = { authorization: `Bearer dev:${USER}` }
const DOC = '55555555-5555-4555-a555-555555555555'
const PAGE = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee'

let relay: Awaited<ReturnType<typeof startTestRelay>>

test.beforeAll(async () => {
    relay = await startTestRelay()
    // seed the store as the daemon would: doc list + one notebook page
    const docs = {
        documents: [
            {
                id: DOC,
                name: 'Cloud Notebook',
                parent: '',
                type: 'notebook',
                pages: [{ id: PAGE }],
                lastModified: 1_750_000_000_000,
            },
        ],
    }
    let r = await fetch(`${relay.origin}/api/documents`, {
        method: 'PUT',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify(docs),
    })
    expect(r.ok).toBe(true)
    const bytes = readFileSync(join(import.meta.dirname, '../fixtures/ferrari-xochitl-rewritten-merge.rm'))
    r = await fetch(`${relay.origin}/api/documents/${DOC}/pages/${PAGE}/rm`, {
        method: 'PUT',
        headers: { ...AUTH, 'x-base-revision': '', 'x-client-id': 'seed' },
        body: bytes,
    })
    expect(r.ok).toBe(true)
})

test.afterAll(() => {
    relay?.stop()
})

/** Flip the SPA into cloud mode (what the settings page persists). */
async function enterCloudMode(page: Page, devUser: string | null): Promise<void> {
    await page.goto('/')
    await page.evaluate(
        ([url, user]) => {
            localStorage.setItem('weft-server-url', url!)
            if (user) localStorage.setItem('weft-dev-user', user)
            else localStorage.removeItem('weft-dev-user')
            localStorage.setItem('weft-clerk-pk', '') // disable Clerk: exercise dev-token path
            localStorage.removeItem('weft-docs-cache') // must not inherit local-mode cache
        },
        [relay.origin, devUser],
    )
    await page.reload()
}

test('signed out: cloud mode shows the sign-in gate, not the daemon error', async ({ page }) => {
    await enterCloudMode(page, null)
    await page.goto('/library')
    await expect(page.getByText('Sign in to see your notebooks')).toBeVisible()
})

test('settings: self-host server override points the app at a cloud and lists docs', async ({
    page,
}) => {
    await page.goto('/')
    await page.evaluate((user) => {
        localStorage.setItem('weft-dev-user', user)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.removeItem('weft-server-url')
        localStorage.removeItem('weft-docs-cache')
    }, USER)

    await page.goto('/settings')
    await page.getByText('Self-hosted server', { exact: true }).click()
    await page.getByTestId('cloud-url').fill(relay.origin)
    await page.getByTestId('save-connection').click()
    await page.waitForTimeout(1000)
    await page.waitForLoadState('load')

    await page.goto('/library')
    await expect(page.getByText('Cloud Notebook')).toBeVisible()
})

test('settings: an empty sync list finishes loading', async ({ page }) => {
    await enterCloudMode(page, 'empty-sync-settings')
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    await expect(storage.getByText('No notebooks or folders to manage yet.')).toBeVisible()
    await expect(storage.getByText('Loading notebooks…')).toHaveCount(0)
})

test('settings: retry restores sync controls after the relay comes back', async ({ page }) => {
    await enterCloudMode(page, USER)
    const notebooks = relay.origin + '/api/documents'
    // Simulate an unreachable relay without blocking the web app itself.
    await page.route(notebooks, route => route.abort())
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    await expect(storage.getByRole('alert')).toHaveText('Could not load your sync settings. Check your connection and try again.')
    await expect(storage.getByRole('checkbox')).toHaveCount(0)

    await page.unroute(notebooks)
    await storage.getByRole('button', { name: 'Retry' }).click()
    await expect(storage.getByRole('alert')).toHaveCount(0)
    await expect(storage.getByRole('checkbox', { name: 'Cloud Notebook' })).toBeChecked()
})

test('settings: a missing exclusions list must be retried', async ({ page }) => {
    await enterCloudMode(page, USER)
    await page.route(relay.origin + '/api/sync-exclusions', route => route.fulfill({ json: { info: [] } }), { times: 1 })
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    await expect(storage.getByRole('alert')).toBeVisible()
    await expect(storage.getByRole('checkbox')).toHaveCount(0)
    await storage.getByRole('button', { name: 'Retry' }).click()
    await expect(storage.getByRole('checkbox', { name: 'Cloud Notebook' })).toBeChecked()
})

test('settings: unreachable sync reports do not block sync controls', async ({ page }) => {
    await enterCloudMode(page, USER)
    await page.route(relay.origin + '/api/telemetry/failures', route => route.abort())
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    await expect(storage.getByRole('checkbox', { name: 'Cloud Notebook' })).toBeChecked()
    await expect(storage.getByTestId('storage-meters')).toBeVisible()
})

test('settings: older or unavailable storage usage leaves PDF status unknown', async ({ page }) => {
    const user = 'e2e-settings-pdf'
    const id = 'settings-test-pdf'
    const seed = await fetch(relay.origin + '/api/documents', {
        method: 'PUT',
        headers: { authorization: `Bearer dev:${user}`, 'content-type': 'application/json' },
        body: JSON.stringify({ documents: [{ id, name: 'Cloud PDF', type: 'pdf', lastModified: 1, pages: [] }] }),
    })
    expect(seed.ok).toBeTruthy()
    await enterCloudMode(page, user)
    const usageUrl = relay.origin + '/api/usage/breakdown?include=source-availability'
    await page.route(usageUrl, route => route.fulfill({ status: 404 }))
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    const label = storage.getByTestId(`residency-chip-${id}`)
    await expect(storage.getByRole('checkbox', { name: 'Cloud PDF' })).toBeChecked()
    await expect(storage.getByTestId('storage-meters')).toHaveCount(0)
    await expect(label).toHaveText('PDF status unknown')

    // Older relays return storage counters without an availability list.
    await page.unroute(usageUrl)
    await page.route(usageUrl, async route => {
        const response = await route.fetch()
        const body = await response.json()
        delete body.availableSources
        await route.fulfill({ response, json: body })
    })
    await page.reload()
    await expect(storage.getByTestId('storage-meters')).toBeVisible()
    await expect(label).toHaveText('PDF status unknown')
    await expect(storage.getByTestId('pdf-availability-summary')).toHaveCount(0)
})

test('settings: show actual PDF and EPUB availability separately from exclusion', async ({ page }) => {
    const user = 'e2e-settings-source-status'
    const headers = { authorization: `Bearer dev:${user}`, 'content-type': 'application/json' }
    const put = (path: string, body: string | Uint8Array) =>
        fetch(relay.origin + path, { method: 'PUT', headers, body })
    const documents = [
        ['present', 'pdf', ''],
        ['missing', 'pdf', ''],
        ['book', 'epub', ''],
        ['skip', 'pdf', ''],
        ['folder', 'folder', ''],
        ['inside', 'pdf', 'folder'],
    ].map(([id, type, parent]) => ({ id, name: id, type, parent, lastModified: 1, pages: [] }))
    expect((await put('/api/documents', JSON.stringify({ documents }))).ok).toBeTruthy()
    for (const id of ['present', 'book', 'skip', 'inside']) {
        const bytes = id === 'book' ? new Uint8Array(1536) : id === 'skip' ? new Uint8Array(1024 ** 2) : new Uint8Array([1, 2, 3])
        expect((await put(`/api/documents/${id}/file`, bytes)).ok).toBeTruthy()
    }
    expect((await put('/api/sync-exclusions', JSON.stringify({ docs: ['skip'] }))).ok).toBeTruthy()

    await enterCloudMode(page, user)
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    await expect(storage.getByTestId('pdf-availability-summary')).toHaveText('2 of 3 selected PDFs available on the web')
    await expect(storage.getByTestId('residency-chip-present')).toHaveText('PDF available')
    await expect(storage.getByTestId('residency-chip-missing')).toHaveText('PDF unavailable')
    await expect(storage.getByTestId('residency-chip-book')).toHaveText('Preview available')
    const row = (id: string) => storage.locator('label').filter({ has: page.getByTestId(`sync-toggle-${id}`) })
    await expect(row('present').getByText('3 B', { exact: true })).toBeVisible()
    await expect(row('book').getByText('1.5 KB', { exact: true })).toBeVisible()
    await expect(row('skip').getByText('1.0 MB', { exact: true })).toBeVisible()
    await expect(storage.getByTestId('residency-chip-skip')).toHaveText('PDF available')
    await expect(storage.getByTestId('source-exclusion-skip')).toHaveText('Excluded from sync')
    await storage.getByTestId('sync-expand-folder').click()
    await storage.getByTestId('sync-toggle-folder').click()
    await expect(storage.getByTestId('source-exclusion-inside')).toHaveText('Excluded by folder')
    await expect(storage.getByTestId('pdf-availability-summary')).toHaveText('1 of 2 selected PDFs available on the web')

    expect((await put('/api/documents/missing/file', new Uint8Array([1, 2, 3]))).ok).toBeTruthy()
    await storage.getByRole('button', { name: 'Check again' }).click()
    await expect(storage.getByTestId('residency-chip-missing')).toHaveText('PDF available')
    await expect(storage.getByTestId('pdf-availability-summary')).toHaveText('2 of 2 selected PDFs available on the web')
})

test('settings: a failed sync toggle stays unchanged and can be retried', async ({ page }) => {
    await enterCloudMode(page, USER)
    const url = relay.origin + '/api/sync-exclusions'
    let failure: 'server' | 'network' | 'receipt' | null = 'server'
    await page.route(url, route => {
        if (route.request().method() !== 'PUT' || !failure) return route.continue()
        if (failure === 'network') return route.abort()
        if (failure === 'receipt') return route.fulfill({ json: { ok: false } })
        return route.fulfill({ status: 500 })
    })
    await page.goto('/settings')
    const storage = page.getByTestId('storage-section')
    const checkbox = storage.getByRole('checkbox', { name: 'Cloud Notebook' })
    const exclusions = async () => {
        const r = await fetch(url, { headers: AUTH })
        return (await r.json()).docs
    }
    await expect(checkbox).toBeChecked()

    for (const error of ['server', 'network', 'receipt'] as const) {
        failure = error
        await checkbox.press('Space')
        await expect(storage.getByRole('alert')).toHaveText('Could not confirm the sync change. Try again.')
        await expect(checkbox).toBeChecked()
        expect(await exclusions()).toEqual([])
    }

    failure = null
    await checkbox.click()
    await expect(checkbox).not.toBeChecked()
    await expect(storage.getByRole('alert')).toHaveCount(0)
    expect(await exclusions()).toEqual([DOC])

    await checkbox.click()
    await expect(checkbox).toBeChecked()
    expect(await exclusions()).toEqual([])
})

test('settings: replace old sync controls after another tab changes relay', async ({ page, context }) => {
    const alternate = await startTestRelay()
    try {
        await enterCloudMode(page, USER)
        await page.goto('/settings')
        const storage = page.getByTestId('storage-section')
        await expect(storage.getByRole('checkbox', { name: 'Cloud Notebook' })).toBeChecked()

        const other = await context.newPage()
        await other.goto('/settings')
        await other.getByTestId('cloud-url').fill(alternate.origin)
        await other.getByTestId('save-connection').click()
        await expect(storage.getByText('No notebooks or folders to manage yet.')).toBeVisible()
        await expect(storage.getByRole('checkbox')).toHaveCount(0)
        await other.close()
    } finally {
        alternate.stop()
    }
})

test('drawing in cloud mode advances the CLOUD revision', async ({ page }) => {
    const revOf = async () =>
        (
            await fetch(`${relay.origin}/api/documents/${DOC}/pages/${PAGE}/rm`, {
                headers: AUTH,
            })
        ).headers.get('x-rm-revision')
    const revBefore = await revOf()
    expect(revBefore).toBeTruthy()

    await enterCloudMode(page, USER)
    await page.goto(`/app/${DOC}/${PAGE}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', {
        timeout: 30_000,
    })
    // Dense pages keep every imported stroke in the editor and paint on one canvas.
    await expect.poll(() => page.evaluate(() => {
        const editor = (window as unknown as { __weftEditor?: import('tldraw').Editor }).__weftEditor
        return editor?.getCurrentPageShapes().filter(shape => shape.type === 'draw' && shape.meta.rmPointData).length ?? 0
    })).toBeGreaterThan(50)
    const ink = page.locator('[data-weft-ink-ready] canvas[data-camera]')
    await expect(ink).toBeVisible()
    expect(await ink.evaluate((canvas: HTMLCanvasElement) => {
        const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d')!
        copy.drawImage(canvas, 0, 0)
        const pixels = copy.getImageData(0, 0, canvas.width, canvas.height).data
        return pixels.some((alpha, i) => i % 4 === 3 && alpha > 0 && pixels[i - 3]! < 240)
    })).toBe(true)

    await page.keyboard.press('d')
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + 220, box.y + 220)
    await page.mouse.down()
    for (let i = 1; i <= 12; i++) {
        await page.mouse.move(box.x + 220 + i * 10, box.y + 220 + Math.sin(i) * 30)
    }
    await page.mouse.up()

    // seed revision is a content hash (blob PUT); after the edit it becomes
    // an op-head marker (`ops:<opHead>+<snapSeq>` or `snap:N`)
    await expect.poll(revOf, { timeout: 15_000 }).not.toBe(revBefore)
    expect(await revOf()).toMatch(/^(ops:\d+\+\d+|snap:\d+)$/)
})

test('pairing generates a working device token + link command', async ({ page }) => {
    await enterCloudMode(page, USER)
    await page.goto('/install')
    await page.getByTestId('generate-setup').click()
    await expect(page.locator('.installer-cmd')).toContainText('--token chd_', {
        timeout: 10_000,
    })
    const command = await page.locator('.installer-cmd').textContent()
    expect(command).toContain('bun apps/cli/src/cli.ts setup')
    expect(command).toContain(`--cloud ${relay.origin}`)

    const token = /--token (chd_[a-f0-9]+)/.exec(command!)![1]!
    const viaDevice = await fetch(`${relay.origin}/api/documents`, {
        headers: { 'x-device-token': token },
    })
    expect(viaDevice.ok).toBe(true)
    const body = (await viaDevice.json()) as { documents: { name: string }[] }
    expect(body.documents.some((d) => d.name === 'Cloud Notebook')).toBe(true)
})

test('API key management UI: create, copy-once, list, revoke', async ({ page }) => {
    page.on('dialog', (d) => void d.accept())
    await enterCloudMode(page, 'keymgmt-user')
    await page.goto('/settings/keys')
    await expect(page.getByRole('link', { name: 'API reference' })).toHaveAttribute('href', '/docs/api')

    await page.getByTestId('key-label').fill('my calendar app')
    await page.getByTestId('key-create').click()

    const secret = await page.getByTestId('key-secret').textContent()
    expect(secret).toMatch(/^chk_[a-f0-9]+$/)

    // shown once; the list must not expose the full secret
    await expect(page.getByText('my calendar app')).toBeVisible()
    await page.reload()
    await expect(page.getByText('my calendar app')).toBeVisible()
    await expect(page.getByTestId('key-secret')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Copy' })).toHaveCount(0)
    const bodyText = await page.locator('ul').textContent()
    expect(bodyText).not.toContain(secret!.slice(12, 30))

    const works = await page.request.get(`${relay.origin}/api/documents`, {
        headers: { 'x-api-key': secret! },
    })
    expect(works.status()).toBe(200)

    await page.getByTestId('revoke-my calendar app').click()
    await page.getByTestId('revoke-confirm').click()
    await expect(page.getByText('my calendar app')).toHaveCount(0, {
        timeout: 10_000,
    })
    const dead = await page.request.get(`${relay.origin}/api/documents`, {
        headers: { 'x-api-key': secret! },
    })
    expect(dead.status()).toBe(401)
})
