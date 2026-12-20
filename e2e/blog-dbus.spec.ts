import { expect, test } from '@playwright/test'

test.use({ javaScriptEnabled: false })

for (const width of [320, 1440]) {
    test(`the D-Bus wire example is readable from the blog at ${width}px`, async ({ page }) => {
        const title = 'How reMarkable sync works over D-Bus'
        const path = '/blog/how-weft-talks-to-xochitl'
        await page.setViewportSize({ width, height: 800 })
        await page.goto('/blog')
        const link = page.getByRole('link', { name: title, exact: true })
        await expect(link).toHaveAttribute('href', path)
        await link.click()

        const article = page.locator('main article')
        await expect(page).toHaveTitle(`${title} · weft`)
        await expect(article.getByRole('heading', { level: 1 })).toHaveText(title)
        await expect(article.locator('time')).toHaveAttribute('datetime', '2026-12-20')
        const signal = article.locator('pre', { hasText: 'documentFinished' })
        await expect(signal).toContainText('(ay)(aay)(aay)')
        await expect(signal).toContainText('bytes(D + "/" + P + ".rm")')
        await expect(signal).toContainText('bytes(D + ".metadata")')
        await expect(signal).toContainText('deleted ([],)')
        const drawing = article.getByRole('img', {
            name: 'Two paths in a(ay) and (aay)',
        })
        await expect(drawing).toBeVisible()
        await expect(drawing).toHaveAccessibleDescription(/each path gets its own pair of parentheses/)
        await page.evaluate(() => document.fonts.ready)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
        const bounds = await drawing.boundingBox()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
    })
}
