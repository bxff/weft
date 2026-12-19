import { tabletFixture } from './v3'
import { expect } from '@playwright/test'
import { button, createLibrary, test } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

test('cached tablet covers render together even while all three relay reads are stalled', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await tablet('covers')

    const images = page.locator('.wf-library-cover img')
    const ready = () => images.evaluateAll(nodes => nodes.filter(n => (n as HTMLImageElement).naturalWidth > 0).length)
    // Start with the last card several screens away. No scroll should
    // be necessary to warm the browser cache, even beyond the lookahead.
    await page.setViewportSize({ width: 360, height: 520 })
    await page.addInitScript(() => {
        window.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style')
            style.textContent = '@media (max-width: 360px) { .wf-library-grid { grid-template-columns: 1fr; row-gap: 500px } }'
            document.head.append(style)
        })
    })
    await page.goto('/library')
    await expect(images).toHaveCount(4)
    expect((await images.last().locator('..').boundingBox())!.y).toBeGreaterThan(1600)
    await expect.poll(ready).toBe(4)
    // Returning to recently visible cards reuses their decoded images.
    const sources = () => images.evaluateAll(nodes => nodes.map(n => n.getAttribute('src')))
    const first = await sources()
    await expect(images.last()).not.toBeInViewport()
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await expect(images.first()).not.toBeInViewport()
    await expect(images.last()).toBeInViewport()
    expect(await sources()).toEqual(first)
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(images.first()).toBeInViewport()
    expect(await sources()).toEqual(first)

    await page.getByRole('link', { name: 'Settings' }).click()
    await expect(images).toHaveCount(0)
    expect(await page.evaluate(url => fetch(url).then(() => true, () => false), first[0]!)).toBe(false)

    await page.setViewportSize({ width: 1280, height: 720 })
    let running = 0
    let release!: () => void
    const resume = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/encrypted/v3/*/cover', async route => {
        running++
        await resume
        await route.continue()
    })
    try {
        await page.goto('/library')
        await expect.poll(() => running).toBe(3)
        await expect.poll(ready).toBe(4)
    } finally { release() }
})

for (const response of [200, 204, 404]) {
    test('a delayed ' + response + ' after waking cannot replace the newer cover installed in another tab',
        async ({ page, context, baseURL }) => {
            await createLibrary(page)
            const tablet = await tabletFixture(page, baseURL!)
            const scope = await tablet('one-cover')
            const endpoint = baseURL + '/api/encrypted/v3/' + scope + '/cover'
            const peer = await context.newPage()
            const width = (tab: typeof page) => tab.locator('.wf-library-cover img')
                .evaluate(node => (node as HTMLImageElement).naturalWidth)
            for (const tab of [page, peer]) {
                await tab.goto('/library')
                await expect.poll(() => width(tab)).toBe(58)
            }
            // A replacement gets new authenticated ciphertext even if the
            // tablet redraws the identical bitmap.
            if (response === 200) await tablet('redraw-cover')
            let release!: () => void
            const hold = new Promise<void>(resolve => { release = resolve })
            let status: number | undefined
            await page.route(endpoint, async route => {
                const stale = await route.fetch()
                status = response === 404 ? 404 : stale.status()
                await hold
                if (response === 404) await route.fulfill({ status: 404 })
                else await route.fulfill({ response: stale })
            }, { times: 1 })
            const wake = (tab: typeof page) => tab.evaluate(() => window.dispatchEvent(new Event('pageshow')))
            try {
                await wake(page)
                await expect.poll(() => status).toBe(response)
                await tablet('replace-cover')
                await wake(peer)
                await expect.poll(() => width(peer)).toBe(192)
                expect(await width(page)).toBe(58)
            } finally { release() }
            await expect.poll(() => width(page)).toBe(192)
            await peer.close()
        })
}
