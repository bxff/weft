// Tests the production static build and the deployed relay, not a Vite dev server.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { chromium } from 'playwright'

const origin = new URL(process.argv[2]).origin
const password = process.env.WEFT_PASSWORD
assert.ok(password, 'set a disposable WEFT_PASSWORD')

const browser = await chromium.launch()
try {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const blocked = []
    await context.route('**/*', async (route) => {
        const url = new URL(route.request().url())
        if (url.origin === origin) return route.continue()
        // The SDK's best-effort license-usage ping is not needed to open the editor.
        // Block it in CI along with everything else, but fail on unexpected requests.
        if (!(url.origin === 'https://cdn.tldraw.com' && /^\/[^/]+\/watermarks\/watermark-track\.svg$/.test(url.pathname))) {
            blocked.push(url.origin + url.pathname)
        }
        await route.abort()
    })
    const wsOrigin = origin.replace(/^http/, 'ws')
    await context.routeWebSocket('**/*', (ws) => {
        const url = new URL(ws.url())
        if (url.origin === wsOrigin) return ws.connectToServer()
        blocked.push(url.origin)
        ws.close()
    })

    const page = await context.newPage()
    const health = await page.request.get(origin + '/api/health')
    assert.equal(health.status(), 200)
    assert.equal((await health.json()).authMode, 'password')
    assert.equal((await page.request.get(origin + '/api/documents')).status(), 401)

    await page.goto(origin + '/login')
    await page.getByTestId('selfhost-password').fill(password)
    // A full-page navigation can still be loading the library bundle after
    // click() returns. Check the authenticated read before timing UI rendering.
    const expectBrowserResponse = async (method, path) => {
        const response = await page.waitForResponse((r) =>
            r.url() === origin + path && r.request().method() === method,
        )
        assert.equal(response.status(), 200, `Self-host browser ${method} ${path}`)
        return response
    }
    const [, , list] = await Promise.all([
        expectBrowserResponse('POST', '/api/login'),
        page.waitForURL(origin + '/library'),
        expectBrowserResponse('GET', '/api/documents'),
        page.getByTestId('selfhost-login').click(),
    ])
    assert.deepEqual((await list.json()).documents, [], 'the isolated account starts with an empty library')
    await expect(page.getByRole('heading', { name: 'Set up your tablet to sync' })).toBeVisible()
    const font = await page.request.get(origin + '/fonts/rm/NotoSans-Regular.ttf')
    assert.equal(font.status(), 200)
    assert.deepEqual((await font.body()).subarray(0, 4), Buffer.from([0, 1, 0, 0]))

    await page.getByRole('link', { name: 'Setup instructions' }).click()
    await expect(page).toHaveURL(origin + '/install')
    const paired = page.waitForResponse((r) => r.url() === origin + '/api/pair' && r.request().method() === 'POST')
    await page.getByTestId('generate-setup').click()
    const pairing = await paired
    assert.equal(pairing.status(), 200)
    const { token } = await pairing.json()
    assert.ok(token)
    await expect(page.locator('.installer-cmd')).toContainText('--cloud ' + origin)
    await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeEnabled()

    const headers = { 'x-device-token': token }
    const now = Date.now()
    const name = 'Self-host smoke notebook'
    const pushed = await page.request.put(origin + '/api/documents', {
        headers,
        data: {
            documents: [
                {
                    id: randomUUID(),
                    name,
                    type: 'notebook',
                    parent: '',
                    lastModified: now,
                    pages: [{ id: randomUUID(), template: 'Blank' }],
                },
            ],
        },
    })
    assert.equal(pushed.status(), 200)
    await page.goto(origin + '/library')
    await page.getByText(name, { exact: true }).click()
    await expect(page.locator('.tl-canvas')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    const release = await page.request.get(origin + '/api/daemon/release?arch=aarch64', { headers })
    const expected = await readFile(process.env.WEFT_AARCH64_RELEASE)
    assert.equal(release.status(), 200)
    assert.deepEqual(await release.body(), expected)
    const etag = `"${createHash('sha256').update(expected).digest('hex')}"`
    assert.equal(release.headers().etag, etag)
    const missingArch = await page.request.get(origin + '/api/daemon/release?arch=armv7', { headers })
    assert.equal(missingArch.status(), 404)
    assert.equal((await missingArch.json()).error, 'no release configured')
    assert.deepEqual([...new Set(blocked)], [], 'self-host browser made an unexpected external request')
    console.log('Self-host smoke passed: local login, font, tablet pairing, notebook editor, and release bytes.')
} finally {
    await browser.close()
}
