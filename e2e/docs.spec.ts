import { expect, test } from '@playwright/test'

for (const width of [320, 1440]) {
    test(`the reader can find the Rust SDK and blog at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 })
        await page.goto('/docs')
        const docs = page.getByRole('navigation', { name: 'Documentation' })
        if (width === 320) await page.locator('.wf-docs-nav-trigger').press('Enter')
        await expect(docs.getByRole('heading')).toHaveText(['Users', 'Developers'])
        const groups = docs.locator('section')
        await expect(groups.first().getByRole('link')).toHaveText([
            'Getting started', 'Library and PDFs', 'Editing and sync', 'Paired sync', 'Connect an agent',
        ])
        await expect(groups.first().getByRole('link', { name: 'Connect an agent' })).toHaveAttribute('href', '/docs/mcp')
        await expect(groups.last().getByRole('link', { name: 'MCP reference' })).toHaveAttribute('href', '/docs/mcp-reference')
        await expect(groups.last().getByRole('link', { name: 'HTTP API' })).toHaveAttribute('href', '/docs/api')
        await groups.last().getByRole('link', { name: 'Rust SDK' }).press('Enter')
        await expect(page).toHaveURL(/\/docs\/rust$/)
        await expect(page).toHaveTitle('Rust SDK · weft')
        if (width === 320) await expect(docs).toBeHidden()
        else await expect(docs.getByRole('link', { name: 'Rust SDK' })).toHaveAttribute('aria-current', 'page')
        await expect(page.locator('main pre', { hasText: 'book.queue(batch)' }).locator('span.line')).not.toHaveCount(0)
        await expect(page.getByRole('heading', { name: 'API reference' })).toBeVisible()
        const first = page.locator('main tbody td').first()
        if (width === 320) {
            const next = page.locator('main tbody td').nth(1)
            expect((await first.boundingBox())!.x).toBe((await next.boundingBox())!.x)
            expect((await first.boundingBox())!.y).toBeLessThan((await next.boundingBox())!.y)
        }

        const header = page.getByRole('banner')
        await header.getByRole('link', { name: 'Blog' }).click()
        await expect(page).toHaveTitle('Blog · weft')
        await page.getByRole('link', { name: 'How we fuzzed Weft against xochitl' }).click()
        await expect(page).toHaveURL(/\/blog\/fuzzing-weft-against-xochitl$/)
        await expect(page).toHaveTitle('How we fuzzed Weft against xochitl · weft')
        await expect(page.locator('main time')).toHaveAttribute('datetime', '2026-12-20')
        await expect(page.locator('main .wf-figure svg')).toHaveCount(2)
        await page.getByRole('link', { name: '← Blog' }).click()
        await expect(page).toHaveURL(/\/blog$/)
        await page.getByRole('link', { name: 'One line too many' }).click()
        await expect(page).toHaveTitle('One line too many · weft')
        await expect(page.locator('main time')).toHaveAttribute('datetime', '2026-12-27')
        await expect(page.locator('main .wf-figure svg title')).toHaveText([
            'Deleting one line removes two', 'The stroke beside Z',
        ])
        await page.getByRole('link', { name: 'captures from the tablet' }).click()
        await expect(page).toHaveURL(/\/docs\/ink-parity#run-the-benchmark$/)
        const article = page.locator('main a[href="/blog/one-line-too-many"]')
        await expect(article).toHaveText('erasing one line of text')
        await article.click()
        await expect(page).toHaveURL(/\/blog\/one-line-too-many$/)
        await header.getByRole('link', { name: 'Docs' }).click()
        await expect(page).toHaveTitle('Getting started · weft')
    })
}

test('the prerendered articles resolve every docs and blog link without JavaScript', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ baseURL, javaScriptEnabled: false, viewport: { width: 320, height: 800 } })
    try {
        const routes = new Set(['/docs', '/blog'])
        const links = new Map<string, Set<string>>()
        const ids = new Map<string, Set<string>>()
        for (const route of routes) {
            expect((await page.goto(route))?.status(), route).toBe(200)
            await expect(page.locator('head title')).toHaveCount(1)
            await expect(page.locator('head meta[name="description"]')).toHaveCount(1)
            await expect(page.locator('main h1')).toHaveCount(1)
            const images = page.locator('main img')
            if (route.startsWith('/blog')) {
                const count = route === '/blog' ? await page.locator('main article').count() : 1
                await expect(images).toHaveCount(count)
                for (const image of await images.all()) {
                    await expect(image).toHaveAttribute('src', /^\/posts\/[a-z0-9-]+\.png$/)
                    await expect(image).toHaveJSProperty('naturalWidth', 1200)
                    await expect(image).toHaveJSProperty('naturalHeight', 420)
                }
            } else await expect(images).toHaveCount(0)
            await expect.poll(() => page.evaluate(() => document.fonts.status)).toBe('loaded')
            expect(await page.evaluate(() => document.documentElement.scrollWidth), route).toBe(320)
            const names = await page.locator('[id]').evaluateAll(nodes => nodes.map(node => node.id))
            ids.set(route, new Set(names))
            expect(ids.get(route)!.size, route).toBe(names.length)
            const paths = await page.locator('a[href]').evaluateAll(nodes =>
                nodes.map(node => new URL((node as HTMLAnchorElement).href))
                    .filter(url => url.origin === location.origin && /^\/(docs|blog)(\/|$)/.test(url.pathname))
                    .map(url => url.pathname + url.hash))
            links.set(route, new Set(paths))
            for (const path of paths) routes.add(path.split('#')[0]!)
        }
        for (const [from, targets] of links) for (const target of targets) {
            const [path, anchor] = target.split('#')
            if (anchor) expect(ids.get(path!)?.has(anchor), from + ' → ' + target).toBe(true)
        }
    } finally {
        await page.close()
    }
})

test('verified tablet setup requires GitHub CLI but not GitHub sign-in', async ({ page }) => {
    for (const route of ['/install#prepare', '/docs/tools#install-a-verified-tablet-release']) {
        await page.goto(route)
        const main = page.getByRole('main')
        await expect(main.getByRole('link', { name: 'GitHub CLI', exact: true })).toHaveAttribute('href', 'https://cli.github.com/')
        await expect(main.getByText('You don’t need to sign in to GitHub.', { exact: false })).toBeVisible()
        await expect(main).not.toContainText(/gh\s+auth\s+login/)
    }
})
