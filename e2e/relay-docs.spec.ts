import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { home } from './home'

test.beforeEach(home)

test('the published range request selects the late save in the Rust transport example', async ({ page }) => {
    const fixture = JSON.parse(readFileSync('apps/cloud/test/pack-v3.json', 'utf8'))
    await page.goto('/docs/sync')
    const guide = page.getByRole('main')
    await guide.getByRole('link', { name: 'how to read a signed save' }).click()
    await expect(page).toHaveURL(/\/docs\/relay#ask-for-save-2$/)
    await expect(guide.locator('#ask-for-save-2')).toBeInViewport()

    const examples = await guide.locator('pre').allTextContents()
    const prefix = '/api/encrypted/v3/' + fixture.scope
    expect(examples).toContain('GET ' + prefix + '/inventory HTTP/1.1')
    const post = examples.find(text => text.startsWith('POST ' + prefix + '/read HTTP/1.1'))!
    const { want } = JSON.parse(post.split('\n\n')[1]!)
    const late = fixture.saves[3]
    expect(want).toEqual([{ writer: late.writer, ranges: [[late.seq, late.seq]] }])

    const saves = fixture.saves.filter((s: { writer: string }) => s.writer === late.writer)
    const prior = saves.find((s: { seq: number }) => s.seq === late.seq - 1)
    expect(examples).toContain('substring(bodies FROM ' + (Buffer.from(prior.body, 'base64').length + 1)
        + ' FOR ' + Buffer.from(late.body, 'base64').length + ')')
    await guide.getByRole('link', { name: 'database backup' }).click()
    await expect(guide.locator('#back-up-and-restore-the-relay')).toBeInViewport()
    await expect(guide.getByText('weft_backup verify-wal', { exact: true }).first()).toBeVisible()
})

for (const width of [320, 1440]) {
    test('relay reference is navigable and readable at ' + width + 'px', async ({ page }) => {
        await page.setViewportSize({ width, height: 820 })
        await page.goto('/docs/api')
        const guide = page.getByRole('main')
        await expect(guide.getByRole('link', { name: 'relay protocol' })).toHaveAttribute('href', '/docs/relay')
        if (width === 320) await page.locator('summary').filter({ hasText: 'Contents' }).click()
        await page.getByRole('navigation', { name: 'Documentation' }).getByRole('link', { name: 'Relay protocol' }).click()
        await expect(guide.getByRole('heading', { name: 'Relay protocol', level: 1 })).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        await expect(guide.locator('table').getByText('pack_runs')).toBeVisible()
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
        expect(await guide.locator('pre, td').evaluateAll(blocks =>
            blocks.filter(block => block.scrollWidth > block.clientWidth + 1).map(block => block.textContent)
        )).toEqual([])
    })
}
