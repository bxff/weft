import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { home } from './home'

const site = 'https://weft.page'
const image = '/weft-ink-pearl.png'

test('link crawlers see one public card without JavaScript or private URL data', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ baseURL, javaScriptEnabled: false })
    try {
        await home({ page })
        const requested: string[] = []
        page.on('request', request => requested.push(request.url()))
        const shells = ['/', '/library', '/share', '/settings']
        const posts = ['one-line-too-many', 'fuzzing-weft-against-xochitl', 'how-weft-talks-to-xochitl']
        const articles = ['/docs', '/docs/sync', '/blog', ...posts.map(slug => '/blog/' + slug), '/privacy', '/terms']
        const scope = 'a'.repeat(32)
        const fragments: Record<string, string> = {
            '/library': scope + '/app/12345678-90ab-cdef-1234-567890abcdef',
            '/share': 'v1c.' + scope + '.weft_share_' + 'b'.repeat(64) + '.' + 'c'.repeat(64),
        }
        const coverPaths = posts.map(slug => '/posts/' + slug)
        await page.goto('/blog')
        const covers = page.locator('main article a > img')
        await expect(covers).toHaveCount(posts.length)
        expect((await covers.evaluateAll(nodes => nodes.map(img => img.getAttribute('src')))).sort())
            .toEqual(coverPaths.map(path => path + '.png').sort())
        for (const cover of coverPaths) {
            const img = page.locator(`main article a > img[src="${cover}.png"]`)
            await img.evaluate(async (el: HTMLImageElement) => el.decode())
            expect(await img.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight])).toEqual([1200, 420])
            const card = await page.request.get(cover + '-card.png')
            expect(card.status()).toBe(200)
            const png = await card.body()
            expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630])
        }
        for (const route of [...shells, ...articles]) {
            const address = route === '/' ? route : route + '?account=private-owner#' + (fragments[route] ?? 'private-link')
            expect((await page.goto(address))?.status(), route).toBe(200)

            const canonical = site + (shells.includes(route) ? '/' : route)
            await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', canonical)
            const fields = await page.locator('head meta[property^="og:"], head meta[name^="twitter:"]')
                .evaluateAll(tags => tags.map(tag => [
                    tag.getAttribute('property') ?? tag.getAttribute('name'), tag.getAttribute('content'),
                ]))
            const meta = Object.fromEntries(fields)
            expect(fields, route).toHaveLength(Object.keys(meta).length)
            expect(JSON.stringify(fields), route).not.toMatch(/private-owner|private-link|127\.0\.0\.1|weft_share_|12345678|a{32}|b{64}|c{64}/)

            const title = shells.includes(route)
                ? 'Weft — Edit reMarkable notebooks in your browser'
                : (await page.locator('main h1').innerText()) + ' · Weft'
            const description = shells.includes(route)
                ? expect.stringContaining('your reMarkable')
                : await page.locator('head meta[name="description"]').getAttribute('content')
            const card = route.startsWith('/blog/') ? '/posts/' + route.split('/').pop() + '-card.png' : image
            expect(meta, route).toMatchObject({
                'og:site_name': 'Weft',
                'og:type': route.startsWith('/blog/') ? 'article' : 'website',
                'og:url': canonical,
                'og:title': title,
                'og:description': description,
                'og:image': site + card,
                'og:image:type': 'image/png',
                'og:image:width': '1200',
                'og:image:height': '630',
                'og:image:alt': card !== image ? await page.locator('main article > img').getAttribute('alt') : 'Handwritten “weft” inside a blue selection rectangle with square handles, with the Weft Pearl icon at lower left.',
                'twitter:card': 'summary_large_image',
                'twitter:title': title,
                'twitter:description': description,
                'twitter:image': site + card,
                'twitter:image:alt': meta['og:image:alt'],
            })
        }
        expect(requested.filter(item => new URL(item).pathname === image)).toEqual([])
    } finally {
        await page.close()
    }
})

test('the published preview decodes as an opaque 1200 × 630 PNG', async ({ page }) => {
    const source = readFileSync('apps/web/artwork/weft-ink-pearl.svg', 'utf8')
    expect(source).toContain(readFileSync('apps/web/static/weft.svg', 'utf8'))
    const response = await page.goto(image)
    expect(response?.status()).toBe(200)
    expect(response?.headers()['content-type']).toMatch(/^image\/png\b/)
    const bytes = await response!.body()
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(bytes[25]).toBe(2) // Truecolour, without an alpha channel.
    const size = await page.locator('img').evaluate(async (el: HTMLImageElement) => {
        await el.decode()
        return [el.naturalWidth, el.naturalHeight]
    })
    expect(size).toEqual([1200, 630])
})
