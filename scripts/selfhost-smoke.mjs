// Tests the production static build and the deployed relay, not a Vite dev server.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { chromium } from 'playwright'

const origin = new URL(process.argv[2]).origin
const password = process.env.WEFT_PASSWORD
assert.ok(password, 'set a disposable WEFT_PASSWORD')

const browser = await chromium.launch({
    channel: process.env.WEFT_E2E_FULL_CHROMIUM === '1' ? 'chromium' : undefined,
})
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

    let page = await context.newPage()
    const health = await page.request.get(origin + '/api/health')
    assert.equal(health.status(), 200)
    assert.equal((await health.json()).authMode, 'password')
    assert.equal((await page.request.get(origin + '/api/documents')).status(), 401)

    for (let attempt = 0; ; attempt++) {
        try {
            const login = await page.goto(origin + '/login')
            assert.equal(login?.status(), 200, 'Self-host login page')
            assert.match(login.headers()['content-type'] ?? '', /^text\/html\b/)
            await page.getByTestId('selfhost-password').fill(password)
            break
        } catch (error) {
            if (error.code === 'ERR_ASSERTION') throw error
            const failed = (await page.requests()).filter(r => r.failure() || !r.existingResponse()?.ok())
            const errors = await page.pageErrors()
            // Chromium can drop the first imports when Docker adds a network interface.
            const interrupted = failed.length && failed.every(r =>
                ['document', 'script'].includes(r.resourceType()) && new URL(r.url()).origin === origin &&
                r.failure()?.errorText === 'net::ERR_NETWORK_CHANGED')
            if (!attempt && interrupted && errors.every(e =>
                e.message.startsWith('Failed to fetch dynamically imported module: ' + origin + '/_app/'))) {
                await page.close()
                page = await context.newPage()
                continue
            }
            console.error('Login form unavailable at', new URL(page.url()).pathname, 'JS errors', errors.length)
            for (const r of failed) {
                if (!['document', 'script'].includes(r.resourceType())) continue
                console.error(new URL(r.url()).pathname, r.existingResponse()?.status() ?? '-', r.failure()?.errorText ?? '')
            }
            throw error
        }
    }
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
    const session = process.env.WEFT_UPGRADE_CHECKOUT ? (await list.request().allHeaders()).authorization : undefined
    await expect(page.getByRole('heading', { name: 'Set up your tablet to sync' })).toBeVisible()
    const font = await page.request.get(origin + '/fonts/rm/NotoSans-Regular.woff2')
    const predecessorFont = font.status() === 404 && process.env.WEFT_UPGRADE_CHECKOUT
        ? await page.request.get(origin + '/fonts/rm/NotoSans-Regular.ttf')
        : null
    assert.equal((predecessorFont ?? font).status(), 200)
    assert.deepEqual((await (predecessorFont ?? font).body()).subarray(0, 4),
        predecessorFont ? Buffer.from([0, 1, 0, 0]) : Buffer.from('wOF2'))

    // The upgrade smoke opens the predecessor before replacing it.
    await page.getByRole('link', { name: /^(?:Set up your tablet|Setup instructions)/ }).click()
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
    const doc = randomUUID(), sheet = randomUUID()
    const pushed = await page.request.put(origin + '/api/documents', {
        headers,
        data: {
            documents: [
                {
                    id: doc,
                    name,
                    type: 'notebook',
                    parent: '',
                    lastModified: now,
                    pages: [{ id: sheet, template: 'Blank' }],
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
    if (process.env.WEFT_UPGRADE_CHECKOUT) {
        assert.ok(session, 'the logged-in browser must have an authorization header')
        await checkUpgrade({ context, page, session, headers, doc, sheet, name })
    }
    assert.deepEqual([...new Set(blocked)], [], 'self-host browser made an unexpected external request')
    console.log('Self-host smoke passed: local login, font, tablet pairing, notebook editor, and release bytes.')
} finally {
    await browser.close()
}

// Drive the operator's command without restarting the browser or changing
// its origin. Requests with the pre-upgrade device token model a tablet.
async function checkUpgrade({ context, page, session, headers, doc, sheet, name }) {
    const api = `/api/documents/${doc}/pages/${sheet}`
    const asset = api + '/assets/upgrade-fixture.png'
    const photo = await readFile(new URL('../fixtures/test-photo.png', import.meta.url))
    assert.equal((await page.request.put(origin + asset, { headers, data: photo })).status(), 200)

    // This source-file route stores bytes outside SQLite. Use an unlisted
    // synthetic document so the notebook editor never tries to open the PDF.
    const file = `/api/documents/${randomUUID()}/file`
    const source = Buffer.from('self-host upgrade blob fixture')
    assert.equal((await page.request.put(origin + file, {
        headers: { ...headers, 'content-type': 'application/pdf' },
        data: source,
    })).status(), 200)

    const labels = async () => {
        const r = await page.request.get(origin + api + '/overlay', { headers })
        assert.equal(r.status(), 200)
        return (await r.json()).shapes.filter((shape) => shape.kind === 'text')
    }
    assert.deepEqual(await labels(), [])
    const pending = 'Saved across upgrade'
    const shape = page.locator('.tl-shape[data-shape-type="text"]')
    const synced = () => expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30_000 })

    await context.setOffline(true)
    await page.keyboard.press('t')
    const box = await page.locator('.tl-canvas').boundingBox()
    assert.ok(box, 'editor canvas available for the offline edit')
    await page.mouse.click(box.x + box.width / 2 - 50, box.y + 260)
    await page.keyboard.type(pending)
    await page.keyboard.press('Escape')
    await expect(shape).toContainText(pending)
    await expect(page.getByTestId('sync-status')).toHaveText('offline')
    assert.deepEqual(await labels(), [], 'offline edit has not reached the predecessor')

    await new Promise((resolve, reject) => {
        const command = spawn('bash', [
            fileURLToPath(new URL('./selfhost-upgrade.sh', import.meta.url)),
            process.env.WEFT_UPGRADE_TAG,
            process.env.WEFT_UPGRADE_COMMIT,
        ], { cwd: process.env.WEFT_UPGRADE_CHECKOUT, stdio: 'inherit' })
        command.once('error', reject)
        command.once('exit', (code, signal) => {
            if (code === 0) resolve()
            else reject(new Error(`selfhost-upgrade.sh failed: ${signal ?? code}`))
        })
    })

    const listed = await page.request.get(origin + '/api/documents', { headers })
    assert.equal(listed.status(), 200, 'device token survived')
    assert.deepEqual((await listed.json()).documents.map(({ id, name }) => ({ id, name })), [{ id: doc, name }])
    assert.equal((await page.request.get(origin + '/api/documents', {
        headers: { authorization: session },
    })).status(), 200, 'browser session survived')

    for (const [path, expected] of [[asset, photo], [file, source]]) {
        const saved = await page.request.get(origin + path, { headers })
        assert.equal(saved.status(), 200, `stored bytes survived at ${path}`)
        assert.deepEqual(await saved.body(), expected)
    }
    // Still offline at the replacement point; persistence must not be
    // explained by a successful save at the predecessor.
    assert.deepEqual(await labels(), [])
    await context.setOffline(false)
    await synced()
    await expect.poll(async () => (await labels()).length, { timeout: 30_000 }).toBe(1)
    const [saved] = await labels()
    assert.equal(saved.state, 'live')
    assert.ok(JSON.stringify(saved.props).includes(pending))

    await page.reload()
    await synced()
    await expect(shape).toHaveCount(1)
    await expect(shape).toContainText(pending)
    assert.deepEqual((await labels()).map(({ shapeId }) => shapeId), [saved.shapeId])
    console.log('Self-host upgrade smoke passed: identity, assets, offline edit replay, and reload.')
}
