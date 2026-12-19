import { tabletFixture } from './v3'
import { expect } from '@playwright/test'
import { button, canvas, createLibrary, test } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

test('search native tags and typed text without sending the query or opening a notebook', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    const pagePath = await tablet('search')
    await page.setViewportSize({ width: 360, height: 800 })
    await page.goto('/library')
    await button(page, 'Search library').click()
    const box = page.getByRole('searchbox')
    const results = page.getByRole('list', { name: 'Search results' })
    const sent: string[] = []
    page.on('request', request => sent.push(request.url(), request.postData() ?? ''))
    await box.fill('PLANS trip')
    await expect(results.getByRole('link', { name: 'Trip plans' })).toBeVisible()
    await expect(results.getByText('Course notes')).toBeVisible()
    await button(page, 'Search synced files').click()
    await expect(page.getByText('1 of 1 synced files indexed', { exact: false })).toBeVisible()
    // Rechecking an unchanged inventory must not replay the whole journal.
    expect(sent.join(' ')).not.toMatch(/plans trip/i)
    sent.length = 0
    await button(page, 'Search synced files').click()
    await expect(button(page, 'Search synced files')).toBeVisible()
    expect(sent.some(value => value.endsWith('/api/encrypted/v3/changes'))).toBe(true)
    expect(sent.some(value => value.endsWith('/read'))).toBe(false)
    await box.fill('tRaVeL plans')
    await expect(results.getByRole('link', { name: 'Trip plans' })).toBeVisible()
    await box.fill('caribbean')
    const link = results.getByRole('link', { name: 'Trip plans, page 2' })
    await expect(link).toHaveAttribute('href', new RegExp('/app/' + pagePath + '$'))
    await expect(page.getByRole('option', { name: 'Retired' })).toHaveCount(0)
    await box.clear()
    await page.getByLabel('Filter by tag').selectOption({ label: 'Exam review' })
    await expect(link).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
    expect(sent.join(' ')).not.toMatch(/caribbean|travel plans|exam review/i)
    await link.click()
    await expect(canvas(page)).toBeVisible()
    await expect(page).toHaveURL(new RegExp('/app/' + pagePath + '$'))
    await page.goBack()
    await expect(link).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
    await expect(page.getByLabel('Filter by tag')).toHaveValue('exam review')
    await box.focus()
    await page.keyboard.press('Escape')
    await expect(box).toHaveCount(0)
    await page.context().setOffline(true)
    await button(page, 'Search library').click()
    await box.fill('sailing')
    await expect(link).toBeVisible()
    await expect(button(page, 'Search synced files')).toHaveCount(0)

    // A tablet can remove a tag without renaming the notebook or changing
    // its listing revision. Refresh must check the book's own history.
    await tablet('untag')
    await box.fill('Exam review')
    await expect(link).toBeVisible()
    await page.context().setOffline(false)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const sizes = '**/api/encrypted/v3/*/sizes'
    await page.route(sizes, async route => {
        await gate
        await route.continue().catch(() => {})
    })
    try {
        await button(page, 'Search synced files').click()
        await expect(link).toHaveCount(0)
        await button(page, 'Stop').click()
        await expect(button(page, 'Resume local search')).toBeVisible()
        await expect(link).toHaveCount(0)
    } finally { release(); await page.unroute(sizes) }
    await button(page, 'Search synced files').click()
    await expect(link).toHaveCount(0)
    await expect(page.getByText('No matches.', { exact: true })).toBeVisible()
    await box.fill('sailing')
    await expect(link).toBeVisible()
})
