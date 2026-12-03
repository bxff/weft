import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'

test('Pages-style clean URLs still let the offline worker install', async ({ page, request }) => {
    const shell = '/app/shell/shell.html'
    const cleanShell = '/app/shell/shell'
    const manifest = '/_app/offline-notebook.json'
    const listing = await request.get(manifest)
    expect(listing.ok()).toBe(true)
    const { assets: startup } = await listing.json() as { assets: string[] }
    const notebookNode = startup.find(path => path.startsWith('/_app/immutable/nodes/') && !path.includes('/nodes/0.'))!
    expect(notebookNode).toBeTruthy()
    const paths = ['/service-worker.js', '/_app/env.js', shell, manifest, ...startup]
    const assets = new Map(await Promise.all(paths.map(async (path) => {
        const response = await request.get(path)
        expect(response.ok()).toBe(true)
        return [path, { body: await response.body(), type: response.headers()['content-type']! }] as const
    })))
    const requests: string[] = []
    const nodeRequested = Promise.withResolvers<void>()
    const releaseNode = Promise.withResolvers<void>()
    const server = createServer(async (req, res) => {
        const path = req.url ?? ''
        requests.push(path)
        if (path === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Weft</title>')
        } else if (path === shell) {
            res.writeHead(308, { Location: cleanShell }).end()
        } else {
            if (path === notebookNode) {
                nodeRequested.resolve()
                await releaseNode.promise
            }
            const asset = assets.get(path === cleanShell ? shell : path)
            if (asset) res.writeHead(200, { 'Content-Type': asset.type }).end(asset.body)
            else res.writeHead(404).end()
        }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
        await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
        await page.evaluate(async () => { await navigator.serviceWorker.register('/service-worker.js') })
        await nodeRequested.promise
        expect(await page.evaluate(async (path) => ({
            controlled: Boolean(navigator.serviceWorker.controller),
            shell: Boolean(await caches.match(path)),
        }), shell)).toEqual({ controlled: false, shell: false })
        releaseNode.resolve()
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, { timeout: 5_000 })
        expect(requests).toContain(shell)
        expect(requests).toContain(cleanShell)
        expect(requests).toContain(manifest)
        expect(await page.evaluate(async (path) => {
            const response = await caches.match(path)
            return response ? { redirected: response.redirected, type: response.headers.get('content-type') } : null
        }, shell)).toEqual({ redirected: false, type: expect.stringContaining('text/html') })
    } finally {
        releaseNode.resolve()
        await page.close()
        await new Promise<void>((resolve) => {
            server.close(() => resolve())
            server.closeAllConnections()
        })
    }
})

test('opening a notebook through the static SPA fallback does not throw', async ({ page, baseURL, request }) => {
    await page.addInitScript((origin) => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-dev-user', 'e2e')
        localStorage.setItem('weft-clerk-pk', '')
    }, baseURL!)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const path = '/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
    const fallback = await request.get('/')
    expect(fallback.ok()).toBe(true)
    // Cloudflare serves index.html for a direct notebook URL, unlike the relay.
    await page.route(new URL(path, baseURL).href, (route) => route.fulfill({ response: fallback }))
    await page.goto('/')
    expect(await page.locator('link[data-weft-editor-preload]').count()).toBe(0)
    const resume = Promise.withResolvers<void>()
    await page.route('**/_app/immutable/entry/start.*.js', async route => {
        await resume.promise
        await route.continue()
    })
    try {
        await page.goto(path, { waitUntil: 'commit' })
        await expect(page.locator('link[data-weft-editor-preload]').first()).toBeAttached()
        await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(239, 237, 232)')
    } finally {
        resume.resolve()
    }
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect(page.locator('html')).not.toHaveAttribute('data-weft-notebook-first-paint')
    expect(errors).toEqual([])
})

test('library navigation keeps the paper desk visible while the notebook opens', async ({ page, baseURL, request }) => {
    // Verify the static shell has a surface and a status before the editor
    // JavaScript runs. The homepage still has its own layout.
    const shell = await request.get('/app/shell/shell.html')
    expect(shell.ok()).toBe(true)
    const html = await shell.text()
    expect(html).toContain('Opening this page')
    expect(html).toContain('<html data-weft-notebook-first-paint')
    expect(html).toContain('<link data-weft-editor-preload rel="modulepreload"')

    await page.addInitScript((origin) => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-dev-user', 'e2e')
        localStorage.setItem('weft-clerk-pk', '')
    }, baseURL!)

    const doc = '22222222-2222-4222-a222-222222222222'
    const notebookPage = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
    const path = `/app/${doc}/${notebookPage}`
    const endpoint = `/api/documents/${doc}/pages/${notebookPage}`
    await page.setViewportSize({ width: 1440, height: 844 })
    // A 3:4 preview of the centered page, already decoded in the library.
    await page.route(url => url.pathname === endpoint + '/thumbnail', route => route.fulfill({
        contentType: 'image/png',
        headers: { etag: '"cover"' },
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAB4AAAAoCAAAAADMeBXOAAAAjklEQVR4nO2S0Q6EIAwEmcb//+W9nAK2FUzQV/eFxKHtdhGVO1l5g7fj4Eq0f6+z29mEQnPFerRmTb6cNuqsdpxuxDXvnNOmn105bolgbefoaagi5WPxtlJ6FjEpPUs0pWsL1vgPFhNcbYkh7qbFALuVxAWHhcWac2JaIuD8J5bB4940n8hm4NCHh3oXyw/6qidNxtPQsgAAAABJRU5ErkJggg==', 'base64'),
    }))
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    await page.route((url) => [`${endpoint}/ops`, `${endpoint}/snapshot`, `${endpoint}/rm`].includes(url.pathname), async (route) => {
        if (route.request().method() === 'GET') {
            started.resolve()
            await resume.promise
        }
        await route.continue()
    })

    const opening = page.getByRole('status').filter({ hasText: 'Opening this page' })
    const inactive = page.locator('[inert]').filter({ has: page.locator('.tl-canvas') })
    let coverWidth = 0
    let coverTop = 0
    try {
        await page.goto('/library')
        const link = page.locator(`a[href="${path}"]`)
        const cover = link.locator('img')
        await expect(cover).toBeVisible()
        const url = await cover.getAttribute('src')
        expect(url).toMatch(/^blob:/)
        await link.click()
        await page.waitForURL(path)
        await started.promise
        await expect(opening).toBeVisible()
        await expect(opening).toHaveCSS('background-color', 'rgb(239, 237, 232)')
        await expect(opening.getByText('Opening this page', { exact: true })).toBeVisible()
        await expect.poll(() => opening.evaluate(element => getComputedStyle(element, '::before').backgroundImage)).toContain(url!)
        coverWidth = await opening.evaluate(element => parseFloat(getComputedStyle(element, '::before').width))
        coverTop = await opening.evaluate(element => parseFloat(getComputedStyle(element).paddingTop))
        await expect(inactive).toHaveCount(1)
        await page.getByRole('link', { name: 'Back to Library', exact: true }).click({ trial: true })
    } finally {
        resume.resolve()
    }

    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect(opening).toHaveCount(0)
    await expect(inactive).toHaveCount(0)
    const paper = page.getByTestId('editor-page-border')
    await expect(paper).toBeVisible()
    await expect.poll(async () => Math.abs((await paper.boundingBox())!.width - coverWidth)).toBeLessThan(2)
    expect(Math.abs((await paper.boundingBox())!.y - coverTop)).toBeLessThan(2)
})
