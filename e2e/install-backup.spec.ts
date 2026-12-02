import { expect, test } from '@playwright/test'

test('reset directions require both a prepared command and a backup acknowledgement', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('weft-dev-user', 'backup-flow-fixture'))
    await page.route('**/api/pair', route => route.fulfill({ json: { token: 'chd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }))
    const deviceRequests: string[] = []
    await page.route('http://10.11.99.1/**', route => {
        deviceRequests.push(route.request().url())
        return route.abort()
    })
    await page.goto('/install')
    const backup = page.getByRole('region', { name: '2. Back up your notebooks over USB.' })
    const yes = backup.getByRole('radio', { name: 'Yes (recommended)' })
    const no = backup.getByRole('radio', { name: 'No', exact: true })
    const reset = page.getByText('3. Enable Developer Mode on Paper Pro.')
    const verified = backup.getByRole('checkbox', { name: 'I’ve reviewed the backup coverage and protected the files I need.' })
    const skipped = backup.getByRole('checkbox', { name: 'I have a backup I can restore, or my tablet is empty.' })

    await expect(yes).toBeChecked()
    await expect(reset).toHaveCount(0)
    await expect(page.locator('[data-setup-preview="developer"], [data-setup-preview="restore"]')).toHaveCount(0)
    await expect(page.locator('[data-setup-preview="usb"]')).toBeVisible()
    await expect(backup.getByText('factory-resets the tablet')).toBeVisible()
    await expect(backup.getByText('bun apps/cli/src/desktop.ts', { exact: true })).toBeVisible()
    await expect(backup.getByText('bun apps/cli/src/cli.ts backup --dry-run --output "$HOME/reMarkable backup"')).toBeVisible()
    await expect(backup.getByText('bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"')).toBeVisible()
    await expect(backup.getByText('This website can’t see its free space', { exact: false })).toBeVisible()
    await expect(backup.getByRole('link', { name: 'turn on the stock USB web interface' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files',
    )
    await expect(backup.getByRole('link', { name: 'http://10.11.99.1' })).toHaveAttribute('href', 'http://10.11.99.1')
    await expect(backup.getByText('.rmdoc', { exact: true })).toBeVisible()
    await expect(backup.getByText('100 MB per file')).toBeVisible()
    await expect(page.getByText('Settings › General › Help › About › Copyrights and Licenses')).toBeVisible()
    await expect(backup.getByRole('link', { name: '50-day sync window' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription',
    )

    await verified.check()
    await expect(reset).toHaveCount(0)
    await page.getByRole('button', { name: 'Generate my token' }).click()
    await expect(reset).toBeVisible()
    await expect(page.locator('[data-setup-preview]')).toHaveCount(8)
    await expect(page.getByRole('heading', { name: '4. Restore and check your notebooks.' })).toBeVisible()
    await expect(page.locator('[data-setup-preview="restore"]')).toContainText('Field notes.rmdoc')
    await expect(page.locator('[data-setup-preview="ssh"]')).toContainText('••••••••')
    await page.setViewportSize({ width: 320, height: 720 })
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    await no.check()
    await expect(skipped).not.toBeChecked()
    await expect(reset).toHaveCount(0)
    await expect(backup.getByText('Resetting will erase its local files.', { exact: false })).toBeVisible()
    await skipped.check()
    await expect(reset).toBeVisible()
    await yes.check()
    await expect(verified).not.toBeChecked()
    await expect(reset).toHaveCount(0)
    await verified.check()

    await page.reload()
    await expect(yes).toBeChecked()
    await expect(verified).not.toBeChecked()
    await expect(reset).toHaveCount(0)
    expect(deviceRequests).toEqual([])
})

test('a pairing token is available before acknowledging the backup', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('weft-dev-user', 'backup-flow-fixture'))
    await page.route('**/api/pair', route => route.fulfill({ json: { token: 'chd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } }))

    await page.goto('/install')
    const reset = page.getByText('3. Enable Developer Mode on Paper Pro.')
    await expect(reset).toHaveCount(0)
    await page.getByRole('button', { name: 'Generate my token' }).click()
    await expect(page.locator('.installer-cmd')).toContainText('chd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    await expect(reset).toHaveCount(0)
})
