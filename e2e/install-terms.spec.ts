import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { startTestRelay } from './test-relay'

// The quota and incomplete profile replies come from Playwright routes.
test.use({ serviceWorkers: 'block' })

test('self-hosted setup uses the signed-in library and rejects an incomplete profile', async ({ page }) => {
    const password = 'setup-test-password'
    const relay = await startTestRelay({ WEFT_PASSWORD: password },
        { staticDir: 'apps/web/build' })
    try {
        await page.goto(relay.origin + '/install')
        await expect(page.getByRole('heading', { name: 'Set up your reMarkable' })).toBeVisible()
        await page.goto(relay.origin + '/library')
        await page.getByLabel('Password').fill(password)
        await page.getByTestId('selfhost-login').click()
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await button('Use a recovery code').click()
        await expect(button('Create library')).toBeDisabled()
        await page.getByLabel('I’ve saved my recovery code').check()
        await page.route('**/api/account/library', route => route.fulfill({ status: 507, json: { reason: 'quota' } }), { times: 1 })
        const quota = page.waitForResponse('**/api/account/library')
        await button('Create library').click()
        expect((await quota).status()).toBe(507)
        await expect(page.getByRole('alert')).toContainText('There isn’t enough storage to create a library.')
        await button('Create library').click()
        await expect(page.getByText('I agree to the Hosted Terms.')).not.toBeVisible()
        await expect(button('New notebook')).toBeVisible()
        await page.goto(relay.origin + '/install')
        const setup = page.getByRole('link', { name: 'Settings → Add tablet → Save tablet profile' })
        await expect(setup).toHaveAttribute('href', '/settings#tablet')
        await page.goto(relay.origin + await setup.getAttribute('href'))
        await expect(button('Add tablet')).toBeInViewport()
        await page.route('**/api/pair/encrypted', route => route.fulfill({ json: {} }), { times: 1 })
        await button('Add tablet').click()
        await expect(page.getByRole('alert')).toContainText('Couldn’t create the tablet profile.')
        await expect(button('Save tablet profile')).toHaveCount(0)
        await button('Add tablet').click()
        await expect(button('Save tablet profile')).toBeVisible()
        await expect(page.getByRole('link', { name: 'Install over USB' })).toHaveAttribute('href', '/install')
        async function downloadProfile(name: string) {
            const download = page.waitForEvent('download')
            await button('Save tablet profile').click()
            const file = await download
            expect(file.suggestedFilename()).toBe(name)
            return JSON.parse(await readFile(await file.path(), 'utf8'))
        }
        const original = await downloadProfile('tablet.json')
        await button('Done').click()
        let issued = 0
        page.on('request', request => { if (request.url().endsWith('/api/pair/encrypted')) issued++ })
        const reconnect = async (profile: unknown) => {
            await button('Advanced recovery').click()
            await page.getByLabel('Reconnect tablet').setInputFiles({
                name: 'tablet.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(profile)),
            })
        }
        await reconnect({ ...original, sync: { ...original.sync, relay: 'https://elsewhere.example' } })
        await expect(page.getByRole('alert')).toContainText('Couldn’t reconnect')
        expect(issued).toBe(0)
        await reconnect(original)
        const updated = await downloadProfile('updated-tablet.json')
        await expect(page.getByRole('link', { name: 'Install over USB' })).toHaveAttribute('href', '/docs/self-hosting#install-an-updated-profile')
        expect(updated.directory).toEqual(original.directory)
        expect(updated.sync.replica).toBe(original.sync.replica)
        // A notebook in the middle of a Free return is tied to this grant.
        expect(updated.sync.token).toBe(original.sync.token)
        expect(issued).toBe(1)
        await page.goto(relay.origin + '/settings/keys')
        const device = page.getByTestId('revoke-Encrypted notebook')
        await device.click()
        await page.getByTestId('revoke-confirm').click()
        await expect(device).toHaveCount(0)
        await expect(page.getByTestId('revoked-device')).toContainText('change the library key')
        await page.goto(relay.origin + '/settings')
        await reconnect(original)
        const replacement = await downloadProfile('updated-tablet.json')
        expect(replacement.sync.replica).toBe(original.sync.replica)
        expect(replacement.sync.token).not.toBe(original.sync.token)
        expect(issued).toBe(2)
    } finally {
        await relay.stopAndWait()
    }
})
