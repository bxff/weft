import { expect, test } from '@playwright/test'

test('self-hosting links to the published PostgreSQL backup and recovery steps', async ({ page }) => {
    await page.goto('/docs/self-hosting')
    const guide = page.locator('.wf-docs-article')
    const backups = '/docs/self-hosting-operations#back-up-and-restore-the-relay'
    await expect(guide).not.toContainText('SQLite')
    await guide.getByRole('link', { name: 'backups and restore', exact: true }).click()
    await expect(page).toHaveURL(backups)
    await expect(guide.locator('#back-up-and-restore-the-relay')).toBeVisible()
    await expect(guide).not.toContainText('SQLite')
    await expect(guide.getByRole('img', { name: 'Rebuilding from changed blocks' })).toBeVisible()

    // Read the published, highlighted snippets so copy/paste mistakes surface here.
    const commands = (await guide.locator('pre code').allTextContents()).join('\n').replace(/[ \t]*\\\n[ \t]*/g, ' ')
    const verify = commands.indexOf('weft_backup verify')
    const seal = commands.indexOf('weft_compose stop cloud backup && weft_backup seal --offline')
    const restore = commands.indexOf('restore-backup.ts --offline --receipt "$RECEIPT_ID" --destination "$NEW_DIRECTORY"')
    expect(verify).toBeGreaterThan(0)
    expect(seal).toBeGreaterThan(verify)
    expect(restore).toBeGreaterThan(seal)
    expect(commands).toContain('git show "${commit}:scripts/selfhost-upgrade.sh"')
    expect(commands).not.toMatch(/--no-ledger|CLOUD_DB=|WEFT_SYNC_WINDOW_RESTORE|WEFT_BACKUP_INTERVAL_MIN|import-sqlite/)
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
