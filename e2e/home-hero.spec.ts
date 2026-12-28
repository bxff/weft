import { expect, test } from '@playwright/test'
import { home } from './home'

test.beforeEach(home)

test.use({ serviceWorkers: 'block' })

test('the MCP example respects reduced motion and links to every published tool', async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/')
    const feature = page.locator('#mcp')
    await feature.scrollIntoViewIfNeeded()
    const video = feature.locator('video')
    await expect(video).toHaveJSProperty('paused', true)
    await expect(video).toHaveJSProperty('loop', true)
    await expect(feature).toContainText('It can do the same from the command line with weft tool.')
    await expect(feature).toContainText('computer use on a reMarkable')
    await feature.getByRole('button', { name: 'Play drawing' }).click()
    await expect(video).toHaveJSProperty('paused', false)
    await expect(video).toHaveJSProperty('muted', true)
    await feature.getByRole('button', { name: 'Pause drawing' }).click()
    await expect(video).toHaveJSProperty('paused', true)
    await feature.getByRole('button', { name: /Replay the drawing/ }).click()
    await expect(video).toHaveJSProperty('paused', false)
    const guide = feature.getByRole('link')
    await expect(guide).toHaveCount(1)
    await expect(guide).toHaveAccessibleName(/Set up MCP or the CLI/)
    await guide.click()
    await expect(page).toHaveURL(/\/docs\/mcp$/)
    const tools: { name: string }[] = await (await request.get('/mcp/tools.json')).json()
    const listed = page.locator('main tbody td:first-child a')
    await expect(listed).toHaveCount(tools.length)
    expect((await listed.allTextContents()).sort()).toEqual(tools.map(t => t.name).sort())
    await listed.filter({ hasText: 'preview_ops' }).click()
    await expect(page).toHaveURL(/\/docs\/mcp-reference#preview-and-save$/)
})

test('the Mac preview opens the setup guide without requiring sign-in', async ({ page }) => {
    await page.goto('/#mac')
    const mac = page.getByRole('region', { name: 'Try Weft without Developer Mode' })
    await expect(mac).toBeInViewport()
    await expect(mac).toContainText('macOS preview')
    await expect(mac).toContainText('syncs both ways, but it isn’t live')
    await expect(mac).toContainText('nothing to install on your tablet')
    await expect(mac).toContainText('reMarkable desktop app')
    await expect(mac).not.toContainText('weft mac')
    await mac.getByRole('link', { name: 'Try Weft on Mac' }).press('Enter')
    await expect(page).toHaveURL(/\/docs\/mac$/)
    await expect(page.getByRole('heading', { name: 'Start the Mac preview' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Send a drawing to your tablet' })).toBeVisible()
})

for (const [width, height, dpr] of [
    [320, 700, 3],
    [390, 844, 2],
    [639, 900, 2],
    [640, 900, 2],
    [900, 900, 2],
    [1440, 900, 1],
    [1440, 900, 2],
    [1440, 900, 3],
] as const) {
    test.describe(`homepage artwork at ${width}px, ${dpr}x`, () => {
        test.use({ viewport: { width, height }, deviceScaleFactor: dpr })

        test('loads one unstacked static image and keeps the main actions', async ({ page }) => {
            const images: string[] = []
            page.on('request', (request) => {
                const path = new URL(request.url()).pathname
                if (path.startsWith('/hero/')) images.push(path)
            })
            await page.goto('/')
            const image = page.getByRole('img', { name: 'The same annotated notebook page on a reMarkable tablet and in the Weft browser editor.' })
            await expect(image).toBeVisible()
            await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)

            expect(images).toHaveLength(1)
            expect(images[0]).toContain('/hero/weft-wide-')
            const rect = await image.boundingBox()
            expect(rect).not.toBeNull()
            expect(rect!.x).toBeGreaterThanOrEqual(0)
            expect(rect!.x + rect!.width).toBeLessThanOrEqual(width + 1)
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1)
            const assetWidth = Number(images[0].match(/-(\d+)\./)?.[1])
            expect(assetWidth).toBeGreaterThanOrEqual(rect!.width * dpr * 0.95)
            expect(rect!.width / rect!.height).toBeCloseTo(1200 / 528, 2)
            await expect(page.getByRole('link', { name: 'Read the docs' })).toBeVisible()
            const mac = page.locator('#mac')
            await expect(page.locator('main section').first()).toHaveAttribute('id', 'mac')
            const preview = mac.getByRole('link', { name: 'Try Weft on Mac' })
            await preview.scrollIntoViewIfNeeded()
            await expect(preview).toBeInViewport()
            const shot = mac.getByRole('img', { name: /Weft in Safari/ })
            await expect.poll(() => shot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
            await expect.poll(() => mac.locator('img[alt=""]').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(256)
            const clipped = await shot.evaluate(img => {
                const stage = img.parentElement!
                const frame = stage.getBoundingClientRect()
                const bounds = img.getBoundingClientRect()
                const icon = stage.querySelector('img[alt=""]')!.getBoundingClientRect()
                const arrow = stage.querySelector('svg')!.getBoundingClientRect()
                // The arrow ends at y=115. The first folder in Safari is 46% down the still.
                const tip = arrow.top + arrow.height * 115 / 140
                const firstRow = bounds.top + bounds.height * 0.46
                return icon.width > 0 && icon.bottom < arrow.top && arrow.width > 0 &&
                    Math.abs(tip - firstRow) < bounds.height * 0.04 &&
                    Math.max(icon.right, arrow.right) < bounds.left &&
                    bounds.top > frame.top && bounds.bottom > frame.bottom &&
                    bounds.left >= frame.left && bounds.right <= frame.right &&
                    getComputedStyle(stage).overflow === 'hidden'
            })
            expect(clipped).toBe(true)
            const demo = page.getByRole('link', { name: 'Demo →', exact: true })
            await expect(demo).toBeVisible()
            await expect(demo).toHaveAttribute('href', 'https://youtu.be/hZe5F_M9wms')
            await expect(demo.and(page.locator('a[href="/docs"] + a.wf-link'))).toHaveCount(1)
        })
    })
}
