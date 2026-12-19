import { expect, test } from '@playwright/test'

test('self-hosting sends existing libraries through cutover before starting the relay', async ({ page }) => {
    await page.goto('/docs/self-hosting')
    const guide = page.locator('.wf-docs-article')
    const migration = '/docs/self-hosting-operations#move-an-existing-sqlite-library'
    const link = guide.locator('a[href="' + migration + '"]')
    await expect(link).toBeVisible()
    expect(await link.evaluate(node => node.getBoundingClientRect().top)).toBeLessThan(
        (await guide.locator('pre').first().boundingBox())!.y,
    )
    await link.click()
    await expect(page).toHaveURL(migration)
    await expect(guide.locator('#move-an-existing-sqlite-library')).toBeVisible()
    await expect(guide.getByRole('img', { name: 'Rebuilding from changed blocks' })).toBeVisible()

    // Read the published, highlighted snippets so copy/paste mistakes surface here.
    const commands = (await guide.locator('pre code').allTextContents()).join('\n').replace(/[ \t]*\\\n[ \t]*/g, ' ')
    let after = 0
    for (const step of [
        'up -d --wait postgres',
        'WEFT_SQLITE_PRIMARY=/legacy/weft.db',
        'WEFT_SQLITE_ROLLBACK=/rollback/weft.db',
        'WEFT_SQLITE_OWNERS=1',
        'src/import-sqlite.ts',
        'weft_backup seed',
        'weft_compose up -d cloud',
    ]) {
        const position = commands.indexOf(step)
        expect(position, step).toBeGreaterThan(after)
        after = position
    }
    expect(commands).toContain('weft_backup seed && weft_compose up -d cloud')
    expect(commands).toContain('weft_backup verify')
    expect(commands).toContain('weft_compose stop cloud backup && weft_backup seal --offline')
    expect(commands).toContain('restore-backup.ts --offline --receipt "$RECEIPT_ID" --destination "$NEW_DIRECTORY"')
    expect(commands).toContain('git show "${commit}:scripts/selfhost-upgrade.sh"')
    expect(commands).not.toMatch(/--no-ledger|CLOUD_DB=|WEFT_SYNC_WINDOW_RESTORE|WEFT_BACKUP_INTERVAL_MIN/)
})

test('self-hosting commands scroll inside the guide on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    for (const path of ['/docs/self-hosting', '/docs/self-hosting-operations']) {
        await page.goto(path)
        const article = page.locator('.wf-docs-article')
        await expect(article.locator('pre').first()).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
        expect(await article.evaluate(node => Array.from(node.querySelectorAll('a[href^="#"]'))
            .map(link => link.getAttribute('href')!.slice(1))
            .filter(id => !document.getElementById(id)))).toEqual([])
    }
})
