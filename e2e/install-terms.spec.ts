import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { startTestRelay } from './test-relay'
import { chooseSavedKey } from './notebook'

test('self-hosted setup uses the signed-in library and rejects an incomplete profile', async ({ page }, testInfo) => {
    const password = 'setup-test-password'
    const relay = await startTestRelay({ WEFT_PASSWORD: password },
        { db: testInfo.outputPath('setup.db'), staticDir: 'apps/web/build' })
    try {
        await page.route('**/api/encrypted/**', route => route.fulfill({ status: 507, json: { reason: 'quota' } }), { times: 1 })
        await page.goto(relay.origin + '/install')
        await expect(page.getByRole('heading', { name: 'Set up your reMarkable' })).toBeVisible()
        await page.goto(relay.origin + '/library')
        await page.getByLabel('Password').fill(password)
        await page.getByTestId('selfhost-login').click()
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const quota = page.waitForResponse('**/api/encrypted/**')
        await button('Create library').click()
        expect((await quota).status()).toBe(507)
        await expect(page.getByRole('alert')).toContainText('There isn’t enough storage to create a library.')
        await button('Create library').click()
        await expect(page.getByText('I agree to the Hosted Terms.')).not.toBeVisible()
        const download = page.waitForEvent('download')
        await button('Save recovery key').click()
        const key = await readFile(await (await download).path())
        await expect(button('New notebook')).toHaveCount(0)
        await expect(button('Add tablet')).toHaveCount(0)
        await chooseSavedKey(page, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), key]))
        await expect(page.getByRole('alert')).toContainText('Choose the recovery key')
        await expect(button('Add tablet')).toHaveCount(0)
        await chooseSavedKey(page, key)
        await page.route('**/api/pair/encrypted', route => route.fulfill({ json: {} }), { times: 1 })
        await button('Settings').click()
        await page.getByRole('menuitem', { name: 'Add tablet' }).click()
        await expect(page.getByRole('alert')).toContainText('Couldn’t create the tablet profile.')
        await expect(button('Save tablet profile')).toHaveCount(0)
        await button('Settings').click()
        await page.getByRole('menuitem', { name: 'Add tablet' }).click()
        await expect(button('Save tablet profile')).toBeVisible()
        await expect(page.getByRole('link', { name: 'Install over USB' })).toHaveAttribute('href', '/install')
        async function downloadProfile() {
            const download = page.waitForEvent('download')
            await button('Save tablet profile').click()
            return JSON.parse(await readFile(await (await download).path(), 'utf8'))
        }
        const original = await downloadProfile()
        await button('Done').click()
        let issued = 0
        page.on('request', request => { if (request.url().endsWith('/api/pair/encrypted')) issued++ })
        const reconnect = async (profile: unknown) => {
            await button('Settings').click()
            await page.getByRole('menuitem', { name: 'Manage keys' }).click()
            await page.getByLabel('Reconnect tablet').setInputFiles({
                name: 'tablet.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(profile)),
            })
        }
        await reconnect({ ...original, sync: { ...original.sync, relay: 'https://elsewhere.example' } })
        await expect(page.getByRole('alert')).toContainText('Couldn’t reconnect')
        expect(issued).toBe(0)
        await reconnect(original)
        const updated = await downloadProfile()
        expect(updated.directory).toEqual(original.directory)
        expect(updated.sync.replica).toBe(original.sync.replica)
        expect(updated.sync.token).not.toBe(original.sync.token)
        expect(issued).toBe(1)
    } finally {
        await relay.stopAndWait()
    }
})
