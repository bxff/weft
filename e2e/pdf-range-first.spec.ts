import { createHash } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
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
    return { source, path: `/app/${doc}/${sheet}`, upload }
}

test('a cold PDF renders from a few ranges while the whole offline copy is pending', async ({ page, request, baseURL }) => {
    const bytes = onePagePdf(640, 320, 0, 1_350_000)
    const fixture = await seedSource(page, request, baseURL!, bytes)
    const releaseFull = Promise.withResolvers<void>()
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
        await expect(image).toBeVisible({ timeout: 5000 })
        expect(ranges[0]).toBe('bytes=0-65535')
        const receivedBytes = ranges.reduce((sum, range) => {
            const [start, end] = range.slice('bytes='.length).split('-').map(Number)
            return sum + end! - start! + 1
        }, 0)
        expect(receivedBytes).toBeLessThan(bytes.byteLength / 2)
        await expect.poll(() => fullReads).toBe(1)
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
    } finally {
        releaseFull.resolve()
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
