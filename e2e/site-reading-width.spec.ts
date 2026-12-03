import { expect, test } from '@playwright/test'

for (const width of [320, 390, 900, 1100, 1440]) {
    test(`homepage copy and artwork share their left and right edges at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 })
        await page.goto('/')
        const hero = page.locator('main img').first()
        await expect(hero).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        const artwork = (await hero.boundingBox())!
        expect(artwork.width).toBeCloseTo(Math.min(width, 1280) - 32, 0)
        expect(artwork.x).toBeCloseTo((width - artwork.width) / 2, 0)
        for (const paragraph of await page.locator('main p').all()) {
            const copy = (await paragraph.boundingBox())!
            expect(copy.x).toBeCloseTo(artwork.x, 0)
            expect(copy.width).toBeCloseTo(artwork.width, 0)
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    })
}

for (const width of [390, 900, 1100, 1440]) {
    test(`docs and legal pages share a reading column at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 })
        let reference: number | undefined
        for (const url of ['/docs', '/privacy', '/terms']) {
            expect((await page.goto(url))?.status(), url).toBe(200)
            const article = page.locator('.wf-docs-article')
            await expect(article).toBeVisible()
            await page.evaluate(() => document.fonts.ready)
            const articleWidth = (await article.boundingBox())!.width
            reference ??= articleWidth
            expect(articleWidth).toBeCloseTo(reference, 0)
        }
    })
}

test('the light site, account screens and docs remain readable on a narrow phone in dark OS mode', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 740 })
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await page.addInitScript(origin => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-dev-user', 'e2e')
        localStorage.setItem('weft-clerk-pk', '')
    }, baseURL!)
    for (const path of ['/', '/docs', '/privacy', '/terms', '/install', '/settings', '/settings/keys', '/library']) {
        await page.goto(path)
        await page.evaluate(() => document.fonts.ready)
        if (path === '/settings/keys') {
            await expect(page.getByTestId('key-label')).toBeVisible()
            for (const id of ['key-label', 'key-create', 'pair-button']) {
                expect((await page.getByTestId(id).boundingBox())!.height, id).toBeGreaterThanOrEqual(44)
            }
        }
        await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(247, 247, 243)')
        await expect(page.locator('html')).toHaveCSS('color-scheme', 'light')
        expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(320)
    }
})
