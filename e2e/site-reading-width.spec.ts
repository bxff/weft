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
        for (const paragraph of await page.locator('main p:not(#pricing article p)').all()) {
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

test('compact Docs contents expands in the reading flow and supports keyboard navigation', async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 800 })
    await page.goto('/docs')
    await page.evaluate(() => document.fonts.ready)
    const article = page.locator('.wf-docs-article')
    const top = (await article.boundingBox())!.y
    const browse = page.locator('summary').filter({ hasText: 'Contents' })
    const topics = page.getByRole('navigation', { name: 'Documentation' })
    await expect(topics).toBeHidden()
    await browse.press('Enter')
    await expect(topics.getByRole('link', { name: 'Getting started' })).toHaveAttribute('aria-current', 'page')
    expect((await article.boundingBox())!.y).toBeGreaterThan(top)
    await page.keyboard.press('Escape')
    await expect(topics).toBeHidden()
    await expect(browse).toBeFocused()
    expect((await article.boundingBox())!.y).toBe(top)
    await browse.press('Enter')
    await topics.getByRole('link', { name: 'Library and PDFs' }).press('Enter')
    await expect(page).toHaveURL(/\/docs\/library$/)
    await expect(topics).toBeHidden()
})


for (const width of [320, 790, 791, 1440]) {
    test(`planned pricing fits and follows reading order at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 })
        await page.goto('/')
        const pricing = page.getByRole('region', { name: 'Pricing' })
        const cards = pricing.getByRole('article')
        await expect(cards.getByRole('heading')).toHaveText(['Weft', 'Weft+', 'Enterprise'])
        await expect(pricing.getByText('The hosted beta is free today. Paid plans are planned.')).toBeVisible()
        await expect(pricing.getByRole('link', { name: 'Try the free beta' })).toHaveAttribute('href', '/install')
        await expect(cards.nth(1).getByRole('link')).toHaveCount(0)
        const first = (await cards.first().boundingBox())!
        const second = (await cards.nth(1).boundingBox())!
        if (width <= 790) {
            expect(second.x).toBe(first.x)
            expect(second.y).toBeGreaterThan(first.y)
            expect(second.y).toBeLessThan(first.y + first.height)
        } else {
            expect(second.width).toBeCloseTo(first.width, 0)
            expect(second.height).toBeCloseTo(first.height, 0)
            expect(second.x).toBeLessThan(first.x + first.width)
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    })
}
