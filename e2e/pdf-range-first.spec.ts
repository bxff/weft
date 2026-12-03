import { createHash } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { RmDocument } from '../packages/rm-format/src/index'
import { onePagePdf } from './pdf-fixture'

test.use({ serviceWorkers: 'block' })

async function seedSource(page: Page, request: APIRequestContext, relay: string, bytes: Buffer) {
    const doc = crypto.randomUUID()
    const sheet = crypto.randomUUID()
    const user = 'range-first-' + doc
    const headers = { authorization: 'Bearer dev:' + user }
    const source = `/api/documents/${doc}/file`
    const upload = async (data: Buffer) => {
        const response = await request.put(source, {
            headers: { ...headers, 'content-type': 'application/pdf' }, data,
        })
        expect(response.ok()).toBe(true)
    }
    expect((await request.put('/api/documents', { headers, data: { documents: [{
        id: doc, name: 'Range fixture', type: 'pdf', parent: '', lastModified: 1,
        pages: [{ id: sheet, fileIndex: 0 }],
    }] } })).ok()).toBe(true)
    await upload(bytes)
    await page.addInitScript(({ relay, user }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', user)
    }, { relay, user })
    const liveInkCount = async () => {
        const response = await request.get(`/api/documents/${doc}/pages/${sheet}/rm`, { headers })
        if (response.status() === 404) return null
        expect(response.ok()).toBe(true)
        const native = RmDocument.parse(new Uint8Array(await response.body()))
        let count = 0
        for (const [, item] of native.tree().walk()) if (item.kind === 'line') count++
        return count
    }
    const savedLabel = async (text: string) => {
        const response = await request.get(`/api/documents/${doc}/pages/${sheet}/overlay`, { headers })
        expect(response.ok()).toBe(true)
        const overlay = await response.json() as { shapes: { kind: string; props: unknown }[] }
        return overlay.shapes.some(shape => shape.kind === 'text' && JSON.stringify(shape.props).includes(text))
    }
    return { source, path: `/app/${doc}/${sheet}`, upload, liveInkCount, savedLabel }
}

async function holdPrefixBody(page: Page, source: string) {
    await page.addInitScript(({ source }) => {
        const prefix = Promise.withResolvers<void>()
        Object.assign(window, { releaseFixturePrefix: prefix.resolve })
        const fetchSource = window.fetch.bind(window)
        window.fetch = async (input, init) => {
            const response = await fetchSource(input, init)
            const href = input instanceof Request ? input.url : String(input)
            if (new URL(href, location.href).pathname === source && response.status === 206 &&
                new Headers(init?.headers).get('range') === 'bytes=0-65535') {
                const read = response.arrayBuffer.bind(response)
                response.arrayBuffer = async () => {
                    await prefix.promise
                    return read()
                }
            }
            return response
        }
    }, { source })
    return () => page.evaluate(() =>
        (window as Window & { releaseFixturePrefix?: () => void }).releaseFixturePrefix?.())
}

function alignedTailRange(bytes: Buffer) {
    return `bytes=${Math.floor((bytes.byteLength - 1) / 65536) * 65536}-${bytes.byteLength - 1}`
}

test('a cold PDF renders and accepts annotations while the whole offline copy is pending', async ({ page, request, baseURL }) => {
    const bytes = onePagePdf(640, 320, 0, 1_350_000)
    const fixture = await seedSource(page, request, baseURL!, bytes)
    const releaseFull = Promise.withResolvers<void>()
    const tailRange = alignedTailRange(bytes)
    const releasePrefix = await holdPrefixBody(page, fixture.source)
    const ranges: string[] = []
    let fullReads = 0
    let offline = false
    await page.route(baseURL! + fixture.source, async route => {
        if (offline) return route.abort('connectionfailed')
        const range = route.request().headers()['range']
        if (range) ranges.push(range)
        else {
            fullReads++
            await releaseFull.promise
        }
        return route.continue()
    })

    try {
        await page.goto(fixture.path)
        const image = page.locator('[data-testid="pdf-underlay"]')
        await expect.poll(() => ranges.filter(range => range === tailRange).length).toBe(1)
        await releasePrefix()
        await expect(image).toBeVisible({ timeout: 5000 })
        expect(ranges[0]).toBe('bytes=0-65535')
        expect(ranges.filter(range => range === tailRange)).toHaveLength(1)
        const receivedBytes = ranges.reduce((sum, range) => {
            const [start, end] = range.slice('bytes='.length).split('-').map(Number)
            return sum + end! - start! + 1
        }, 0)
        expect(receivedBytes).toBeLessThan(bytes.byteLength / 2)
        await expect.poll(() => fullReads).toBe(1)

        // The full-file response is still blocked. A range-rendered page must
        // accept the same edits as a page with a finished offline copy.
        const sync = page.getByTestId('sync-status')
        await expect(sync).toHaveText('synced')
        const sheet = await page.getByTestId('editor-page-border').boundingBox()
        expect(sheet).not.toBeNull()
        const x = sheet!.x + sheet!.width / 2
        const y = sheet!.y + sheet!.height / 2
        await page.keyboard.press('d')
        await page.mouse.move(x - 30, y - 20)
        await page.mouse.down()
        await page.mouse.move(x + 30, y + 20, { steps: 8 })
        await page.mouse.up()
        await expect.poll(fixture.liveInkCount).toBe(1)
        await page.keyboard.press('ControlOrMeta+z')
        await expect.poll(fixture.liveInkCount).toBe(0)
        await expect(sync).toHaveText('synced')
        await expect(image).toBeVisible()

        await page.keyboard.press('t')
        await page.mouse.click(x - 60, y + 20)
        await page.keyboard.type('Editable annotation')
        await page.keyboard.press('Escape')
        await expect.poll(() => fixture.savedLabel('Editable annotation')).toBe(true)

        releaseFull.resolve()

        const digest = createHash('sha256').update(bytes).digest('hex')
        await expect.poll(() => page.evaluate(async (source) => {
            const bucket = await caches.open('weft-files')
            const key = (await bucket.keys()).find(item => new URL(item.url).pathname === source)
            const file = key && await bucket.match(key)
            if (!file) return null
            const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
            return [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2, '0')).join('')
        }, fixture.source)).toBe(digest)
        offline = true
        await page.reload()
        await expect(image).toBeVisible()
        await expect(page.locator('.tl-shape[data-shape-type="text"]')).toHaveText('Editable annotation')
    } finally {
        releaseFull.resolve()
        await releasePrefix().catch(() => {})
    }
})

test('a failed early PDF tail read retries the same range before the offline copy', async ({ page, request, baseURL }) => {
    const bytes = onePagePdf(640, 320, 0, 1_350_000)
    const fixture = await seedSource(page, request, baseURL!, bytes)
    const tailRange = alignedTailRange(bytes)
    const releasePrefix = await holdPrefixBody(page, fixture.source)
    const releaseFull = Promise.withResolvers<void>()
    const reads: string[] = []
    let tailReads = 0
    let refusedEarlyTail = false
    await page.route(baseURL! + fixture.source, async route => {
        const range = route.request().headers()['range']
        reads.push(range ?? 'full')
        if (range === tailRange && ++tailReads === 1) {
            await route.fulfill({ status: 503 })
            refusedEarlyTail = true
            return
        }
        if (!range) await releaseFull.promise
        return route.continue()
    })

    try {
        await page.goto(fixture.path)
        await expect.poll(() => refusedEarlyTail).toBe(true)
        await releasePrefix()
        await expect(page.getByTestId('pdf-underlay')).toBeVisible({ timeout: 5000 })
        await expect.poll(() => reads).toEqual(['bytes=0-65535', tailRange, tailRange, 'full'])
    } finally {
        releaseFull.resolve()
        await releasePrefix().catch(() => {})
    }
})

test('a source replaced between PDF ranges opens only the replacement revision', async ({ page, request, baseURL }) => {
    const fixture = await seedSource(page, request, baseURL!, onePagePdf(640, 320, 0, 1_350_000))
    let replaced = false
    let fullReads = 0
    await page.route(baseURL! + fixture.source, async route => {
        const range = route.request().headers()['range']
        if (!range) fullReads++
        if (range && range !== 'bytes=0-65535' && !replaced) {
            replaced = true
            await fixture.upload(onePagePdf(100, 250))
        }
        return route.continue()
    })
    await page.goto(fixture.path)
    const image = page.locator('[data-testid="pdf-underlay"]')
    await expect(image).toBeVisible()
    expect(replaced).toBe(true)
    expect(await image.evaluate(el => {
        const image = el as HTMLImageElement
        return [image.naturalWidth, image.naturalHeight]
    })).toEqual([200, 500])
    expect(fullReads).toBe(0) // the revalidated replacement fits its prefix
})
