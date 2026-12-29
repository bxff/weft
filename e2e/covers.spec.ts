import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { expect, type Locator, type Page, type Route } from '@playwright/test'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { flowSeeds } from '../scripts/flow-seeds'
import { zip } from '../fixtures/archive'
import { tabletFixture } from './v3'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { colorPagesPdf, onePagePdf, pdfObjects } from './pdf-fixture'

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

test('prioritize nearby typed pages, draw distant cards before scrolling, warm encrypted previews on reload', async ({ page, baseURL }) => {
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
    // Idle prefetch can finish between Playwright polls. Hold later batches
    // so the first batch has to paint the nearest card on its own.
    let continuePrefetch!: () => void, firstBatch: string[] | undefined
    const waitingForPaint = new Promise<void>(resolve => { continuePrefetch = resolve })
    await page.route('**/sizes', async route => {
        if (route.request().headers().accept?.includes('covers')) {
            if (firstBatch) await waitingForPaint
            else firstBatch = route.request().postDataJSON()
        }
        await route.continue()
    })
    const images = page.locator('.wf-library-cover img')
    try {
        await page.goto('/library')
        await expect(images).toHaveCount(4)
        await expect.poll(async () => (await pixels(images.first()))?.marks ?? 0).toBeGreaterThan(20)
        expect(firstBatch?.length).toBeLessThan(4)
        expect((await images.last().locator('..').boundingBox())!.y).toBeGreaterThan(1600)
        expect(await images.last().getAttribute('src')).toBeNull()
        expect(scopes.filter(scope => journals.some(path => path.includes('/' + scope + '/'))).length).toBeLessThan(4)
    } finally { continuePrefetch() }
    const first = await images.first().getAttribute('src')
    // No intersection, pointer movement or scroll is needed for a small
    // cold notebook. Check the actual pixels, not just a network request.
    await expect.poll(async () => (await pixels(images.last()))?.marks ?? 0, { timeout: 12_000 }).toBeGreaterThan(20)
    expect(await page.evaluate(() => scrollY)).toBe(0)
    const distant = await images.last().getAttribute('src')
    const beforeScroll = journals.filter(path => path.endsWith('/read')).length
    for (const image of await images.all()) {
        await image.locator('..').scrollIntoViewIfNeeded()
        await expect.poll(async () => (await pixels(image))?.marks ?? 0).toBeGreaterThan(20)
    }
    expect(beforeScroll).toBeGreaterThan(0)
    expect(journals.filter(path => path.endsWith('/read'))).toHaveLength(beforeScroll)
    expect(await images.last().getAttribute('src')).toBe(distant)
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

test('scrolling defers distant lookups and dragging cancels an active lookup', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await tablet('covers')
    await page.setViewportSize({ width: 360, height: 520 })
    await page.addInitScript(() => {
        const fetch = window.fetch
        const network = Object.assign(new EventTarget(), { saveData: false, effectiveType: '4g' })
        Object.defineProperty(navigator, 'connection', { value: network, configurable: true })
        window.addEventListener('change-data-plan', () => {
            network.saveData = !network.saveData
            network.dispatchEvent(new Event('change'))
        })
        window.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style')
            style.textContent = '.wf-library-grid {grid-template-columns:1fr!important;row-gap:2500px!important}'
            document.head.append(style)
            const timer = setInterval(() => window.dispatchEvent(new Event('scroll')), 35)
            window.addEventListener('dragend', () => clearInterval(timer), { once: true, capture: true })
        })
        window.fetch = (url, options) => {
            if (!String(url).endsWith('/sizes') || document.body.dataset.resumed) return fetch(url, options)
            const { dataset } = document.body
            dataset.lookups = String(Number(dataset.lookups || 0) + JSON.parse(String(options?.body)).length)
            return new Promise((_, reject) => {
                options?.signal?.addEventListener('abort', () => {
                    dataset.cancelled = 'yes'
                    reject(options.signal?.reason)
                }, { once: true })
            })
        }
    })
    await page.goto('/library')
    const body = page.locator('body')
    await expect(body).toHaveAttribute('data-lookups', '1')
    // Keep scrolling past the idle threshold. Only one card is nearby.
    await page.waitForTimeout(700)
    await expect(body).toHaveAttribute('data-lookups', '1')
    const card = page.locator('.wf-library-card-link').first()
    const transfer = await page.evaluateHandle(() => new DataTransfer())
    await card.dispatchEvent('dragstart', { dataTransfer: transfer })
    await expect(body).toHaveAttribute('data-cancelled', 'yes')
    const changePlan = () => page.evaluate(() => window.dispatchEvent(new Event('change-data-plan')))
    await changePlan()
    await body.evaluate(node => { node.dataset.resumed = 'yes' })
    await card.dispatchEvent('dragend', { dataTransfer: transfer })
    await transfer.dispose()
    const images = page.locator('.wf-library-cover img')
    await expect(images.first()).toHaveAttribute('src', /^blob:/)
    await page.waitForTimeout(700)
    await expect(images.nth(1)).not.toHaveAttribute('src', /^blob:/)
    await changePlan()
    await expect(images.last()).toHaveAttribute('src', /^blob:/, { timeout: 12_000 })
})

test('a blocked encoder releases the PDF slot on wake and small source pages keep their fine detail', async ({ page }) => {
    await createLibrary(page)
    await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toBlob
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
            if (this.width === 384 && this.height === 512 && !document.body.dataset.held) {
                document.body.dataset.held = 'yes'
                return
            }
            return encode.call(this, callback, ...args)
        }
    })
    const paint = '0 0 0 rg ' + Array.from({ length: 125 }, (_, i) => (i * 0.8).toFixed(1) + ' 0 0.4 100 re f').join('\n')
    const buffer = pdfObjects([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>',
        `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`,
    ])
    await page.getByLabel('Import files').setInputFiles({ name: 'Lines.pdf', mimeType: 'application/pdf', buffer })
    await expect(page.locator('body')).toHaveAttribute('data-held', 'yes')
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    const image = page.locator('.wf-library-cover img')
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(384)
    const edges = await image.evaluate((node: HTMLImageElement) => {
        const canvas = document.createElement('canvas')
        canvas.width = 384
        canvas.height = 512
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(node, 0, 0)
        const line = ctx.getImageData(0, 100, 384, 1).data.filter((_, i) => i % 4 === 0)
        return line.filter((v, i) => i > 0 && (v > 127) !== (line[i - 1]! > 127)).length
    })
    // A 200px source bitmap only preserves ~149 of 249 transitions.
    expect(edges).toBeGreaterThan(235)
})

test('the tablet’s second sheet can show PDF page three or an inserted note', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await page.getByLabel('Import files').setInputFiles({
        name: 'Redirect.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0', '0 1 0', '0 0 1']),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    await tablet('redirect-cover')
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await expect.poll(async () => (await pixels(image))?.blue ?? 0, { timeout: 12_000 }).toBeGreaterThan(20_000)
    expect(await pixels(image)).toMatchObject({ red: 0, green: 0 })
    await tablet('note-cover')
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await expect(image).not.toHaveAttribute('src', /.+/, { timeout: 12_000 })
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
    expect(await pixels(image)).toMatchObject({ w: 384, h: 512 })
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

test('an unrelated update during PNG encoding cannot replace a local PDF preview with an empty fallback', async ({ page }, info) => {
    await page.addInitScript(() => {
        const Channel = window.BroadcastChannel
        let cards: BroadcastChannel | undefined
        window.BroadcastChannel = class extends Channel {
            constructor(name: string) {
                super(name)
                if (name.startsWith('weft-cards/')) cards = this
            }
        }
        const encode = HTMLCanvasElement.prototype.toBlob
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
            if (!cards || this.width !== 384 || this.height !== 512 || document.body.dataset.hint)
                return encode.call(this, callback, ...args)
            const other = new Channel(cards.name)
            const resume = (event: MessageEvent) => {
                if (event.data !== 'size') return
                cards?.removeEventListener('message', resume)
                document.body.dataset.hint = 'received'
                requestAnimationFrame(() => encode.call(this, callback, ...args))
            }
            cards.addEventListener('message', resume)
            other.postMessage('size')
            other.close()
        }
    })
    await createLibrary(page)
    const file = info.outputPath('Keep.pdf')
    await writeFile(file, onePagePdf(306, 396, 0, 9 << 20))
    const fallbacks: string[] = []
    page.on('request', request => {
        if (request.url().endsWith('/cover')) fallbacks.push(request.url())
    })
    await page.getByLabel('Import files').setInputFiles(file)
    await expect(page.locator('body')).toHaveAttribute('data-hint', 'received', { timeout: 30_000 })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    expect(fallbacks).toEqual([])
})

// A pre-publication relay returns the normal inventory array and stores no browser previews.
const oldChanges = (page: Page) => page.route('**/api/encrypted/v3/changes', route =>
    route.continue({ headers: { ...route.request().headers(), accept: 'application/json' } }))

test('a warm offscreen book offers its cover on reconnect and counts interrupted sends', async ({ page, context }, info) => {
    await createLibrary(page)
    await oldChanges(page)
    const file = info.outputPath('Distant.pdf')
    await writeFile(file, onePagePdf(306, 396, 0, 6 << 20))
    await page.getByLabel('Import files').setInputFiles(file)
    const cover = page.locator('.wf-library-cover img')
    await expect(cover).toBeVisible({ timeout: 60_000 })
    const position = await page.addStyleTag({ content: '.wf-library-cover { transform: translateY(300vh) }' })
    await expect(cover).not.toBeInViewport()
    const wake = () => page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await context.setOffline(true)
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
    await page.unroute('**/api/encrypted/v3/changes')
    const attempts: string[] = []
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    await page.route('**/browser-cover', async route => {
        attempts.push(route.request().url())
        await blocked
        await route.abort().catch(() => {})
    })
    try {
        await context.setOffline(false)
        await wake()
        await expect.poll(() => attempts.length, { timeout: 10_000 }).toBe(1)
        await wake()
        await expect.poll(() => attempts.length).toBe(2)
        await expect(cover).not.toBeInViewport()
        // A new foreground probe on a third wake must respect the two dispatched PUTs.
        await position.evaluate(element => element.remove())
        await expect(cover).toBeInViewport()
        await wake()
        await page.waitForTimeout(1300)
        expect(attempts).toHaveLength(2)
    } finally { release() }
})

test('a second browser discovers a late owner cover without downloading the PDF', async ({ page, browser, baseURL }, info) => {
    const code = await createLibrary(page)
    await oldChanges(page)
    const file = info.outputPath('Paper.pdf')
    await writeFile(file, onePagePdf(306, 396, 0, 9 << 20))
    await page.getByLabel('Import files').setInputFiles(file)
    const selector = '.wf-library-cover img'
    const source = page.locator(selector)
    await expect.poll(async () => (await pixels(source))?.red ?? 0, { timeout: 60_000 }).toBeGreaterThan(20_000)
    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        const paper: string[] = []
        cold.on('worker', worker => { if (worker.url().includes('pdf.worker')) paper.push('worker') })
        cold.on('request', request => {
            const path = new URL(request.url()).pathname
            if (path.includes('/objects/') || path.endsWith('/window') || path.endsWith('/browser-cover')) paper.push(path)
        })
        const missing = cold.waitForResponse(r => r.url().endsWith('/cover'))
        await login(cold)
        await unlock(cold, code)
        const before = await missing
        expect(before.status()).toBe(404)
        await expect(cold.locator(selector)).toBeHidden()
        let attempts = 0
        await page.route('**/browser-cover', route => ++attempts === 1
            ? route.fulfill({ status: 503 }) : route.continue())
        const offered = page.waitForResponse(r => r.url().endsWith('/browser-cover') && r.status() === 204)
        await page.unroute('**/api/encrypted/v3/changes')
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await offered
        expect(attempts).toBe(2)
        const found = cold.waitForResponse(r => r.url() === before.url())
        await cold.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        expect((await found).status()).toBe(200)
        await expect.poll(() => pixels(cold.locator(selector))).toEqual(await pixels(source))
        expect(paper).toEqual([])
    } finally { await cold.close() }
})

// Put the same 22 external photos on two pages. Only the split changes.
async function photoBook(page: Page, first: number, { side = 124, count = 22, cover = 0, leading = 0 } = {}) {
    const doc = crypto.randomUUID()
    const pages = Array.from({ length: leading + 2 }, () => crypto.randomUUID())
    const files: [string, string | Buffer][] = [
        [doc + '.metadata', JSON.stringify({ type: 'DocumentType', visibleName: 'Photos', parent: '', lastOpenedPage: leading + 1 })],
        [doc + '.content', JSON.stringify({ formatVersion: 1, pages, coverPageNumber: cover, fileType: 'notebook' })],
        [doc + '.pagedata', 'Blank\n'.repeat(pages.length)],
    ]
    const photos = await page.evaluate(({ side, count }) => {
        // Seeded noise keeps the PNGs distinct and over the 32 KiB inline threshold.
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = side
        const ctx = canvas.getContext('2d')!, img = ctx.createImageData(side, side)
        let seed = 1
        return Array.from({ length: count }, () => {
            for (let i = 0; i < img.data.length; i++) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
                img.data[i] = i % 4 === 3 ? 255 : seed >>> 24
            }
            ctx.putImageData(img, 0, 0)
            return canvas.toDataURL().split(',')[1]!
        })
    }, { side, count })
    for (const [index, sheet] of pages.entries()) {
        const authorUuid = crypto.randomUUID(), rm = RmDocument.empty(authorUuid)
        const images = index < leading ? [] : index > leading ? photos.slice(first) : photos.slice(0, first)
        for (const [i, png] of images.entries()) {
            const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
            const x = (i % 4 - 2) * 195, y = 190 + Math.floor(i / 4) * 235
            applyOps(rm, { shapes: [] }, [{
                type: 'insert-image', assetUuid, filename,
                vertices: [x, y, 0, 0, x + 165, y, 1, 0, x + 165, y + 165, 1, 1, x, y + 165, 0, 1],
            }], { authorUuid })
            const bytes = Buffer.from(png, 'base64')
            expect(bytes.length).toBeGreaterThan(32 << 10)
            files.push([doc + '/' + sheet + '/' + filename, bytes])
        }
        files.push([doc + '/' + sheet + '.rm', Buffer.from(rm.serialize())])
    }
    return zip(files)
}

for (const first of [1, 21]) {
    test(`a checkpoint with ${first} of 22 photos on its cover only fetches objects that fit`, async ({ page, browser, baseURL }) => {
        const code = await createLibrary(page)
        // Start without an owner-supplied cover. Opening the book publishes a checkpoint.
        await oldChanges(page)
        const checkpoint = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.ok())
        await page.getByLabel('Import files').setInputFiles({
            name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer: await photoBook(page, first),
        })
        const selector = '.wf-library-cover img'
        const source = page.locator(selector)
        await expect.poll(async () => (await pixels(source))?.marks ?? 0).toBeGreaterThan(100)
        const expected = await pixels(source)
        await openNotebook(page, 'Photos')
        await checkpoint
        await button(page, 'Close').click()
        await expect(source).toBeVisible()

        const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
        try {
            let objects = 0, covers = 0
            cold.on('request', r => {
                if (r.url().includes('/objects/')) objects++
                if (r.url().endsWith('/cover')) covers++
            })
            await login(cold)
            await unlock(cold, code)
            const image = cold.locator(selector)
            if (first === 21) {
                // Wait for the encrypted absence to commit before waking both browsers.
                await expect.poll(() => cold.evaluate(async () => {
                    const name = (await indexedDB.databases()).find(d => d.name?.startsWith('weft-encrypted/'))?.name
                    if (!name) return false
                    return new Promise<boolean>((resolve, reject) => {
                        const open = indexedDB.open(name)
                        open.onerror = () => reject(open.error)
                        open.onsuccess = () => {
                            const db = open.result, tx = db.transaction('pages')
                            const found = tx.objectStore('pages').count('covers/')
                            tx.oncomplete = () => resolve(found.result > 0)
                            tx.onabort = () => reject(tx.error)
                            db.close()
                        }
                    })
                })).toBe(true)
                await expect(image).toBeHidden()
                for (let wake = 0; wake < 2; wake++) {
                    const inventory = cold.waitForResponse(r => r.url().endsWith('/changes') &&
                        !!r.request().headers().accept?.includes('covers'))
                    await cold.evaluate(() => window.dispatchEvent(new Event('pageshow')))
                    await inventory
                }
                expect(objects).toBe(1)
                const offered = page.waitForResponse(r => r.url().endsWith('/browser-cover') && r.status() === 204)
                await page.unroute('**/api/encrypted/v3/changes')
                await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
                await offered
                await cold.evaluate(() => window.dispatchEvent(new Event('pageshow')))
            }
            await expect.poll(() => pixels(image)).toEqual(expected)
            expect(covers).toBe(first === 1 ? 0 : 1)
            // One checkpoint object and, only on the cheap page, one image.
            expect(objects).toBeLessThanOrEqual(first === 1 ? 2 : 1)
        } finally { await cold.close() }
    })
}

test('large PDFs draw from a local import or normal open, never from a background file download', async ({ page, browser, baseURL }, info) => {
    test.setTimeout(180_000)
    const code = await createLibrary(page)
    await oldChanges(page)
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
            if (this.width !== 384 || this.height !== 512) return encode.call(this, callback, ...args)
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

test('a sibling drawing on page two leaves the cover in place until page one changes', async ({ page }) => {
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Two.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0', '0 1 0']),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    const peer = await page.context().newPage()
    try {
        await peer.goto('/library')
        await openNotebook(peer, 'Two')
        await button(peer, 'Next page').click()
        await expect(button(peer, 'Page 2')).toBeVisible()
        const url = await image.getAttribute('src')
        let workers = 0
        page.on('worker', worker => { if (worker.url().includes('pdf.worker')) workers++ })
        async function sketch(count: number) {
            // A page turn updates the toolbar before the new canvas is ready.
            await expect(canvas(peer)).toBeVisible()
            await expect(peer.locator('.wf-editor-opening').first()).toBeHidden()
            const box = (await canvas(peer).boundingBox())!
            const x = box.x + box.width / 2, y = box.y + box.height / 2
            await peer.keyboard.press('d')
            for (let i = 0; i < count; ++i) {
                await peer.mouse.move(x - 40, y + i * 14)
                await peer.mouse.down()
                await peer.mouse.move(x + 40, y + i * 14 + 10, { steps: 3 })
                await peer.mouse.up()
            }
            await expect(peer.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(count)
        }
        await sketch(6)
        // Wait for the library's post-save inventory check so the test
        // can't pass just because an edit is still sitting in the outbox.
        await page.waitForResponse(r => r.url().endsWith('/changes') && r.ok())
        expect(await image.getAttribute('src')).toBe(url)
        expect(workers).toBe(0)
        await button(peer, 'Previous page').click()
        await expect(button(peer, 'Page 1')).toBeVisible()
        await sketch(1)
        await expect.poll(async () => {
            const next = await image.getAttribute('src')
            return !!next && next !== url && ((await pixels(image))?.red ?? 0) > 20_000
        }, { timeout: 12_000 }).toBe(true)
        expect(workers).toBeGreaterThan(0)
    } finally { await peer.close() }
})

// Replace just the thumbnail in an otherwise intact offline profile.
async function installPreviewTag(page: Page, baseURL: string, marker: 'prior-tag' | 'oversized-tag') {
    const tablet = await tabletFixture(page, baseURL)
    const stream = await tablet('cover-scope')
    const cache = (packet?: { path: string; packet: number[] }) => page.evaluate(async ({ stream, packet }) => {
        const name = (await indexedDB.databases()).find(d => d.name?.startsWith('weft-encrypted/'))?.name
        if (!name) throw Error('No test profile')
        return new Promise<number[]>((resolve, reject) => {
            const open = indexedDB.open(name)
            open.onerror = () => reject(open.error)
            open.onsuccess = () => {
                const db = open.result, tx = db.transaction('pages', 'readwrite')
                const store = tx.objectStore('pages')
                let epoch: Uint8Array
                const read = store.get('v3/' + stream + '/changed')
                read.onsuccess = () => {
                    if (!read.result) return tx.abort()
                    epoch = read.result
                }
                if (packet) {
                    const existing = store.getKey(packet.path)
                    existing.onsuccess = () => {
                        if (!existing.result) return tx.abort()
                        store.put(new Uint8Array(packet.packet), packet.path)
                    }
                }
                tx.oncomplete = () => resolve(Array.from(epoch))
                tx.onabort = () => reject(tx.error ?? Error('Missing test slot'))
                db.close()
            }
        })
    }, { stream, packet })
    const id = createHash('sha256').update(new Uint8Array(await cache())).digest('hex')
    await cache(JSON.parse(await tablet(marker, id)))
    return tablet
}

test('an old ambiguous tag needs a positive inventory answer even with all PDF bytes local', async ({ page, baseURL }) => {
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Prior.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0']),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    const tablet = await installPreviewTag(page, baseURL!, 'prior-tag')
    let answer: 'offline' | 'held' | 'same' | 'forward' = 'offline'
    await page.route('**/sizes', r => r.fulfill({ status: 503 }))
    await page.route('**/changes', r => {
        if (answer === 'forward') return r.continue()
        if (answer === 'offline') return r.fulfill({ status: 503 })
        const batch = r.request().postDataJSON()
        return r.fulfill({ json: { changed: [], needed: answer === 'held' ? [] : [batch[0][0]], available: [] } })
    })
    const wake = () => page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    const inventory = () => page.waitForResponse(r => r.url().endsWith('/changes') &&
        r.request().headers().accept?.includes('covers') === true)
    for (const stage of ['offline', 'held', 'same'] as const) {
        answer = stage
        const reply = inventory()
        if (stage === 'offline') await page.goto('/library')
        else await wake()
        await reply
        if (stage === 'same') await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
        else {
            await page.waitForTimeout(350)
            await expect(image).toBeHidden()
        }
    }
    answer = 'forward'
    await tablet('replace-paper')
    await page.unroute('**/sizes')
    await wake()
    await expect.poll(async () => (await pixels(image))?.green ?? 0, { timeout: 12_000 }).toBeGreaterThan(20_000)
})

test('an oversized checkpoint does not block the same sheet from local storage', async ({ page, baseURL }) => {
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer: await photoBook(page, 21),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.marks ?? 0).toBeGreaterThan(100)
    const expected = await pixels(image)
    await installPreviewTag(page, baseURL!, 'oversized-tag')
    const reads: string[] = []
    await page.route(/\/(objects\/[^/]+|checkpoints|cover|sizes|changes)$/, r => {
        reads.push(r.request().url())
        return r.fulfill({ status: 503 })
    })
    await page.goto('/library')
    await expect.poll(() => pixels(image)).toEqual(expected)
    expect(reads.filter(url => !url.endsWith('/changes'))).toEqual([])
})

test('a superseded PDF cannot come back while a new cover is unavailable', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await page.getByLabel('Import files').setInputFiles({
        name: 'Color.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0']),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    const wake = () => page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await page.route('**/sizes', route => route.fulfill({ status: 503 }))
    await tablet('replace-paper')
    await wake()
    await expect(image).toBeHidden()
    const retry = page.waitForResponse(r => r.url().endsWith('/sizes') && r.status() === 503)
    await wake()
    await retry
    await expect(image).not.toHaveAttribute('src', /.+/)
    await page.route('**/changes', route => route.fulfill({ status: 503 }))
    const down = page.waitForResponse(r => r.url().endsWith('/changes') && r.status() === 503)
    await page.reload()
    await down
    await expect(image).toBeHidden()
    await page.unroute('**/changes')
    await page.unroute('**/sizes')
    await wake()
    await expect.poll(async () => (await pixels(image))?.green ?? 0, { timeout: 12_000 }).toBeGreaterThan(20_000)
})

test('one slow distant notebook does not block all later covers', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const scopes = (await tablet('covers')).split('\n')
    await page.setViewportSize({ width: 360, height: 520 })
    await page.addInitScript(() => {
        window.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style')
            style.textContent = '.wf-library-grid {grid-template-columns:1fr!important;row-gap:2500px!important}'
            document.head.append(style)
        })
    })
    let reads = 0, release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    // One nearby card, then the first of three idle reads never responds.
    await page.route('**/read', async route => {
        if (scopes.some(scope => route.request().url().includes('/' + scope + '/')) && ++reads === 2)
            await wait
        await route.continue()
    })
    const drawn = page.locator('.wf-library-cover img[src^="blob:"]')
    try {
        await page.goto('/library')
        await expect.poll(() => reads).toBeGreaterThanOrEqual(2)
        await expect(drawn).toHaveCount(3, { timeout: 5000 })
        expect(await page.evaluate(() => scrollY)).toBe(0)
    } finally { release() }
    await expect(drawn).toHaveCount(4)
    expect(reads).toBe(4)
})

const sheets = (tab: Page) => tab.locator('.wf-library-cover img[src^="blob:"]').evaluateAll(async nodes =>
    Promise.all((nodes as HTMLImageElement[]).map(async img => {
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        const hash = await crypto.subtle.digest('SHA-256', rgba)
        return [img.dataset.document, ...new Uint8Array(hash)]
    })).then(items => items.sort()))

test('a cold grid seeds encrypted previews for the next browser without opening any notebook', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const scopes = (await tablet('covers')).split('\n')
    const offers = new Set<string>()
    const writes: string[] = []
    page.on('response', response => {
        const path = new URL(response.url()).pathname
        if (path.endsWith('/browser-cover') && response.status() === 204)
            offers.add(path.split('/').at(-2)!)
        if (/\/(append|window|commit)$/.test(path)) writes.push(path)
    })
    await page.goto('/library')
    const painted = '.wf-library-cover img[src^="blob:"]'
    await expect(page.locator(painted)).toHaveCount(4)
    await expect.poll(() => [...offers].sort(), { timeout: 9_000 }).toEqual(scopes.sort())
    expect(writes).toEqual([])

    const original = await sheets(page)
    const next = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        const hits: string[] = [], reads: string[] = []
        next.on('request', request => {
            const path = new URL(request.url()).pathname
            if (!scopes.some(scope => path.includes('/' + scope + '/'))) return
            if (path.endsWith('/cover')) hits.push(path)
            if (/\/(read|append|window|browser-cover)$|\/objects\//.test(path)) reads.push(path)
        })
        await login(next)
        await unlock(next, code)
        const images = next.locator(painted)
        await expect(images).toHaveCount(4)
        await expect.poll(async () => (await pixels(images.first()))?.marks ?? 0).toBeGreaterThan(20)
        expect(await sheets(next)).toEqual(original)
        expect(hits).toHaveLength(4)
        expect(reads).toEqual([])
    } finally { await next.close() }
})

test('a folder need not be visited to prepare its cover, but disabled and trashed books stay private', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const [note, off, trash] = (await tablet('nested-covers')).split('\n')
    const excluded: string[] = []
    let reads = 0, offers = 0
    page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path.includes('/' + off + '/') || path.includes('/' + trash + '/')) excluded.push(path)
        if (path.endsWith('/' + note + '/read')) reads++
        if (path.endsWith('/browser-cover')) offers++
    })
    const sent = page.waitForResponse(r => r.url().endsWith('/' + note + '/browser-cover') && r.status() === 204)
    await page.goto('/library')
    await expect(button(page, 'Fieldwork')).toBeVisible()
    await expect(page.locator('.wf-library-cover img')).toHaveCount(0)
    await sent
    expect(reads).toBe(1)
    await button(page, 'Fieldwork').click()
    await expect.poll(async () => (await pixels(button(page, 'Field notes').locator('img')))?.marks ?? 0).toBeGreaterThan(20)
    expect(offers).toBe(1)
    expect(reads).toBe(1)
    expect(excluded).toEqual([])
})

test('a damaged offer falls back to a verified small sheet, without re-uploading or looping', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const scope = await tablet('photo')
    const sent = page.waitForResponse(r => r.url().endsWith('/' + scope + '/browser-cover') && r.status() === 204)
    await page.goto('/library')
    await sent
    const next = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        let hits = 0, uploads = 0, reads = 0
        await next.route('**/' + scope + '/cover', async route => {
            hits++
            const response = await route.fetch()
            const body = await response.body()
            body[body.length - 1] = body.at(-1)! ^ 1
            await route.fulfill({ response, body })
        })
        next.on('request', request => {
            if (request.url().endsWith('/browser-cover')) uploads++
            if (request.url().endsWith('/' + scope + '/read')) reads++
        })
        await login(next)
        await unlock(next, code)
        const cover = next.locator('.wf-library-cover img')
        await expect.poll(async () => (await pixels(cover))?.marks ?? 0).toBeGreaterThan(20)
        const refreshed = next.waitForResponse(r => r.url().endsWith('/changes') && r.ok())
        await next.reload()
        await refreshed
        await expect.poll(async () => (await pixels(cover))?.marks ?? 0).toBeGreaterThan(20)
        expect({ hits, uploads, reads }).toEqual({ hits: 1, uploads: 0, reads: 1 })
    } finally { await next.close() }
})

test('entering a folder cannot bring back an old cover when the replacement was interrupted', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await createItem(page, 'Fieldwork', 'folder')
    await button(page, 'Fieldwork').click()
    await page.getByLabel('Import files').setInputFiles({
        name: 'Color.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0']),
    })
    const image = page.locator('.wf-library-cover img')
    await expect.poll(async () => (await pixels(image))?.red ?? 0).toBeGreaterThan(20_000)
    await button(page, 'Back to Library').click()
    await expect(image).toHaveCount(0)

    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    const sizes = page.waitForRequest(r => r.url().endsWith('/sizes') && !!r.headers().accept?.includes('covers'))
    await page.route('**/sizes', async route => {
        await blocked
        await route.fulfill({ status: 503 }).catch(() => {})
    })
    try {
        await tablet('replace-paper')
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await sizes
        await page.route('**/changes', route => route.fulfill({ status: 503 }))
        const retried = page.waitForRequest(r => r.url().endsWith('/sizes') || r.url().endsWith('/changes'))
        await button(page, 'Fieldwork').click()
        await expect(image).toHaveCount(1)
        await retried
        await expect(image).not.toHaveAttribute('src', /.+/)
    } finally { resume() }
    await page.unroute('**/changes')
    await page.unroute('**/sizes')
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await expect.poll(async () => (await pixels(image))?.green ?? 0).toBeGreaterThan(20_000)
})

test('only automatic covers fall back from a blank last sheet to a drawn first sheet', async ({ page }) => {
    await createLibrary(page)
    for (const cover of [1, -1]) {
        const buffer = await photoBook(page, 1, { count: 1, cover, leading: cover === 1 ? 0 : 4 })
        await page.getByLabel('Import files').setInputFiles({
            name: (cover === 1 ? 'Fixed' : 'Automatic') + '.rmdoc', mimeType: 'application/octet-stream', buffer,
        })
        await expect(page.getByLabel('Import files')).toBeEnabled()
    }
    const automatic = page.locator('.wf-library-card').filter({ hasText: 'Automatic' }).locator('img')
    const fixed = page.locator('.wf-library-card').filter({ hasText: 'Fixed' }).locator('img')
    await expect.poll(async () => (await pixels(automatic))?.marks ?? 0).toBeGreaterThan(100)
    await expect(fixed).toHaveCount(1)
    await expect(fixed).toBeHidden()
    await page.reload()
    await expect(automatic).toBeVisible()
    await expect(fixed).toBeHidden()
})

test('a transient local encoder failure cannot make a missing PDF preview permanent', async ({ page }) => {
    await createLibrary(page)
    await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toBlob
        HTMLCanvasElement.prototype.toBlob = function (callback, ...rest) {
            if (this.width === 384 && this.height === 512 && !document.body.dataset.dropped) {
                document.body.dataset.dropped = 'true'
                return callback(null)
            }
            return encode.call(this, callback, ...rest)
        }
    })
    const miss = page.waitForResponse(r => r.url().endsWith('/cover'))
    await page.getByLabel('Import files').setInputFiles({
        name: 'Retry.pdf', mimeType: 'application/pdf', buffer: onePagePdf(120, 120, 0, 6 << 20),
    })
    await expect(page.locator('body')).toHaveAttribute('data-dropped', 'true')
    expect((await miss).status()).toBe(404)
    await page.waitForTimeout(250)
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await expect.poll(async () => (await pixels(page.locator('.wf-library-cover img')))?.red ?? 0).toBeGreaterThan(20_000)
})

test('a large notebook with a late checkpoint needs only the photo on its cover', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    await oldChanges(page)
    const buffer = await photoBook(page, 1, { side: 288 })
    expect(buffer.length).toBeGreaterThan(4 << 20)
    await page.getByLabel('Import files').setInputFiles({ name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer })
    const image = '.wf-library-cover img'
    await expect.poll(async () => (await pixels(page.locator(image)))?.marks ?? 0).toBeGreaterThan(100)
    const expected = await pixels(page.locator(image))
    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        let objects = 0, uploads = 0
        cold.on('request', r => { if (r.url().includes('/objects/')) objects++ })
        cold.on('response', r => { if (r.url().endsWith('/browser-cover') && r.ok()) uploads++ })
        const first = cold.waitForResponse(r => r.url().endsWith('/cover'))
        await login(cold)
        await unlock(cold, code)
        expect((await first).status()).toBe(404)
        expect(objects).toBe(0)
        const checkpoint = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.ok())
        await openNotebook(page, 'Photos')
        await checkpoint
        await cold.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await expect.poll(() => pixels(cold.locator(image)), { timeout: 12_000 }).toEqual(expected)
        await expect.poll(() => uploads).toBe(1)
        expect(objects).toBeLessThanOrEqual(2)
    } finally { await cold.close() }
})

// A local paint isn't the end of a successful handoff. Generate interruptions
// before and after the relay has committed an offer. The receiving profile
// must be able to reproduce every pixel from ciphertext alone.
for (const seed of flowSeeds(2)) test(`cover handoff seed ${seed} survives interrupted inventory and delivery`,
    async ({ page, browser, baseURL }) => {
        const code = await createLibrary(page)
        const tablet = await tabletFixture(page, baseURL!)
        const scopes = (await tablet('covers')).split('\n')
        const fault = seed % 4
        const offscreen = (seed & 4) !== 0
        const inventory = (seed & 8) ? 'changes' : 'sizes'
        const attempts = new Map<string, number>()
        const stored = new Set<string>()
        const receipts: number[] = []
        const writes: string[] = []
        let failed = false, dropped = ''
        await page.route('**/' + inventory, route => {
            if (!failed && route.request().headers().accept?.includes('covers')) {
                failed = true
                return route.fulfill({ status: 503 })
            }
            return route.continue()
        })
        await page.route('**/browser-cover', async route => {
            const id = new URL(route.request().url()).pathname.split('/').at(-2)!
            attempts.set(id, (attempts.get(id) ?? 0) + 1)
            if (!dropped) {
                dropped = id
                if (fault === 0) return route.abort()
                if (fault === 1) return route.fulfill({ status: 429, headers: { 'Retry-After': '1' } })
                if (fault === 2) return route.fulfill({ status: 503 })
            }
            const response = await route.fetch()
            receipts.push(response.status())
            if (response.ok()) stored.add(id)
            if (fault === 3 && dropped === id && attempts.get(id) === 1) return route.abort()
            return route.fulfill({ response })
        })
        page.on('request', r => {
            if (/\/(append|window|commit)$/.test(r.url())) writes.push(new URL(r.url()).pathname)
        })
        if (offscreen) await page.addInitScript(() => {
            document.addEventListener('DOMContentLoaded', () => {
                const style = document.createElement('style')
                style.textContent = '.wf-library-cover { transform: translateY(300vh) }'
                document.head.append(style)
            })
        })
        await page.goto('/library')
        await expect.poll(() => failed).toBe(true)
        await expect.poll(() => [...stored].sort(), { timeout: 16_000 }).toEqual(scopes.sort())
        expect(receipts).toEqual(scopes.map(() => 204))
        expect(attempts.get(dropped)).toBe(fault === 3 ? 1 : 2)
        const original = await sheets(page)
        expect(original).toHaveLength(scopes.length)
        const receiver = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
        try {
            const unexpected: string[] = []
            receiver.on('request', request => {
                const path = new URL(request.url()).pathname
                if (scopes.some(id => path.includes('/' + id + '/')) &&
                    (/\/(read|append|window|browser-cover)$|\/objects\//.test(path))) unexpected.push(path)
            })
            await login(receiver)
            await unlock(receiver, code)
            await expect.poll(() => sheets(receiver), { timeout: 12_000 }).toEqual(original)
            expect(unexpected).toEqual([])
            expect(writes).toEqual([])
            // Include time for any unnecessary duplicate after a lost response.
            expect([...attempts.values()].reduce((a, b) => a + b, 0)).toBe(scopes.length + Number(fault !== 3))
        } finally { await receiver.close() }
    })

test('a cover probe cannot fetch a later photo on another sheet or replay a missing checkpoint', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await oldChanges(page)
    await page.goto('/library')
    const checkpoint = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.ok())
    const buffer = await photoBook(page, 1, { side: 288 })
    await page.getByLabel('Import files').setInputFiles({ name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer })
    await expect(page.locator('.wf-library-cover img')).toBeVisible()
    await openNotebook(page, 'Photos')
    const index = await checkpoint
    const manifest = index.request().postDataJSON().id
    expect(manifest).toMatch(/^[0-9a-f]{64}$/)
    await button(page, 'Close').click()
    await tablet('later-photo')
    for (const missing of [false, true]) {
        const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
        try {
            const requested: string[] = []
            const history: string[] = []
            await cold.route('**/objects/*', route => {
                const id = route.request().url().split('/').at(-1)!
                requested.push(id)
                return missing ? route.fulfill({ status: 404 }) : route.continue()
            })
            cold.on('request', r => {
                if (r.url().endsWith('/read') && r.url().includes(index.url().split('/').at(-2)!)) history.push(r.url())
            })
            await login(cold)
            await unlock(cold, code)
            await expect.poll(() => requested.includes(manifest)).toBe(true)
            if (!missing) await expect.poll(() => history.length).toBe(1)
            await cold.waitForTimeout(750)
            expect(requested).toEqual([manifest])
            expect(history).toHaveLength(missing ? 0 : 1)
            await expect(cold.locator('.wf-library-cover img')).toBeHidden()
        } finally { await cold.close() }
    }
    // A matching older tablet raster is usable even though the tail
    // prevents the checkpoint reader from reaching the cover sheet.
    await tablet('prior-raster')
    const prior = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        const requests: string[] = []
        prior.on('request', req => {
            if (req.url().includes('/objects/') || req.url().endsWith('/cover')) requests.push(req.url().split('/').at(-1)!)
        })
        await login(prior)
        await unlock(prior, code)
        await expect(prior.locator('.wf-library-cover img')).toBeVisible()
        expect(requests).toEqual(['cover'])
    } finally { await prior.close() }
})

test('an obsolete browser raster and its replacement share one foreground request budget', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await oldChanges(page)
    await page.goto('/library')
    const buffer = await photoBook(page, 14, { side: 288 })
    expect(buffer.length).toBeGreaterThan(4 << 20)
    const checkpoint = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.ok())
    await page.getByLabel('Import files').setInputFiles({ name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer })
    const selector = '.wf-library-cover img'
    await expect(page.locator(selector)).toBeVisible()
    const expected = await pixels(page.locator(selector))
    await openNotebook(page, 'Photos')
    const stream = (await checkpoint).url().split('/').at(-2)!
    await tablet('old-browser-raster')
    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        let reads: string[] = []
        cold.on('request', request => {
            const suffix = request.url().split('/' + stream + '/')[1]
            if (suffix && request.method() === 'GET') reads.push(suffix)
        })
        await login(cold)
        await unlock(cold, code)
        await expect.poll(() => reads.filter(r => r.includes('objects/')).length).toBe(1)
        // The other 14 objects cannot fit after trying an old encrypted
        // raster. A second /cover would spend a request on the same bytes.
        await cold.waitForTimeout(450)
        expect(reads.filter(r => r === 'cover')).toHaveLength(1)
        expect(reads.filter(r => r.includes('objects/'))).toHaveLength(1)
        expect(reads.length).toBeLessThanOrEqual(16)
        reads = []
        await cold.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await expect.poll(() => pixels(cold.locator(selector)), { timeout: 12_000 }).toEqual(expected)
        expect(reads.filter(r => r === 'cover')).toHaveLength(0)
        expect(reads.filter(r => r.includes('objects/'))).toHaveLength(15)
        expect(reads.length).toBeLessThanOrEqual(16)
    } finally { await cold.close() }
})

test('a failed size check for one missing sheet does not stall the other book’s upload', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await oldChanges(page)
    const small = await tablet('photo')
    await page.goto('/library')
    await page.getByLabel('Import files').setInputFiles({
        name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer: await photoBook(page, 1, { side: 288 }),
    })
    await expect(page.locator('.wf-library-cover img:visible')).toHaveCount(2)
    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        await oldChanges(cold)
        const absent = cold.waitForResponse(r => r.url().endsWith('/cover') && r.status() === 404)
        await login(cold)
        await unlock(cold, code)
        await absent
        await expect(cold.locator('.wf-library-cover img:visible')).toHaveCount(1)
        await cold.goto('/settings')
        await cold.unroute('**/api/encrypted/v3/changes')
        await cold.route('**/sizes', r => r.fulfill({ status: 503 }))
        const inventory = cold.waitForResponse(r => r.url().endsWith('/changes') &&
            !!r.request().headers().accept?.includes('covers') && r.request().postDataJSON().length === 2)
        const failed = cold.waitForResponse(r => r.url().endsWith('/sizes') && r.status() === 503)
        const offered = cold.waitForResponse(r => r.url().endsWith('/' + small + '/browser-cover'))
        await cold.goto('/library')
        const [shared, sizes, sent] = await Promise.all([inventory, failed, offered])
        expect((await shared.json()).needed).toHaveLength(2)
        expect(sizes.request().postDataJSON()).not.toContain(small)
        expect(sent.status()).toBe(204)
    } finally { await cold.close() }
})

test('a held warm inventory cannot block new books in the same grid', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const photo = await tablet('photo')
    await page.goto('/library')
    const visible = page.locator('.wf-library-cover img[src^="blob:"]')
    await expect(visible).toHaveCount(1)
    // A notebook is listed before its first text save. Leave the grid so
    // live updates cannot cache a blank page and turn a cold card warm.
    await page.goto('/settings')
    await tablet('covers')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const tagged = page.waitForRequest(r => r.url().endsWith('/changes') && !!r.headers().accept?.includes('covers'))
    await page.route('**/api/encrypted/v3/changes', async route => {
        if (route.request().headers().accept?.includes('covers')) await gate
        await route.continue().catch(() => {})
    })
    try {
        await page.goto('/library')
        expect((await tagged).postDataJSON().map(([scope]: string[]) => scope)).toEqual([photo])
        await expect(visible).toHaveCount(5, { timeout: 8000 })
    } finally { release() }
})

test('a cached blank shows new ink when the held warm inventory resumes', async ({ page, browser }) => {
    const code = await createLibrary(page)
    const warm = page.waitForResponse(r => r.url().endsWith('/changes') &&
        r.request().headers().accept?.includes('covers') === true && r.ok())
    await createItem(page, 'Blank')
    await warm
    const visible = page.locator('.wf-library-cover img[src^="blob:"]')
    await expect(visible).toHaveCount(0)
    await page.goto('/settings')
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Blank')
        const saved = peer.waitForResponse(r => r.url().endsWith('/append') && r.ok())
        await addText(peer, 'First ink')
        await saved
    } finally { await peer.close() }
    const held = Promise.withResolvers<Route>()
    await page.route('**/api/encrypted/v3/changes', route => held.resolve(route), { times: 1 })
    await page.goto('/library')
    const route = await held.promise
    expect(route.request().headers().accept).toContain('covers')
    await expect(button(page, 'Blank')).toBeVisible()
    await expect(visible).toHaveCount(0)
    const response = await route.fetch()
    expect((await response.json()).changed).toHaveLength(1)
    await route.fulfill({ response })
    await expect(visible).toHaveCount(1, { timeout: 8000 })
    await expect.poll(async () => (await pixels(visible))?.marks ?? 0).toBeGreaterThan(0)
})

test('an evicted photo returns on reconnect even without another notebook edit', async ({ page, browser, baseURL }) => {
    const code = await createLibrary(page)
    await oldChanges(page)
    const checkpoint = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.ok())
    await page.getByLabel('Import files').setInputFiles({
        name: 'Photos.rmdoc', mimeType: 'application/octet-stream', buffer: await photoBook(page, 0, { side: 620, count: 1 }),
    })
    await openNotebook(page, 'Photos')
    await checkpoint
    await button(page, 'Close').click()
    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    const visiblePhoto = async () => cold.locator('[data-shape-type=image] img').evaluateAll(imgs =>
        imgs.some(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 1))
    try {
        await login(cold)
        await unlock(cold, code)
        await openNotebook(cold, 'Photos')
        await expect.poll(visiblePhoto).toBe(true)
        await expect(cold.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await button(cold, 'Close').click()
        await expect(button(cold, 'Photos')).toBeVisible()
        // Evict just the downloaded attachment in this disposable profile.
        // Leave the signed checkpoint and all notebook revisions intact.
        const evicted = await cold.evaluate(async () => {
            const name = (await indexedDB.databases()).find(db => db.name?.startsWith('weft-encrypted/'))?.name
            if (!name) throw Error('Missing browser journal')
            const get = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
                r.onsuccess = () => resolve(r.result)
                r.onerror = () => reject(r.error)
            })
            const db = await get(indexedDB.open(name))
            try {
                const store = db.transaction('pages', 'readwrite').objectStore('pages')
                const ids = (await get(store.getAllKeys())).filter(k => String(k).includes('/object/'))
                for (const id of ids) await get(store.delete(id))
                return ids.length
            } finally { db.close() }
        })
        expect(evicted).toBe(1)
        await cold.context().setOffline(true)
        await openNotebook(cold, 'Photos')
        await expect(cold.locator('[data-shape-type=image]')).toHaveCount(1)
        expect(await visiblePhoto()).toBe(false)
        await expect(cold.getByText('Couldn’t load an image.')).toBeVisible()
        await cold.context().setOffline(false)
        await expect.poll(visiblePhoto, { timeout: 12000 }).toBe(true)
        await expect(cold.getByText('Couldn’t load an image.')).toBeHidden()
    } finally { await cold.close() }
})
