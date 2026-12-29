import { expect, test } from '@playwright/test'

test('reset instructions require a confirmed restore check', async ({ page }) => {
    const deviceRequests: string[] = []
    await page.route('http://10.11.99.1/**', route => {
        deviceRequests.push(route.request().url())
        return route.abort()
    })
    await page.goto('/install')
    const backup = page.getByRole('region', { name: '2. Back up your notebooks over USB.' })
    const yes = backup.getByRole('radio', { name: 'Yes (recommended)' })
    const no = backup.getByRole('radio', { name: 'No', exact: true })
    const reset = page.locator('#reset-preflight')
    const verified = backup.getByRole('checkbox', { name: 'The pre-reset check verified every document and folder in My files.' })
    const skipped = backup.getByRole('checkbox', { name: 'I have a backup I can restore, or my tablet is empty.' })

    await expect(yes).toBeChecked()
    await expect(reset).toBeVisible()
    await expect(page.getByRole('heading', { name: '3. Enable Developer Mode on Paper Pro.' })).toBeVisible()
    await expect(backup.getByText('factory-resets the tablet')).toBeVisible()
    await expect(backup.getByText('bun apps/cli/src/desktop.ts', { exact: true })).toHaveCount(0)
    await expect(backup.getByText('bunx @bxff/weft@0.1.19 backup --output "$HOME/reMarkable backup"')).toBeVisible()
    await expect(backup.getByRole('link', { name: /turn on the stock USB web interface/i })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files',
    )
    await expect(backup.getByRole('link', { name: 'http://10.11.99.1' })).toHaveAttribute('href', 'http://10.11.99.1')
    await expect(backup.getByText('.rmdoc', { exact: true })).toBeVisible()
    await expect(backup.getByText('under 100 MB')).toBeVisible()
    await expect(backup.getByText('bunx @bxff/weft@0.1.19 restore --before-reset --input "$HOME/reMarkable backup"')).toBeVisible()
    await expect(backup.getByText('Do not reset', { exact: true })).toBeVisible()
    await expect(backup.getByText(/two folders under the same parent/)).toBeVisible()
    await expect(page.getByRole('list', { name: 'Developer Mode reset instructions' })).toHaveCount(0)
    const generalScreenshot = backup.getByRole('img', { name: /Paper Pro General settings, with the Storage row visible/ })
    const usbScreenshot = backup.getByRole('img', { name: /Paper Pro Storage, with the USB web interface row visible/ })
    await expect(generalScreenshot).toBeVisible()
    await expect(usbScreenshot).toHaveCount(0)
    const usbTour = backup.getByRole('group', { name: 'USB web interface screens' })
    await usbTour.getByRole('button', { name: 'Next' }).click()
    await expect(usbScreenshot).toBeVisible()
    await expect.poll(() => usbScreenshot.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
    await expect(generalScreenshot).toHaveCount(0)
    await usbTour.getByRole('button', { name: 'Back' }).click()
    await expect(generalScreenshot).toBeVisible()
    await expect(page.getByRole('region', { name: 'Developer Mode' }).getByRole('link', { name: 'restore it in step 4' })).toHaveAttribute('href', '#restore')
    await expect(page.locator('#restore')).toBeVisible()
    await expect(page.getByText('bunx @bxff/weft@0.1.19 restore --input "$HOME/reMarkable backup"')).toBeVisible()
    await expect(page.getByText('bunx @bxff/weft@0.1.19 doctor')).toBeVisible()
    await expect(page.getByText('Settings › Help › Copyrights and licenses', { exact: true })).toBeVisible()
    await expect(backup.getByRole('link', { name: '50-day sync window' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription',
    )

    await verified.check()
    await expect(reset).toHaveCount(0)
    const developerMode = page.getByRole('group', { name: 'Developer Mode screens' })
    const next = developerMode.getByRole('button', { name: 'Next' })
    const back = developerMode.getByRole('button', { name: 'Back' })
    await expect(back).toHaveAttribute('aria-disabled', 'true')
    const fullSlide = developerMode.getByRole('img', { name: /with the menu button visible/ })
    await expect(fullSlide).toBeVisible()
    await fullSlide.scrollIntoViewIfNeeded()
    await expect.poll(() => fullSlide.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
    const scene = await fullSlide.evaluate(async (img: HTMLImageElement) => {
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = 1
        const context = canvas.getContext('2d')!
        context.drawImage(img, 0, 0)
        const left = context.getImageData(1, 0, 1, 1).data
        const right = context.getImageData(canvas.width - 2, 0, 1, 1).data
        return {
            opaque: left[3] === 255 && right[3] === 255,
            gradient: left[0] !== right[0],
            layers: img.closest('.stage')!.querySelectorAll('img').length,
            overlayBackground: getComputedStyle(img.closest('.stage')!).backgroundImage,
        }
    })
    expect(scene).toEqual({ opaque: true, gradient: true, layers: 1, overlayBackground: 'none' })
    for (let index = 0; index < 4; index++) await next.click()
    const screenshot = developerMode.getByRole('img', { name: /Paper Pro Software settings, with the Advanced toggle visible/ })
    await screenshot.scrollIntoViewIfNeeded()
    await expect.poll(() => screenshot.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0)
    await next.press('Enter')
    await expect(developerMode.getByRole('img', { name: /Advanced open and the Developer mode row showing Enabled/ })).toBeVisible()
    await expect(next).toHaveAttribute('aria-disabled', 'true')
    await expect(page.locator('#developer-mode').getByRole('list', { name: 'Developer Mode reset instructions' })).toBeVisible()
    await back.press('Enter')
    await expect(screenshot).toBeVisible()
    await no.check()
    await expect(skipped).not.toBeChecked()
    await expect(reset).toBeVisible()
    await expect(backup.getByText('Resetting will erase its local files.', { exact: false })).toBeVisible()
    await skipped.check()
    await expect(reset).toHaveCount(0)
    await yes.check()
    await expect(verified).not.toBeChecked()
    await expect(reset).toBeVisible()
    await verified.check()

    await page.reload()
    await expect(yes).toBeChecked()
    await expect(verified).not.toBeChecked()
    await expect(reset).toBeVisible()
    expect(deviceRequests).toEqual([])
})

test('setup uses the current site without issuing or displaying credentials', async ({ page }) => {
    const pairs: string[] = []
    page.on('request', req => { if (req.url().includes('/api/pair')) pairs.push(req.url()) })
    await page.goto('/install')
    const command = page.locator('.installer-cmd')
    const origin = new URL(page.url()).origin
    const release = 'bunx @bxff/weft@0.1.19 setup --connect ' + origin + ' --release tablet-v0.3.22'
    const automatic = page.getByRole('checkbox', { name: 'Try to keep Weft after firmware updates' })
    await expect(automatic).not.toBeChecked()
    await expect(command).toHaveText(release + ' --no-auto-reinstall')
    await expect(page.getByRole('link', { name: 'Update your installation' })).toHaveAttribute('href', '/docs/tools#update-an-encrypted-tablet')
    await page.getByRole('spinbutton').fill('900')
    await expect(command).toHaveText(release + ' --store-timeout 900 --no-auto-reinstall')
    await automatic.check()
    await expect(page.getByText('Automatic reinstall requires a source build.', { exact: false })).toBeVisible()
    await expect(command).toHaveText('bun apps/cli/src/cli.ts setup --connect ' + origin + ' --store-timeout 900')
    await automatic.uncheck()
    await expect(command).toHaveText(release + ' --store-timeout 900 --no-auto-reinstall')
    await page.getByRole('link', { name: 'Update your installation' }).click()
    await expect(page).toHaveURL(/\/docs\/tools#update-an-encrypted-tablet$/)
    await expect(page.locator('pre code').filter({ hasText: 'setup --update-paired' })).toHaveText(
        'bunx @bxff/weft@0.1.19 setup --update-paired --release tablet-v0.3.22 --no-auto-reinstall',
    )
    const update = page.locator('pre code').filter({ hasText: 'setup --release' })
    await expect(update).toHaveText([
        'bunx @bxff/weft@0.1.19 setup --release tablet-v0.3.22 --no-auto-reinstall',
        'bunx @bxff/weft@0.1.19 doctor',
    ].join('\n'))
    expect(pairs).toEqual([])
})

test('installer options stay accessible without crowding the phone layout', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 })
    await page.goto('/install')
    await expect(page.getByRole('checkbox', { name: 'Try to keep Weft after firmware updates' })).toBeVisible()
    await expect(page.getByRole('spinbutton', { name: /Tablet → web delay/ })).toBeVisible()
    await expect(page.getByRole('heading', { name: '6. Run the installer.' })).toBeVisible()
    const ssh = page.getByRole('group', { name: 'SSH password location' })
    await expect(ssh.getByRole('img', { name: /with the menu button visible/ })).toBeVisible()
    for (let index = 0; index < 3; index++) await ssh.getByRole('button', { name: 'Next' }).press('Enter')
    await expect(ssh.getByRole('img', { name: /Copyrights and licenses row visible/ })).toBeVisible()
    await ssh.getByRole('button', { name: 'Next' }).press('Enter')
    await expect(ssh.getByRole('img', { name: /General Information screen showing GPLv3 Compliance/ })).toBeVisible()
    await expect(ssh.getByRole('button', { name: 'Next' })).toHaveAttribute('aria-disabled', 'true')
    await ssh.getByRole('button', { name: 'Back' }).press('Enter')
    await expect(ssh.getByRole('img', { name: /Copyrights and licenses row visible/ })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})

test('reMarkable 1/2 skips reset and uses the explicit experimental SSH command', async ({ page }) => {
    await page.goto('/install')
    await page.getByRole('link', { name: 'Go to SSH setup' }).click()
    await expect(page).toHaveURL(/#prepare$/)
    await expect(page.getByText('Use the same installer for a new or reset tablet.')).toBeInViewport()
    await expect(page.getByRole('heading', { name: '2. Connect over SSH.' })).toBeVisible()
    await expect(page.locator('#backup')).toHaveCount(0)
    await expect(page.locator('#developer-mode')).toHaveCount(0)
    await expect(page.locator('#restore')).toHaveCount(0)
    const origin = new URL(page.url()).origin
    const automatic = page.getByRole('checkbox', { name: 'Try to keep Weft after firmware updates' })
    await expect(page.locator('.installer-cmd')).toHaveText(
        'bunx @bxff/weft@0.1.19 setup --experimental-rm2 --connect ' + origin + ' --release tablet-v0.3.22 --no-auto-reinstall',
    )
    await automatic.check()
    await expect(page.locator('.installer-cmd')).toHaveText('bun apps/cli/src/cli.ts setup --experimental-rm2 --connect ' + origin)
    await automatic.uncheck()
    await page.getByRole('button', { name: 'Switch to Paper Pro instructions' }).click()
    await expect(page.locator('#backup')).toBeVisible()
    await expect(page.locator('.installer-cmd')).toHaveText(
        'bunx @bxff/weft@0.1.19 setup --connect ' + origin + ' --release tablet-v0.3.22 --no-auto-reinstall',
    )
    await expect(page.locator('.installer-cmd')).not.toContainText('--experimental-rm2')
})
