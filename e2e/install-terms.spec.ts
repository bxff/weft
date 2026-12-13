import { expect, test } from '@playwright/test'
import { startTestRelay } from './test-relay'

test('self-hosted setup uses the signed-in library and rejects an incomplete profile', async ({ page }, testInfo) => {
    const password = 'setup-test-password'
    const relay = await startTestRelay({ WEFT_PASSWORD: password, CLOUD_DEV_USER: '', WEFT_ENCRYPTED_SYNC: 'only' },
        { db: testInfo.outputPath('setup.db'), staticDir: 'apps/web/build' })
    try {
        await page.goto(relay.origin + '/install')
        await expect(page.getByRole('heading', { name: 'Set up your reMarkable' })).toBeVisible()
        await page.goto(relay.origin + '/library')
        await page.getByLabel('Password').fill(password)
        await page.getByTestId('selfhost-login').click()
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await page.route('**/api/encrypted/**', route => route.fulfill({ status: 507, json: { reason: 'quota' } }), { times: 1 })
        await button('Create library').click()
        await expect(page.getByRole('alert')).toContainText('There isn’t enough storage to create a library.')
        await button('Create library').click()
        await expect(page.getByText('I agree to the Hosted Terms.')).not.toBeVisible()
        await button('Save recovery key').click()
        await page.route('**/api/pair/encrypted', route => route.fulfill({ json: {} }), { times: 1 })
        await button('Add tablet').click()
        await expect(page.getByRole('alert')).toContainText('Couldn’t create the tablet profile.')
        await expect(button('Save tablet profile')).toHaveCount(0)
        await button('Add tablet').click()
        await expect(button('Save tablet profile')).toBeVisible()
        await expect(page.getByRole('link', { name: 'Install over USB' })).toHaveAttribute('href', '/install')
    } finally {
        await relay.stopAndWait()
    }
})
