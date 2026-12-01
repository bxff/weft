import { expect, test } from '@playwright/test'
import { useCloudMode } from './cloud-mode'

useCloudMode()

for (const width of [1440, 1280, 720, 390]) {
    test(`editor and toolbar controls are both clickable at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 720 })
        // CI's seeded tablet ages out during the suite. Make the longest
        // status deterministic here instead of depending on test runtime.
        await page.route('**/api/sync-heartbeat', (route) =>
            route.fulfill({ json: { msAgo: 0, devices: [0, 120_000] } }),
        )
        await page.goto('/app/11111111-1111-4111-a111-111111111111/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')
        await expect(page.getByTestId('tablet-status')).toHaveText('a tablet offline')
        const synced = page.getByRole('button', { name: 'Cloud synced', exact: true })
        await expect(synced).toBeVisible()
        await page.evaluate(() => document.fonts.ready.then(() => {}))

        for (const name of ['layers', 'history', 'template']) {
            const toggle = page.getByTestId(`${name}-toggle`)
            await toggle.click()
            await expect(page.getByTestId(`${name}-panel`)).toBeVisible()
            await toggle.click()
        }
        await synced.click()
        await expect(page.getByTestId('sync-panel'))
            .toContainText('does not confirm which edits are saved on a tablet')
        await synced.click()
        await page.getByTestId('tools.draw').click()

        const dock = await page.locator('.wf-dock').boundingBox()
        expect(dock?.x).toBeGreaterThanOrEqual(8)
    })
}
