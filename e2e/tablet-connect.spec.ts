import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { connectTablet } from '../apps/cli/src/connect-tablet'
import { button, createItem, createLibrary, login, test } from './notebook'

test('new and reset tablets use the same installer from a clean browser', async ({ page, browser, baseURL }) => {
    const password = 'sample library password for installer'
    await login(page)
    await page.getByLabel('Weft password').fill(password)
    await page.getByLabel('Confirm password').fill(password)
    await button(page, 'Create library').click()
    await createItem(page, 'Original notebook')
    await page.close()

    async function install() {
        let announce!: (url: string) => void
        const url = new Promise<string>(resolve => { announce = resolve })
        const profile = connectTablet(baseURL!, false, data => data, announce)
        const fresh = await browser.newPage()
        const link = await url
        let issued = 0
        fresh.on('request', req => {
            if (req.url().endsWith('/api/pair/encrypted')) issued++
        })
        await fresh.goto(link)
        await fresh.getByTestId('selfhost-password').fill('browser-fixture')
        await fresh.getByTestId('selfhost-login').click()
        await fresh.getByLabel('Weft password').fill(password)
        await button(fresh, 'Open library').click()
        await expect(button(fresh, 'Connect tablet')).toBeVisible()
        expect(issued).toBe(0)
        await button(fresh, 'Connect tablet').click()
        await expect(fresh.getByText('Profile sent.', { exact: false })).toBeVisible()
        expect(issued).toBe(1)
        const saving = fresh.waitForEvent('download')
        await button(fresh, 'Save tablet profile').click()
        const saved = await readFile(await (await saving).path(), 'utf8')
        const data = (await profile)!
        expect(saved === data).toBe(true)
        await fresh.close()
        return JSON.parse(data)
    }
    const first = await install()
    const next = await install()
    expect(first.sync.token).toMatch(/^che_[a-f0-9]{64}$/)
    expect(next.sync.token).not.toBe(first.sync.token)
    expect(next.sync.replica).not.toBe(first.sync.replica)
    expect(first.directory.library).toMatch(/^[a-f0-9]{32}$/)
    expect(next.directory.library).toBe(first.directory.library)
})

test('a browser blocking loopback offers the issued profile without pairing twice', async ({ page }) => {
    await createLibrary(page)
    let issued = 0
    page.on('request', req => { if (req.url().endsWith('/api/pair/encrypted')) issued++ })
    await page.route('http://127.0.0.1:12345/tablet', route => route.abort())
    await page.goto('/settings#tablet-connect=12345.' + 'a'.repeat(64))
    await button(page, 'Connect tablet').click()
    await expect(page.getByRole('alert')).toContainText('Couldn’t reach the installer')
    const saving = page.waitForEvent('download')
    await button(page, 'Save tablet profile').click()
    const saved = JSON.parse(await readFile(await (await saving).path(), 'utf8'))
    expect(saved.sync.token).toMatch(/^che_[a-f0-9]{64}$/)
    expect(issued).toBe(1)
    await page.reload()
    await expect(button(page, 'Add tablet')).toBeVisible()
    await expect(button(page, 'Connect tablet')).toHaveCount(0)
})
