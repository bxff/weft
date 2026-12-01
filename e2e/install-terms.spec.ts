import { expect, test } from '@playwright/test'
import { startTestRelay } from './test-relay'

test('a new signed-in hosted account can generate a pairing token after agreeing to the terms', async ({ page }) => {
    const fixture = { sub: 'new-beta-account', iss: 'https://fixture.clerk.example', exp: Math.floor(Date.now() / 1000) + 300 }
    const bearer = `fixture.${Buffer.from(JSON.stringify(fixture)).toString('base64url')}.signature`
    await page.addInitScript(({ sub, bearer }) => {
        localStorage.setItem('weft-clerk-pk', 'pk_test_open_beta')
        localStorage.setItem('weft-server-url', 'https://api.weft.page')
        Object.assign(window, { __WEFT_CLERK_MOCK__: Promise.resolve({
            user: { id: sub },
            session: { id: 'fixture-session', getToken: async () => bearer },
        }) })
    }, { sub: fixture.sub, bearer })
    let requests = 0
    await page.route('https://api.weft.page/api/pair', async route => {
        expect(route.request().method()).toBe('POST')
        expect(route.request().headers().authorization).toBe(`Bearer ${bearer}`)
        expect(route.request().postDataJSON()).toEqual({ label: 'tablet' })
        requests++
        await route.fulfill({
            headers: { 'access-control-allow-origin': '*' },
            json: { token: 'chd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        })
    })
    await page.goto('/install')
    await expect(page.getByText('This factory-resets the device.')).toBeVisible()
    await expect(page.getByText('check that your latest changes are there')).toBeVisible()
    await expect(page.getByRole('link', { name: 'export it' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files',
    )
    await expect(page.getByText("don't reset until you've verified an editable copy elsewhere.")).toBeVisible()
    await expect(page.getByText('Settings › General › Help › About › Copyrights and Licenses')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Without Connect' })).toHaveAttribute(
        'href',
        'https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription',
    )
    await expect(page.getByText("Only use the tablet's Wi-Fi IP if SSH over Wi-Fi is already enabled")).toBeVisible()
    const generate = page.getByRole('button', { name: 'Generate my token' })
    await expect(generate).toBeDisabled()
    expect(await generate.evaluate((button) => {
        const warning = Array.from(document.querySelectorAll('span'))
            .find((span) => span.textContent === 'This factory-resets the device.')
        const instructions = warning?.parentElement?.textContent ?? ''
        const stop = instructions.indexOf("Don't turn it on until your setup command is ready and you've verified a backup.")
        const path = instructions.indexOf('Settings › General › Paper Tablet › Software › Advanced')
        return !!warning && !!(button.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING) &&
            stop >= 0 && path > stop
    })).toBe(true)
    await expect(page.getByText("Don't turn it on until your setup command is ready and you've verified a backup.", { exact: false })).toBeVisible()
    expect(requests).toBe(0)
    await expect(page.getByRole('link', { name: 'Read the Hosted Terms' })).toHaveAttribute('href', '/terms')
    await page.getByRole('checkbox', { name: 'I agree to the Hosted Terms.' }).check()
    await generate.click()
    await expect(page.locator('.installer-cmd')).toContainText('chd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(requests).toBe(1)
})

test('self-hosted install pairs without accepting the hosted terms', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('weft-dev-user', 'self-hosted-fixture'))
    await page.route('**/api/pair', async route => {
        expect(route.request().method()).toBe('POST')
        expect(route.request().postDataJSON()).toEqual({ label: 'tablet' })
        await route.fulfill({ json: { token: 'chd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } })
    })
    await page.goto('/install')
    await expect(page.getByRole('checkbox', { name: 'I agree to the Hosted Terms.' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Generate my token' }).click()
    await expect(page.locator('.installer-cmd')).toContainText('chd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
})

test('a signed-out self-hosted install returns to setup after password login', async ({ page }) => {
    const password = 'setup-test-password'
    const relay = await startTestRelay({ env: { WEFT_PASSWORD: password, CLOUD_DEV_USER: '' } })
    try {
        await page.addInitScript((origin) => {
            localStorage.setItem('weft-clerk-pk', '')
            localStorage.setItem('weft-server-url', origin)
        }, relay.origin)
        await page.goto('/install')
        const ready = page.getByRole('button', { name: 'Generate my token' })
        await expect(ready).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Copy' })).toBeDisabled()
        await page.getByRole('link', { name: 'Log in', exact: true }).click()
        await expect(page).toHaveURL(/\/login\?next=\/install$/)
        await page.getByLabel('Password').fill(password)
        await page.getByTestId('selfhost-login').click()
        await expect(page).toHaveURL(/\/install$/)
        await expect(ready).toBeEnabled()
        await ready.click()
        await expect(page.getByRole('button', { name: 'Copy' })).toBeEnabled()
        await expect(page.getByText('Command ready.', { exact: false })).toBeVisible()
    } finally {
        relay.stop()
    }
})
