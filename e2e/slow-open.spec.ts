import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { setTimeout as wait } from 'node:timers/promises'
import { expect, type Page, type Request } from '@playwright/test'
import { button, canvas, createItem, createLibrary, expectPagePhoto, login, openNotebook, test, unlock } from './notebook'
import { commit, directoryId, notebookAppend } from './v3'

test.use({ trace: 'off', video: 'off', screenshot: 'off' })

async function nativePage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const download = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFile(await (await download).path())
}

// A card can start the same signed /read before a human clicks. Keep
// cover discovery pending until the open owns the transfer. A separate
// case below deliberately clicks during a real cover download.
async function coldOpen(page: Page, code: string, name: string) {
    const sizes = '**/api/encrypted/v3/*/sizes'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route(sizes, async route => { await gate; await route.continue() })
    try {
        await login(page)
        await unlock(page, code)
        await button(page, name).click()
    } finally {
        release()
        await page.unroute(sizes)
    }
}

test('a cold browser opens a single encrypted save that takes over 20 seconds to download',
    async ({ browser, browserName, baseURL }) => {
        test.skip(browserName !== 'chromium', 'Chromium supports clipboard read/write grants in Playwright')
        test.setTimeout(90_000)
        const options = { baseURL, serviceWorkers: 'block' } as const
        const page = await browser.newPage(options)
        const peer = await browser.newPage(options)
        let link: Awaited<ReturnType<typeof paceSave>> | undefined
        try {
            const code = await createLibrary(page)
            await createItem(page, 'Slow ink')
            await openNotebook(page, 'Slow ink')
            const directory = directoryId(page)
            const path = [process.env.PATH, join(homedir(), '.bun', 'bin')].filter(Boolean).join(delimiter)
            const html = execFileSync('bun', ['--no-env-file', 'apps/web/bench/paste-selection.ts'],
                { encoding: 'utf8', maxBuffer: 2 << 20, env: { ...process.env, PATH: path } })
            await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
            await page.bringToFront()
            await page.evaluate(value => navigator.clipboard.write([new ClipboardItem({
                'text/html': new Blob([value], { type: 'text/html' }),
                'text/plain': new Blob(['Ink'], { type: 'text/plain' }),
            })]), html)
            const surface = (await canvas(page).boundingBox())!
            await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2)
            const saved = page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
            const uploads: Request[] = []
            page.on('request', request => { if (request.method() === 'PUT') uploads.push(request) })
            await page.keyboard.press('ControlOrMeta+v')
            const read = (await saved).url().replace(/append$/, 'read')
            const objects = uploads.filter(r => r.url().startsWith(new URL('objects/', read).href))
            expect(objects.length).toBeLessThanOrEqual(1)
            const drawing = objects[0]
            await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
            const original = await nativePage(page)

            await peer.bringToFront()
            // The original writer sent the drawing inline. A compact save
            // references a sealed object instead. Pace the actual payload.
            const reads: Request[] = []
            peer.on('request', request => {
                if (request.url() === read) reads.push(request)
            })
            const payloadUrl = drawing?.url() ?? read
            const download = peer.waitForRequest(request => request.url() === payloadUrl)
            link = await paceSave(peer, new URL(payloadUrl), false, 'drawing')
            await coldOpen(peer, code, 'Slow ink')
            const error = peer.getByRole('alert')
            await expect(canvas(peer).or(error).first()).toBeVisible({ timeout: 55_000 })
            expect(await error.allTextContents()).toEqual([])
            const ink = peer.locator('.tl-shape[data-shape-type=draw]')
            await expect(ink).toHaveCount(748)
            await expect(peer.locator('.wf-editor-opening').first()).toBeHidden()
            await expect(ink.first()).toBeVisible()
            expect((await nativePage(peer)).equals(original)).toBe(true)
            expect(reads.length).toBe(1)
            expect(link.saves).toHaveLength(1)
            const payload = link.saves[0]!
            expect(payload.state).toBe('finished')
            if (drawing) expect(payload.bytes).toBe(drawing.postDataBuffer()!.length)
            expect(payload.chunks.at(-1)!).toBeGreaterThan(20_000)
            const { responseStart, responseEnd } = (await download).timing()
            expect(responseStart).toBeGreaterThanOrEqual(0)
            expect(responseEnd - responseStart).toBeGreaterThan(20_000)
        } finally {
            await Promise.all([page.close(), peer.close()])
            link?.close()
        }
    })

// Playwright's route.fulfill buffers the entire body. Forward the actual
// signed relay response over HTTP so fetch observes each arrival separately.
const chunk = 8 << 10
async function paceSave(page: Page, url: URL, stall: boolean, kind: 'save' | 'drawing' = 'save') {
    const saves: { inline: boolean; bytes: number; chunks: number[]; state: string }[] = []
    const server = createServer((incoming, outgoing) => {
        const stop = new AbortController()
        const upstream = request(url, { method: incoming.method, headers: { ...incoming.headers, host: url.host } }, response => {
            outgoing.writeHead(response.statusCode!, response.headers)
            const forward = async () => {
                const raw = await buffer(response)
                if (response.statusCode !== 200 || raw.length <= chunk) return outgoing.end(raw)
                const inline = kind === 'save' && !!JSON.parse(raw.toString()).page?.saves?.length
                const save = { inline, bytes: raw.length, chunks: [] as number[], state: 'sending' }
                saves.push(save)
                const start = performance.now()
                outgoing.once('close', () => { if (!outgoing.writableEnded) save.state = 'aborted' })
                const stride = kind === 'drawing' ? Math.ceil(raw.length / 4) : chunk
                for (let offset = 0; offset < raw.length; offset += stride) {
                    if (offset) await wait(kind === 'drawing' ? 8_000 : 12_000, undefined, { signal: stop.signal })
                    outgoing.write(raw.subarray(offset, offset + stride))
                    save.chunks.push(performance.now() - start)
                    if (stall) return
                }
                save.state = 'finished'
                outgoing.end()
            }
            void forward().catch(() => outgoing.destroy())
        })
        upstream.on('error', () => outgoing.destroy())
        outgoing.once('close', () => { stop.abort(); upstream.destroy() })
        incoming.pipe(upstream)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing private test port')
    const destination = new URL(url)
    destination.port = String(address.port)
    await page.route(url.href, route => route.continue({ url: destination.href }))
    return { saves, close() { server.close(); server.closeAllConnections() } }
}

async function visiblePhoto(page: Page) {
    const image = await expectPagePhoto(page, 72, 72)
    return image.evaluate((img: HTMLImageElement) => {
        const paper = document.createElement('canvas')
        paper.width = paper.height = 72
        paper.getContext('2d')!.drawImage(img, 0, 0)
        return paper.toDataURL()
    })
}

for (const scenario of ['cold read', 'warm inline inventory', 'stalled read', 'cancelled read', 'cover in flight'])
    test('a signed save delivered in 8 KiB chunks every 12 seconds — ' + scenario, async ({ page, browser, baseURL }) => {
        test.setTimeout(75_000)
        const warm = scenario === 'warm inline inventory', cancel = scenario === 'cancelled read'
        const cover = scenario === 'cover in flight'
        const stall = cancel || cover || scenario === 'stalled read'
        const code = await createLibrary(page)
        const creating = page.waitForRequest(commit)
        await createItem(page, 'Motion')
        const items = (await creating).postDataJSON().items as { tag: string | null; stream: string }[]
        const id = items.find(item => item.tag === null)!.stream
        await openNotebook(page, 'Motion')
        const directory = directoryId(page)
        const peer = await browser.newPage({ serviceWorkers: 'block' })
        const read = new URL('/api/encrypted/v3/' + id + '/read', baseURL)
        const endpoint = warm ? new URL('inventory', read) : read
        const synced = (tab: Page) => tab.getByText('Synced with Weft.', { exact: true })
        try {
            if (warm) {
                await login(peer)
                await unlock(peer, code)
                await openNotebook(peer, 'Motion')
                await expect(synced(peer)).toBeVisible()
            }
            const link = await paceSave(peer, endpoint, stall)
            let reads = 0
            peer.on('request', req => { if (req.url() === read.href) reads++ })
            try {
                // An actual pasted PNG small enough for inline inventory,
                // large enough for three full chunks and a final tail.
                await page.bringToFront()
                await canvas(page).click()
                const sent = page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
                await page.evaluate(async () => {
                    const paper = document.createElement('canvas')
                    paper.width = paper.height = 72
                    const ctx = paper.getContext('2d')!
                    const image = ctx.createImageData(72, 72)
                    crypto.getRandomValues(image.data)
                    ctx.putImageData(image, 0, 0)
                    const png = await new Promise<Blob>(resolve => paper.toBlob(blob => resolve(blob!)))
                    const data = new DataTransfer()
                    data.items.add(new File([png], 'photo.png', { type: 'image/png' }))
                    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
                })
                await sent
                const original = await visiblePhoto(page)
                await peer.bringToFront()
                if (cover) {
                    await login(peer)
                    await unlock(peer, code)
                } else if (!warm) await coldOpen(peer, code, 'Motion')
                await expect.poll(() => link.saves.length).toBe(1)
                const save = link.saves[0]!
                expect(save.inline).toBe(warm)
                expect(save.bytes).toBeGreaterThan(3 * chunk)
                expect(save.bytes).toBeLessThan(4 * chunk)
                await expect(peer.locator('.tl-shape[data-shape-type=image]')).toHaveCount(0)
                if (cover) {
                    await expect.poll(() => save.chunks.length).toBe(1)
                    expect(save.state).toBe('sending')
                    await peer.unroute(endpoint.href)
                    await button(peer, 'Motion').click()
                    await expect.poll(() => save.state).toBe('aborted')
                    expect(save.chunks).toHaveLength(1)
                } else if (stall) {
                    if (cancel) {
                        await button(peer, 'Cancel').click()
                        await expect(button(peer, 'Retry opening')).toHaveCount(0)
                    } else await expect(peer.getByRole('alert')).toContainText('took too long', { timeout: 25_000 })
                    await expect.poll(() => save.state).toBe('aborted')
                    expect(save.chunks).toHaveLength(1)
                    await expect(canvas(peer)).toHaveCount(0)
                    await peer.unroute(endpoint.href)
                    await button(peer, cancel ? 'Motion' : 'Retry opening').click()
                } else {
                    await expect.poll(() => save.state, { timeout: 45_000 }).not.toBe('sending')
                    expect(save.state).toBe('finished')
                    expect(save.chunks).toHaveLength(4)
                    expect(save.chunks[3]).toBeGreaterThan(35_500)
                }
                expect((await visiblePhoto(peer)) === original).toBe(true)
                await expect(synced(peer)).toBeVisible()
                if (cover) expect(reads).toBe(2)
                if (!stall) {
                    expect(link.saves).toHaveLength(1)
                    expect(reads).toBe(warm ? 0 : 1)
                }
            } finally { link.close() }
        } finally { await peer.close() }
    })
