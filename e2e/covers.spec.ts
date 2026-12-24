import { writeFile } from 'node:fs/promises'
import { expect, type Locator } from '@playwright/test'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { tabletFixture } from './v3'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { colorPagesPdf, onePagePdf } from './pdf-fixture'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

async function pixels(image: Locator) {
    return image.evaluate(node => {
        const img = node as HTMLImageElement
        if (!img.naturalWidth || img.hidden) return
        const canvas = document.createElement('canvas')
        const w = canvas.width = img.naturalWidth, h = canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const data = ctx.getImageData(0, 0, w, h).data
        let marks = 0, red = 0, green = 0, blue = 0
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!
            if (Math.min(r, g, b) < 235) marks++
            if (r > g + 20 && r > b + 20) red++
            if (g > r + 20 && g > b + 20) green++
            if (b > r + 20 && b > g + 20) blue++
        }
        return { w, h, marks, red, green, blue }
    })
}

test('draw nearby typed pages once, warm cached cards on reload, revoke previews on sign-out', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const scopes = (await tablet('covers')).split('\n')
    const journals: string[] = []
    let uploads = 0
    page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path.endsWith('/cover')) uploads++
        if (scopes.some(scope => path.includes('/' + scope + '/'))) journals.push(path)
    })
    await page.setViewportSize({ width: 360, height: 520 })
    await page.addInitScript(() => {
        window.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style')
            style.textContent = '@media (max-width: 360px) { .wf-library-grid { grid-template-columns: 1fr; row-gap: 500px } }'
            document.head.append(style)
        })
    })
    await page.goto('/library')
    const images = page.locator('.wf-library-cover img')
    await expect(images).toHaveCount(4)
    await expect.poll(async () => (await pixels(images.first()))?.marks ?? 0).toBeGreaterThan(20)
    expect((await images.last().locator('..').boundingBox())!.y).toBeGreaterThan(1600)
    expect(await images.last().getAttribute('src')).toBeNull()
    expect(scopes.filter(scope => journals.some(path => path.includes('/' + scope + '/'))).length).toBeLessThan(4)
    const first = await images.first().getAttribute('src')
    for (const image of await images.all()) {
        await image.locator('..').scrollIntoViewIfNeeded()
        await expect.poll(async () => (await pixels(image))?.marks ?? 0).toBeGreaterThan(20)
    }
    expect(journals.some(path => path.endsWith('/read'))).toBe(true)
    expect(await images.first().getAttribute('src')).toBe(first)
    const reads = journals.length
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(images.first()).toBeInViewport()
    expect(await images.first().getAttribute('src')).toBe(first)
    expect(journals).toHaveLength(reads)
    await page.getByRole('link', { name: 'Settings' }).click()
    await expect(images).toHaveCount(0)
    expect(await page.evaluate(url => fetch(url).then(() => true, () => false), first!)).toBe(false)

    let release!: () => void, waiting = false
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/encrypted/v3/changes', async route => {
        waiting = true
        await gate
        await route.continue().catch(() => {})
    })
    journals.length = 0
    try {
        await page.goto('/library')
        await expect.poll(() => waiting).toBe(true)
        await expect.poll(() => images.evaluateAll(nodes => nodes.filter(n => (n as HTMLImageElement).naturalWidth === 288).length)).toBe(4)
        expect(journals).toEqual([])
        const cached = await images.first().getAttribute('src')
        await button(page, 'Sign out').click()
        await expect(page.getByTestId('selfhost-password')).toBeVisible()
        expect(await page.evaluate(url => fetch(url).then(() => true, () => false), cached!)).toBe(false)
        expect(uploads).toBe(0)
    } finally { release() }
})

test('a replaced PDF re-renders without a directory edit and a blank replacement clears the old image', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await page.getByLabel('Import files').setInputFiles({
        name: 'Color.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0']),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    const wake = () => page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    // A second refresh can cancel a PDF while its worker is starting.
    // A pending worker must not hold the cover queue after cancellation.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let starts = 0
    await page.route('**/pdf.worker*.mjs', async route => {
        if (++starts === 1) await held
        await route.continue().catch(() => {})
    })
    try {
        await tablet('replace-paper')
        await wake()
        await expect.poll(() => starts).toBeGreaterThan(0)
        await wake()
        await expect.poll(() => starts).toBeGreaterThan(1)
    } finally { release() }
    await expect.poll(async () => (await pixels(image))?.green ?? 0, { timeout: 15_000 }).toBeGreaterThan(20_000)
    expect((await pixels(image))?.red).toBe(0)
    await tablet('blank-paper')
    await wake()
    await expect(image).not.toHaveAttribute('src', /.+/, { timeout: 15_000 })
    await expect(image).toBeHidden()
    await page.reload()
    await expect(button(page, 'Color')).toBeVisible()
    await expect(image).toBeHidden()
})

test('local tldraw projections, native layer visibility and embedded photos appear on covers', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await tablet('photo')
    await page.goto('/library')
    const image = (name: string) => button(page, name).locator('img')
    await expect.poll(async () => (await pixels(image('Photo')))?.marks ?? 0).toBeGreaterThan(500)
    await createItem(page, 'Diagram')
    await openNotebook(page, 'Diagram')
    await addText(page, 'A real tldraw label')
    await button(page, 'Close').click()
    await expect.poll(async () => (await pixels(image('Diagram')))?.marks ?? 0).toBeGreaterThan(20)

    const authorUuid = crypto.randomUUID(), doc = RmDocument.empty(authorUuid)
    doc.createLayer('Hidden', { authorUuid })
    for (const [i, layer] of doc.layers().entries()) {
        doc.appendLine({
            kind: 'line', color: i ? PenColor.RED : PenColor.BLUE, tool: Pen.FINELINER_2, thicknessScale: 1,
            startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
            points: [0, 300, 600].map(dx => ({ x: 300 + dx, y: 360 + i * 300, speed: 1, direction: 2, width: 48, pressure: 128 })),
        }, { authorUuid, parentId: layer.nodeId })
        if (i) doc.setLayerVisible(layer.nodeId, false, { authorUuid })
    }
    await page.getByLabel('Import files').setInputFiles({
        name: 'Layers.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await expect.poll(async () => (await pixels(image('Layers')))?.blue ?? 0).toBeGreaterThan(50)
    expect((await pixels(image('Layers')))?.red).toBe(0)
})

test('large PDFs draw from a local import or normal open, never from a background file download', async ({ page, browser, baseURL }, info) => {
    test.setTimeout(180_000)
    const code = await createLibrary(page)
    const file = info.outputPath('Large.pdf')
    await writeFile(file, onePagePdf(120, 120, 0, 9 << 20))
    await page.getByLabel('Import files').setInputFiles(file)
    const selector = '.wf-library-cover img'
    await expect.poll(async () => (await pixels(page.locator(selector)))?.red ?? 0, { timeout: 90_000 }).toBeGreaterThan(20_000)

    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        const downloads: string[] = []
        const fallback = cold.waitForResponse(response => response.url().endsWith('/cover'))
        cold.on('request', request => {
            const path = new URL(request.url()).pathname
            if (path.includes('/objects/')) downloads.push(path)
        })
        await login(cold)
        await unlock(cold, code)
        await expect(button(cold, 'Large')).toBeVisible()
        const response = await fallback
        expect(response.status()).toBe(404)
        await expect(cold.locator(selector)).toBeHidden()
        expect(downloads).toEqual([])
        // The PDF worker should start while encrypted data is still in flight.
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        let workers = 0, closed = 0
        cold.on('worker', worker => {
            if (!worker.url().includes('pdf.worker')) return
            workers++
            worker.on('close', () => { closed++ })
        })
        await cold.route('**/objects/**', async route => {
            await held
            await route.continue().catch(() => {})
        })
        try {
            await button(cold, 'Large').click()
            await expect.poll(() => downloads.length).toBeGreaterThan(0)
            await expect.poll(() => workers).toBe(1)
            await expect(canvas(cold)).toBeHidden()
            await button(cold, 'Cancel').click()
            await expect.poll(() => closed).toBe(1)
        } finally { release() }
        downloads.length = 0
        // While the PDF worker loads, the downloaded document can become
        // available to the cover queue. It must not start a second render.
        let scripts = 0
        await cold.route('**/pdf.worker*.mjs', async route => {
            scripts++
            await new Promise(resolve => setTimeout(resolve, 1_000))
            await route.continue().catch(() => {})
        })
        await button(cold, 'Large').click()
        await expect(canvas(cold)).toBeVisible({ timeout: 25_000 })
        expect(workers).toBe(2)
        expect(scripts).toBe(1)
        await cold.unroute('**/pdf.worker*.mjs')
        expect(new Set(downloads).size).toBe(downloads.length)
        await expect(cold.locator('.wf-editor-opening').first()).toBeHidden({ timeout: 25_000 })
        await button(cold, 'Close').click()
        await expect.poll(() => closed).toBeGreaterThanOrEqual(2)
        await expect.poll(async () => (await pixels(cold.locator(selector)))?.red ?? 0, { timeout: 60_000 }).toBeGreaterThan(20_000)
        expect(downloads.length).toBeGreaterThan(0)
        // Simulate the browser's confirmed-file prune in this disposable
        // profile. It removes bodies and objects, retaining the epoch.
        const scope = new URL(response.url()).pathname.split('/').at(-2)!
        await cold.goto('/settings')
        const removed = await cold.evaluate(async stream => {
            const name = (await indexedDB.databases()).find(d => d.name?.startsWith('weft-encrypted/'))?.name
            if (!name || !/^[a-f0-9]{32}$/.test(stream)) throw Error('Missing fixture journal')
            return new Promise<number>((resolve, reject) => {
                const open = indexedDB.open(name)
                open.onerror = () => reject(open.error)
                open.onsuccess = () => {
                    const db = open.result, tx = db.transaction('pages', 'readwrite')
                    const pages = tx.objectStore('pages')
                    const keys = pages.getAllKeys()
                    let count = 0
                    keys.onsuccess = () => {
                        for (const key of keys.result) {
                            if (!['save', 'object'].some(type => String(key).startsWith('v3/' + stream + '/' + type + '/'))) continue
                            pages.delete(key)
                            count++
                        }
                    }
                    tx.oncomplete = () => resolve(count)
                    tx.onabort = () => reject(tx.error)
                    db.close()
                }
            })
        }, scope)
        expect(removed).toBeGreaterThan(1)
        downloads.length = 0
        await cold.goto('/library')
        await expect.poll(async () => (await pixels(cold.locator(selector)))?.red ?? 0).toBeGreaterThan(20_000)
        expect(downloads).toEqual([])
    } finally { await cold.close() }
})

test('a slow local cover lets other tabs evict the book while an editor protects it', async ({ page }) => {
    await createLibrary(page)
    const readers = () => page.evaluate(async () => (await navigator.locks.query()).held!
        .filter(lock => lock.mode === 'shared' && lock.name?.includes('/api/encrypted/')).length)
    const directory = await readers()
    await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toBlob
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
            if (this.width !== 288 || this.height !== 384) return encode.call(this, callback, ...args)
            HTMLCanvasElement.prototype.toBlob = encode
            document.body.dataset.encoding = 'cover'
            window.addEventListener('finish-cover', () => encode.call(this, callback, ...args), { once: true })
        }
    })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Slow.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0']),
    })
    await expect(page.locator('body')).toHaveAttribute('data-encoding', 'cover')
    try { expect(await readers()).toBe(directory) }
    finally { await page.evaluate(() => window.dispatchEvent(new Event('finish-cover'))) }
    await expect(page.locator('.wf-library-cover img')).toBeVisible()
    await openNotebook(page, 'Slow')
    await expect(page.getByTestId('pdf-underlay')).toBeVisible()
    expect(await readers()).toBe(directory + 1)
})

test('cancelling a PDF while its worker starts releases it without transferring the file', async ({ page }) => {
    await createLibrary(page)
    const buffer = onePagePdf(120, 120, 0, 128 << 10)
    await page.getByLabel('Import files').setInputFiles({ name: 'Fixture.pdf', mimeType: 'application/pdf', buffer })
    await expect(page.locator('.wf-library-cover img')).toBeVisible()
    // Count transfers from the next PDF worker. Never record file contents.
    const counts = await page.evaluateHandle(size => {
        const state = { transferred: 0, closed: false }
        const Base = Worker
        window.Worker = class extends Base {
            constructor(url: string | URL, options?: WorkerOptions) {
                super(url, options)
                if (!String(url).includes('pdf.worker')) return
                window.Worker = Base
                this.postMessage = new Proxy(this.postMessage, {
                    apply(send, receiver, args) {
                        if (Array.isArray(args[1]) && args[1].some(v => v instanceof ArrayBuffer && v.byteLength === size))
                            state.transferred++
                        return Reflect.apply(send, receiver, args)
                    },
                })
                this.terminate = () => { state.closed = true; super.terminate() }
            }
        }
        return state
    }, buffer.length)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const request = page.waitForRequest('**/pdf.worker*.mjs')
    await page.route('**/pdf.worker*.mjs', async route => {
        await gate
        await route.continue().catch(() => {})
    }, { times: 1 })
    try {
        await button(page, 'Fixture').click()
        await request
        await expect(canvas(page)).toBeHidden()
        await button(page, 'Cancel').click()
        await expect(button(page, 'Cancel')).toHaveCount(0)
    } finally { release() }
    await expect.poll(() => counts.evaluate(state => state.closed)).toBe(true)
    expect(await counts.evaluate(state => state.transferred)).toBe(0)
    await openNotebook(page, 'Fixture')
    await expect(page.getByTestId('pdf-underlay')).toBeVisible()
})
