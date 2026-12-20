import { expect, type Page } from '@playwright/test'
import { home } from './home'
import { createItem, createLibrary, openNotebook, test } from './notebook'

test.use({ viewport: { width: 390, height: 664 }, serviceWorkers: 'block' })

// Playwright can't run an installed iPhone app. Exercise the shipped CSS by
// substituting just the two platform predicates, keeping the width gate intact.
async function standalone(page: Page) {
    await page.route('**/*.css', async route => {
        const response = await route.fetch()
        const body = (await response.text())
            // The editor also uses touch-callout as a declaration on every child.
            .replace(/@supports\s*\(-webkit-touch-callout:\s*none\)(?=\s*\{\s*@media\s*\(display-mode:\s*standalone)/g,
                '@supports (position: sticky)')
            .replace(/display-mode:\s*standalone/g, 'display-mode: browser')
        await route.fulfill({ response, body })
    })
}

async function checkHeader(page: Page) {
    const header = page.locator('.wf-topbar')
    await expect(header).toHaveCSS('position', 'sticky')
    await expect(header).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await page.evaluate(() => window.scrollTo(0, 200))
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width)
    const box = (await header.boundingBox())!
    const logo = (await header.locator('img').boundingBox())!
    expect([box.x, box.y, box.width]).toEqual([0, 0, page.viewportSize()!.width])
    expect(logo.y).toBeGreaterThanOrEqual(16)
    expect(box.height - logo.y - logo.height).toBeCloseTo(logo.y, 0)
}

test('installed navigation covers public pages without hiding Setup or Docs targets', async ({ page }) => {
    await home({ page })
    await page.goto('/')
    await expect(page.locator('.wf-topbar')).toHaveCSS('position', 'static')
    await standalone(page)
    await page.setViewportSize({ width: 320, height: 664 })
    for (const path of ['/', '/blog', '/blog/fuzzing-weft-against-xochitl', '/docs', '/docs/api', '/docs/rust',
        '/docs/self-hosting', '/docs/self-hosting-operations',
        '/privacy', '/terms', '/login', '/install']) {
        await page.goto(path)
        await checkHeader(page)
    }
    for (const [name, target] of [
        ['Go to step 5', '#connect'],
        ['Build the tablet companion', '#build-the-tablet-companion'],
    ]) {
        await page.getByRole('link', { name, exact: true }).click()
        await expect(page.locator(target)).toBeInViewport({ ratio: 1 })
        const header = (await page.locator('.wf-topbar').boundingBox())!
        expect((await page.locator(target).boundingBox())!.y).toBeGreaterThanOrEqual(header.height)
    }
    await page.setViewportSize({ width: 1200, height: 800 })
    await expect(page.locator('.wf-topbar')).toHaveCSS('position', 'static')
})

test('installed navigation stays on Library and Settings but not the notebook canvas', async ({ page }) => {
    await standalone(page)
    await createLibrary(page)
    await createItem(page, 'Sample')
    await checkHeader(page)
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Your tablet' })).toBeVisible()
    await checkHeader(page)
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
    await page.getByRole('link', { name: 'Library', exact: true }).click()
    await openNotebook(page, 'Sample')
    await expect(page.locator('.tl-container')).toHaveCSS('position', 'relative')
    await expect(page.locator('.wf-topbar')).toHaveCount(0)
    await expect(page.locator('.wf-notebook-header')).toHaveCSS('position', 'fixed')
})
