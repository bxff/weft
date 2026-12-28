import { createHash } from 'node:crypto'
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

for (const allowed of [true, false]) {
    test('Mac launch command with clipboard permission ' + allowed, async ({ page }) => {
        await page.addInitScript((allowed) => {
            Object.defineProperty(navigator, 'clipboard', { value: {
                writeText: async (text: string) => {
                    if (!allowed) throw new DOMException('Denied', 'NotAllowedError')
                    document.body.dataset.copied = text
                },
            } })
        }, allowed)
        await page.goto('/#mac')
        const mac = page.locator('#mac')
        const command = 'curl -fsSL https://weft.page/mac.sh | sh'
        await expect(mac.locator('code')).toHaveText(command)
        await mac.getByRole('button', { name: 'Copy Mac launch command' }).press('Enter')
        if (allowed) {
            await expect(mac.getByRole('status')).toHaveText('Copied', { useInnerText: true })
            await expect(page.locator('body')).toHaveAttribute('data-copied', command)
        } else {
            await expect(mac.getByRole('status')).toHaveText('Press ⌘C to copy', { useInnerText: true })
            expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(command)
        }
    })
}

test('the Mac preview opens the setup guide without requiring sign-in', async ({ page, request }) => {
    await page.goto('/#mac')
    const mac = page.getByRole('region', { name: 'Try Weft on macOS without installing anything on your tablet' })
    await expect(mac).toBeInViewport()
    await expect(mac).toContainText('Run in Terminal. Next time, type try-weft.')
    await expect(mac.getByRole('button')).toHaveCount(1)
    await expect(mac).toContainText('No Weft account or Developer Mode required')
    await expect(mac).not.toContainText(/\btrial\b/i)
    await expect(mac).toContainText('Open notebooks and PDFs from the reMarkable desktop app')
    await expect(mac).toContainText('The editor runs on your Mac and never uploads your files or drafts to Weft')
    await expect(mac).toContainText('Send pages back manually through reMarkable')
    await expect(mac).toContainText('Weft on your tablet syncs encrypted edits automatically')
    const installer = await request.get('/mac.sh')
    expect(installer.ok()).toBe(true)
    const script = await installer.text()
    expect(script).toMatch(/^#!\/bin\/sh/)
    expect(script).not.toMatch(/Xcode|xcrun|swiftc|Applications|localhost:5280|Try Weft\.app/)
    expect(script).toContain('https://weft.page')
    const digest = script.match(/archive='([0-9a-f]{64})'/)?.[1]
    expect(digest).toBeTruthy()
    const download = await request.get('/weft-mac-' + digest + '.zip')
    expect(download.ok()).toBeTruthy()
    expect(createHash('sha256').update(await download.body()).digest('hex')).toBe(digest)
    await mac.getByRole('link', { name: 'Read the macOS guide' }).press('Enter')
    await expect(page).toHaveURL(/\/docs\/mac$/)
    await expect(page.getByRole('heading', { name: 'Open your first notebook' })).toBeVisible()
    await expect(page.locator('main pre code').first()).toHaveText('curl -fsSL https://weft.page/mac.sh | sh')
    const guide = page.locator('main')
    await expect(guide).toContainText('without signing in to Weft')
    await expect(guide.getByRole('link', { name: 'install Weft on your tablet' })).toHaveAttribute('href', '/docs#connect-your-tablet')
    await expect(guide).toContainText('Version history, branches and sharing are only available in full Weft')
    await expect(guide).toContainText('Send page updates the drawing on the same page on your Mac')
    await expect(guide).toContainText('Settings → Cloud → Check sync')
    await expect(guide).toContainText('reMarkable Cloud using your existing reMarkable account')
    await expect(guide).toContainText('127.0.0.1')
    await expect(guide).toContainText('Control+C')
    await expect(guide).toContainText('open a new Terminal tab and type try-weft')
    await expect(guide).toContainText('It never uploads your notebooks, PDFs or drafts to Weft')
    await expect(guide).not.toContainText(/\btrial\b/i)
    await expect(guide).toContainText('End-to-end encrypted notebooks and edits')
    await expect(guide).toContainText('Shared history, restore and branches')
    await expect(guide).not.toContainText('Xcode')
    await expect(page.getByRole('heading', { name: 'Send a page back to your tablet' })).toBeVisible()
    await page.getByRole('link', { name: 'build from source or run in read-only mode' }).click()
    await expect(page.getByRole('link', { name: 'download the source' }))
        .toHaveAttribute('href', 'https://github.com/bxff/weft/archive/refs/heads/main.zip')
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
            const preview = mac.getByRole('link', { name: 'Read the macOS guide' })
            await preview.scrollIntoViewIfNeeded()
            await expect(preview).toBeInViewport()
            const shot = mac.getByRole('img', { name: /Weft in Safari/ })
            await expect.poll(() => shot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
            await expect.poll(() => mac.locator('img[alt=""]').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1024)
            await page.evaluate(() => document.fonts.ready)
            const { clipped, gutterDifference } = await shot.evaluate(img => {
                const stage = img.parentElement!
                const frame = stage.getBoundingClientRect()
                const bounds = img.getBoundingClientRect()
                const source = stage.querySelector('img[alt=""]')!.parentElement!
                const icon = source.getBoundingClientRect()
                // Keep Safari, the library controls and the notebook names visible.
                const clipped = bounds.width >= frame.width * 0.85 &&
                    stage.querySelectorAll('svg[aria-hidden="true"] path').length === 5 && getComputedStyle(source).transform !== 'none' &&
                    icon.width > frame.width * 0.2 && icon.top > bounds.top + bounds.height * 0.27 &&
                    getComputedStyle(source).overflow === 'hidden' &&
                    icon.left > bounds.left + bounds.width * 0.7 && icon.left < bounds.right &&
                    icon.right > bounds.right && icon.right < frame.right && icon.bottom < frame.bottom &&
                    bounds.top > frame.top && bounds.bottom > frame.bottom &&
                    bounds.left >= frame.left && bounds.right <= frame.right &&
                    getComputedStyle(stage).overflow === 'hidden'
                const gutterDifference = (bounds.left - frame.left) - (frame.right - bounds.right)
                return { clipped, gutterDifference }
            })
            expect(clipped).toBe(true)
            if (width < 800) expect(Math.abs(gutterDifference)).toBeLessThan(1)
            expect(await mac.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
            const demo = page.getByRole('link', { name: 'Demo →', exact: true })
            await expect(demo).toBeVisible()
            await expect(demo).toHaveAttribute('href', 'https://youtu.be/hZe5F_M9wms')
            await expect(demo.and(page.locator('a[href="/docs"] + a.wf-link'))).toHaveCount(1)
        })
    })
}
