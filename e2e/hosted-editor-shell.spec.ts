import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'

test('Pages-style clean URLs still let the offline worker install', async ({ page, request }) => {
    const shell = '/app/shell/shell.html'
    const cleanShell = '/app/shell/shell'
    const manifest = '/_app/offline-notebook.json'
    const listing = await request.get(manifest)
    expect(listing.ok()).toBe(true)
    const { assets: startup, stableHashes } = await listing.json() as {
        assets: string[]; stableHashes: Record<string, string>
    }
    const rendererWorkers = ['paper-pro', 'ink-band', 'ink-display'].map(name => {
        const path = startup.find(path => path.startsWith('/_app/immutable/workers/' + name + '.worker-') && path.endsWith('.js'))
        expect(path, name + ' should be available offline').toBeTruthy()
        expect(stableHashes[path!]).toMatch(/^[a-f0-9]{64}$/)
        return path!
    })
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
        for (const path of rendererWorkers) expect(requests).toContain(path)
        await page.context().setOffline(true)
        const cached = await page.evaluate(async paths => Promise.all(paths.map(async path => {
            const response = await fetch(path)
            const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer())
            return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
        })), rendererWorkers)
        expect(cached).toEqual(rendererWorkers.map(path => stableHashes[path]))
        const frame = await page.evaluate(path => new Promise<{ id: number; pixels: number[] }>((resolve, reject) => {
            const worker = new Worker(path, { type: 'module' })
            worker.onmessage = ({ data }) => {
                worker.terminate()
                if (data.error) reject(new Error(data.error))
                else resolve({ id: data.id, pixels: Array.from(data.pixels) })
            }
            worker.onerror = event => {
                worker.terminate()
                reject(new Error(event.message || 'The offline ink worker failed to start'))
            }
            worker.postMessage({ id: 1, camera: { x: 0, y: 0, width: 1, height: 1, scale: 1 } })
        }), rendererWorkers[0]!)
        expect(frame).toEqual({ id: 1, pixels: [0, 0, 0, 0] })
        await page.context().setOffline(false)
        expect(await page.evaluate(async (path) => {
            const response = await caches.match(path)
            return response ? { redirected: response.redirected, type: response.headers.get('content-type') } : null
        }, shell)).toEqual({ redirected: false, type: expect.stringContaining('text/html') })
    } finally {
        releaseNode.resolve()
        await page.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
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
    await page.goto(path)
    await expect(page.locator('link[data-weft-editor-preload]').first()).toBeAttached()
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    expect(errors).toEqual([])
})

test('library navigation keeps the workspace light while the notebook opens', async ({ page, baseURL, request }) => {
    // Verify the static shell has a surface and a status before the editor
    // JavaScript runs. The homepage still has its own layout.
    const shell = await request.get('/app/shell/shell.html')
    expect(shell.ok()).toBe(true)
    const html = await shell.text()
    expect(html).toContain('Opening this page')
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
    await page.goto('/library')
    const libraryBackground = await page.locator('.wf-library').evaluate(element => getComputedStyle(element).backgroundColor)
    try {
        await page.locator(`a[href="${path}"]`).click()
        await page.waitForURL(path)
        await started.promise
        await expect(opening).toBeVisible()
        await expect(opening).toHaveCSS('background-color', libraryBackground)
        await expect(opening.getByText('Opening this page', { exact: true })).toBeVisible()
        expect(await opening.evaluate(element => getComputedStyle(element, '::before').content)).toBe('none')
        await expect(inactive).toHaveCount(1)
        await page.getByRole('link', { name: 'Back to Library', exact: true }).click({ trial: true })
    } finally {
        resume.resolve()
    }

    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect(opening).toHaveCount(0)
    await expect(inactive).toHaveCount(0)
    await expect(page.locator('.tl-canvas')).toBeVisible()
    await expect(page.locator('.tl-background')).toHaveCSS('background-color', libraryBackground)
})
