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
    const backup = page.getByRole('region', { name: '2. Back up your notebooks over USB' })
    const yes = backup.getByRole('radio', { name: 'Yes (recommended)' })
    const no = backup.getByRole('radio', { name: 'No', exact: true })
    const reset = page.getByRole('heading', { name: '3. Enable Developer mode on Paper Pro' })
    const restore = page.getByRole('heading', { name: '4. Restore and check your notebooks' })
    const verified = backup.getByRole('checkbox', { name: 'I’ve reviewed the backup coverage and protected the files I need.' })
    const skipped = backup.getByRole('checkbox', { name: 'I have a backup I can restore, or my tablet is empty.' })

    await expect(yes).toBeChecked()
    await expect(reset).toHaveCount(0)
    await expect(restore).toHaveCount(0)
    await expect(backup.getByText('factory-resets the tablet')).toBeVisible()
    await backup.getByText('Back up multiple notebooks from Terminal').click()
    await expect(backup.getByText('bun apps/cli/src/cli.ts backup --dry-run --output "$HOME/reMarkable backup"')).toBeVisible()
    await expect(backup.getByText('bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"')).toBeVisible()
    await expect(backup.getByText('Settings › General settings › Storage › USB web interface')).toBeVisible()
    await expect(backup.getByRole('link', { name: 'reMarkable’s USB export instructions' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files',
    )
    await expect(backup.getByRole('link', { name: 'http://10.11.99.1' })).toHaveAttribute('href', 'http://10.11.99.1')
    await expect(backup.getByText('.rmdoc', { exact: true })).toBeVisible()
    await expect(backup.getByText('100 MB per file')).toBeVisible()
    await expect(page.getByText('Settings › General › Help › About › Copyrights and licenses')).toBeVisible()
    await expect(backup.getByRole('link', { name: '50-day sync window' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription',
    )

    await verified.check()
    await expect(reset).toHaveCount(0)
    await page.getByRole('button', { name: 'Generate setup command' }).click()
    await expect(reset).toBeVisible()
    await expect(restore).toBeVisible()
    await expect(page.getByText('Settings › General › Software', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'See reMarkable’s reset screen and instructions' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/articles/Knowledge/Developer-mode',
    )
    await expect(page.getByRole('link', { name: 're-pair with the same reMarkable account' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/articles/Knowledge/Pair-your-reMarkable-with-the-cloud',
    )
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

test('the published setup command can be copied before acknowledging the backup', async ({ context, page }) => {
    await page.addInitScript(() => localStorage.setItem('weft-dev-user', 'backup-flow-fixture'))
    await page.route('**/api/pair', route => route.fulfill({ json: { token: 'chd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } }))
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])

    await page.goto('/install')
    const reset = page.getByRole('heading', { name: '3. Enable Developer mode on Paper Pro' })
    const command = page.locator('.installer-cmd')
    const copy = page.getByRole('button', { name: 'Copy setup command' })
    await expect(reset).toHaveCount(0)
    await expect(copy).toBeDisabled()
    await expect(command).toContainText('<TOKEN>')
    await page.getByRole('button', { name: 'Generate setup command' }).click()
    await expect(command).toContainText('bunx --bun @bxff/weft setup --host root@10.11.99.1')
    await expect(command).toContainText('chd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    await page.getByText('Advanced options and SSH help').click()
    await page.getByRole('checkbox', { name: /Survive firmware updates/ }).uncheck()
    await page.getByRole('spinbutton', { name: /Tablet → web delay/ }).fill('700')
    await expect(command).toContainText('--store-timeout 700 --no-auto-reinstall')
    await copy.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await command.textContent())
    await expect(page.getByText('Terminal hides the characters as you type.', { exact: false })).toBeVisible()
    await expect(reset).toHaveCount(0)
})
