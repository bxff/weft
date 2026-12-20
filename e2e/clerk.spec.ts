import { expect } from '@playwright/test'
import { button, createItem, createLibrary, login, test } from './notebook'

test('Library and Settings share the unlocked view while browser history keeps the folder', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Projects', 'folder')
    await button(page, 'Projects').click()
    await expect(button(page, 'Back to Library')).toBeVisible()
    const folder = page.url()
    const shell = await page.locator('main header.wf-topbar').elementHandle()
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/account/library', async route => { await wait; await route.continue() }, { times: 1 })
    const checked = page.waitForResponse('**/api/account/library')
    try {
        await page.getByRole('link', { name: 'Settings', exact: true }).click()
        await expect(page.getByRole('heading', { name: 'Your tablet' })).toBeVisible()
        await expect(button(page, 'Add tablet')).toBeDisabled()
        await expect(button(page, 'Add tablet')).toHaveCSS('cursor', 'default')
    } finally { release() }
    expect((await checked).ok()).toBe(true)
    await expect(button(page, 'Add tablet')).toBeEnabled()
    await expect(button(page, 'Add tablet')).toHaveCSS('cursor', 'pointer')
    await expect(page.getByRole('link', { name: 'Devices and API keys' })).toHaveCount(0)
    await expect(page.getByText(/For a new or reset tablet, run the USB installer/)).toBeVisible()
    await expect(page).toHaveURL(/\/settings$/)
    await expect(button(page, 'Replace recovery code')).toBeVisible()
    expect(await shell!.evaluate(node => node.isConnected)).toBe(true)
    await page.goBack()
    await expect(page).toHaveURL(folder)
    await expect(button(page, 'Back to Library')).toBeVisible()
    await page.goForward()
    await expect(button(page, 'Add tablet')).toBeVisible()
    await page.getByRole('link', { name: 'Library', exact: true }).click()
    await expect(page).toHaveURL(/\/library$/)
    await expect(button(page, 'Projects')).toBeVisible()
    expect(await shell!.evaluate(node => node.isConnected)).toBe(true)
    await button(page, 'Sign out').click()
    await expect(page.getByTestId('selfhost-login')).toBeVisible()
})

test('Settings requires an open library before creating an API key', async ({ page }) => {
    await login(page)
    await page.goto('/settings#devices')
    await expect(page.getByRole('link', { name: 'Open your library' })).toBeVisible()
    await expect(page.getByTestId('key-create')).toHaveCount(0)
    await expect(page.getByText('Import an existing library')).toHaveCount(0)
})

test('only shows an API key at creation, revokes it and signs out across tabs', async ({ page, context }) => {
    await createLibrary(page)
    const other = await context.newPage()
    await other.goto('/settings/keys')
    await expect(other).toHaveURL(/\/settings#devices$/)
    await other.getByTestId('key-label').fill('Notes export')
    await other.getByTestId('key-create').click()
    await expect(other.getByTestId('key-secret')).toBeVisible()
    const key = await other.getByTestId('key-secret').innerText()
    expect(key.startsWith('weft_local_1_')).toBe(true)
    const saving = other.waitForEvent('download')
    await button(other, 'Save as file').click()
    const saved = await saving
    const contents = await (await saved.createReadStream()).toArray()
    expect(Buffer.concat(contents).toString() === key).toBe(true)
    await other.route('**/api/keys/encrypted', async route => {
        await route.fetch()
        await route.fulfill({ status: 502 })
    })
    await other.getByTestId('key-label').fill('Lost reply')
    await other.getByTestId('key-create').click()
    await expect(other.getByTestId('access-error')).toContainText('Revoke')
    await expect(other.getByTestId('key-secret')).toHaveCount(0)
    await expect(other.getByTestId('revoke-Lost reply')).toBeVisible()
    await other.reload()
    await expect(other.getByTestId('revoke-Notes export')).toBeVisible()
    await expect(other.getByTestId('key-secret')).toHaveCount(0)
    expect((await other.locator('body').innerText()).includes(key)).toBe(false)
    const controls = other.locator('[data-testid="key-label"], [data-testid="key-create"], [data-testid="revoke-Notes export"], main a[href="/docs/api"]')
    await expect(controls).toHaveCount(4)
    expect(await controls.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fontSize))).toEqual(Array(4).fill('14px'))
    const input = await other.getByTestId('key-label').boundingBox()
    expect((await other.getByTestId('key-create').boundingBox())?.height).toBe(input!.height)
    await other.getByTestId('revoke-Notes export').click()
    await other.getByTestId('revoke-confirm').click()
    await expect(other.getByTestId('revoke-Notes export')).toHaveCount(0)
    await button(other, 'Sign out').click()
    await expect(page.getByTestId('selfhost-login')).toBeVisible()
})

test('the library still offers sign-in when Clerk is unavailable', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('weft-clerk-pk', 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k'))
    let contacted = false
    await page.route('**://clerk.example.com/**', route => {
        contacted = true
        return route.fulfill({ status: 500 })
    })
    await page.goto('/library')
    await expect(page.getByText('Sign in to see your notebooks')).toBeVisible({ timeout: 20_000 })
    expect(contacted).toBe(true)
})

async function hostedAccount(page: import('@playwright/test').Page) {
    const claims = { sub: 'user_mock', iss: 'https://clerk.example.com', exp: Date.now() / 1000 + 3600 }
    await page.addInitScript(token => {
        localStorage.setItem('weft-clerk-pk', 'pk_test_mock')
        Object.assign(window, {
            __WEFT_CLERK_MOCK__: {
                user: { id: 'user_mock', primaryEmailAddress: { emailAddress: 'clerk@example.com' } },
                session: { id: 'sess_mock', getToken: async () => token },
                addListener() { return () => {} },
            },
        })
    }, 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature')
    await page.route('**/api/keys', route => route.fulfill({ json: { keys: [] } }))
    await page.route('**/api/devices', route => route.fulfill({ json: { devices: [] } }))
}

test('Creem checkout leaves the account on Free until the relay confirms payment', async ({ page }) => {
    await hostedAccount(page)
    await page.route('**/api/account/library', route => route.fulfill({ json: { existing: true } }))
    let paid = false, outage = false, multipleSubscriptions = false, bothPaid = false
    let checkout = ''
    const plan = { plusLimit: 8 * 1024 ** 3 }
    await page.route('**/api/account/creem/*', async route => {
        const req = route.request()
        expect(req.method()).toBe('POST')
        expect(req.headers().authorization).toMatch(/^Bearer fixture\./)
        switch (new URL(req.url()).pathname.split('/').pop()) {
            case 'status':
                if (outage) return route.fulfill({ status: 503, json: { plan: 'unknown', manage: true } })
                return route.fulfill({ json: paid
                    ? { ...plan, plan: 'plus', period: 'annual', paidThrough: Date.now() + 86_400_000, manage: true, multipleSubscriptions, bothPaid }
                    : { ...plan, plan: 'free', checkout: true, pendingPeriod: checkout || undefined } })
            case 'checkout':
                expect(req.postDataJSON().email).toBe('clerk@example.com')
                checkout = req.postDataJSON().period
                return route.fulfill({ json: { period: checkout, url: 'https://checkout.creem.io/annual' } })
            case 'portal':
                return route.fulfill({ json: { url: 'https://portal.creem.io/manage' } })
            default: throw Error('Unexpected billing request')
        }
    })
    await page.route('https://*.creem.io/**', route => route.fulfill({ body: 'Creem fixture' }))
    await page.goto('/settings/keys')
    await button(page, 'Upgrade to Weft+').click()
    await expect(page.getByLabel('US$3.99 a month')).toBeChecked()
    await page.getByLabel('US$39.99 a year').check()
    await button(page, 'Continue to checkout').click()
    await expect(page).toHaveURL('https://checkout.creem.io/annual')
    expect(checkout).toBe('annual')
    await page.goto('/settings/keys')
    await expect(page.getByText(/Free · Your annual/)).toBeVisible()
    paid = true
    await button(page, 'Refresh plan').click()
    await expect(page.getByText('Weft+ · Annual · 8 GiB')).toBeVisible()
    multipleSubscriptions = true
    await button(page, 'Refresh plan').click()
    await expect(page.getByText(/Another subscription may still renew/)).toBeVisible()
    bothPaid = true
    await button(page, 'Refresh plan').click()
    await expect(page.getByText(/You paid for two Weft/)).toBeVisible()
    outage = true
    await page.reload()
    await expect(page.getByText('Couldn’t check your plan.')).toBeVisible()
    await expect(button(page, 'Upgrade to Weft+')).toHaveCount(0)
    await button(page, 'Manage subscription').click()
    await expect(page).toHaveURL('https://portal.creem.io/manage')
})

test('unpaid checkout switches either way while processing and lost responses restrict new sales', async ({ page }) => {
    await hostedAccount(page)
    await page.route('**/api/account/library', route => route.fulfill({ json: { existing: true } }))
    let state = 'processing', pendingRef = 'first'
    const orders: string[] = []
    await page.route('**/api/account/creem/status', route => route.fulfill({ json: {
        plan: 'free', plusLimit: 8 * 1024 ** 3, checkout: state !== 'processing',
        pendingPeriod: state === 'both' ? 'annual' : 'month', pendingRef,
        retryPeriod: state === 'lost' ? 'month' : undefined, bothPeriods: state === 'both',
    } }))
    await page.route('**/api/account/creem/checkout', route => {
        const period = route.request().postDataJSON().period
        orders.push(period)
        return route.fulfill({ json: { period, url: 'https://checkout.creem.io/' + period } })
    })
    await page.route('https://*.creem.io/**', route => route.fulfill({ body: 'Payment fixture' }))
    await page.goto('/settings/keys')
    await expect(page.getByText(/check payment status/)).toBeVisible()
    await expect(button(page, 'Resume checkout')).toHaveCount(0)
    await expect(button(page, 'Change billing cycle')).toHaveCount(0)
    state = 'lost'
    await button(page, 'Refresh plan').click()
    await expect(button(page, 'Resume checkout')).toBeVisible()
    await expect(button(page, 'Change billing cycle')).toHaveCount(0)
    await expect(button(page, 'Dismiss checkout')).toHaveCount(0)
    state = 'pending'
    await button(page, 'Refresh plan').click()
    await button(page, 'Dismiss checkout').click()
    await expect(page.getByText(/link still works/)).toBeVisible()
    await page.reload()
    await expect(page.getByText(/link still works/)).toBeVisible()
    pendingRef = 'second'
    await button(page, 'Refresh plan').click()
    await button(page, 'Change billing cycle').click()
    await expect(page.getByLabel('US$39.99 a year')).toBeChecked()
    await expect(page.getByText(/Earlier links may still work/)).toBeVisible()
    await button(page, 'Continue to checkout').click()
    await expect(page).toHaveURL('https://checkout.creem.io/annual')
    state = 'both'
    await page.goto('/settings/keys')
    await button(page, 'Choose billing cycle').click()
    await expect(page.getByLabel('US$3.99 a month')).toBeChecked()
    await button(page, 'Resume checkout').click()
    await expect(page).toHaveURL('https://checkout.creem.io/month')
    expect(orders).toEqual(['annual', 'month'])
})

test('hosted account deletion confirms the selected account email', async ({ page }) => {
    await hostedAccount(page)
    await page.goto('/settings/keys')
    await expect(page.getByText('clerk@example.com', { exact: true })).toBeVisible()
    const open = page.getByRole('button', { name: 'Delete account', exact: true })
    await expect(open).toHaveCount(0)

    await page.route('**/api/health', async route => route.fulfill({
        json: { authMode: 'clerk', accountExport: false, accountDeletion: true },
    }))
    let deletes = 0
    await page.route('**/api/account', async route => {
        if (route.request().method() === 'OPTIONS') return route.continue()
        expect(route.request().method()).toBe('DELETE')
        expect(route.request().headers().authorization).toMatch(/^Bearer fixture\./)
        expect(route.request().postDataJSON()).toEqual({ confirm: 'DELETE' })
        deletes++
        if (deletes === 3) return route.fulfill({ status: 204 })
        return route.fulfill({ status: 202, json: { status: 'pending' } })
    })
    await page.reload()
    await open.click()
    const dialog = page.getByRole('dialog', { name: 'Delete your hosted account?' })
    const confirm = dialog.getByRole('button', { name: 'Delete account', exact: true })
    const email = dialog.getByLabel('Enter your account email to confirm')
    await expect(dialog).toBeVisible()
    await expect(confirm).toBeDisabled()
    await email.fill('DELETE')
    await expect(confirm).toBeDisabled()
    await email.fill('other@example.com')
    await expect(confirm).toBeDisabled()
    await email.fill('CLERK@example.com')
    await expect(confirm).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(open).toBeFocused()
    expect(deletes).toBe(0)

    await open.click()
    await expect(email).toHaveValue('')
    await email.fill('clerk@example.com')
    await page.evaluate(() => {
        const fixture = (window as unknown as { __WEFT_CLERK_MOCK__: object }).__WEFT_CLERK_MOCK__
        Object.defineProperty(fixture, 'user', { get: () => ({ id: 'different-user' }) })
    })
    await confirm.click()
    await expect(page.getByRole('status').filter({ hasText: 'account or server changed' })).toBeVisible()
    expect(deletes).toBe(0)

    await page.reload()
    await open.click()
    await email.fill('clerk@example.com')
    await confirm.click()
    await expect(page.getByRole('status').filter({ hasText: 'Deletion is in progress' })).toBeVisible()
    expect(deletes).toBe(1)
    await expect(page.locator('.wf-topnav')).toHaveCount(0)
    await expect(page.getByTestId('key-label')).toHaveCount(0)
    await expect(button(page, 'Sign out')).toBeVisible()
    for (const message of ['Deletion is in progress', 'Your hosted account has been deleted']) {
        await page.reload()
        await open.click()
        await email.fill('clerk@example.com')
        await page.evaluate(() => {
            const open = IDBFactory.prototype.open
            IDBFactory.prototype.open = function (name, version) {
                if (name === 'weft-browsers') throw new DOMException('Storage unavailable', 'InvalidStateError')
                return open.call(this, name, version)
            }
        })
        await confirm.click()
        await expect(page.getByRole('status').filter({ hasText: message })).toContainText('Clear site data')
        await expect(open).toHaveCount(0)
    }
    expect(deletes).toBe(3)
})

test('rotation leaves a stale tab unable to offer an obsolete key for a new export', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Before rotation')
    await page.goto('/settings')
    await button(page, 'Add tablet').click()
    const tablet = page.waitForEvent('download')
    await button(page, 'Save tablet profile').click()
    const original = await tablet
    expect(original.suggestedFilename()).toBe('tablet.json')
    await button(page, 'Done').click()
    const stale = await context.newPage()
    await stale.goto('/settings')
    await button(stale, 'Advanced recovery').click()
    await expect(button(stale, 'Save recovery key')).toBeVisible()
    await context.setOffline(true)
    await button(stale, 'Save recovery key').click()
    await expect(stale.getByRole('alert')).toContainText('Reconnect')
    await expect(button(stale, 'Save existing key')).toHaveCount(0)
    await context.setOffline(false)
    const verified = stale.waitForEvent('download')
    await button(stale, 'Save recovery key').click()
    expect((await verified).suggestedFilename()).toBe('library.weft-key')
    await button(page, 'Advanced recovery').click()
    await button(page, 'Change library key').click()
    const key = page.waitForEvent('download')
    await button(page, 'Save new key').click()
    const picker = page.waitForEvent('filechooser')
    await button(page, 'Choose key and switch').click()
    await (await picker).setFiles(await (await key).path())
    await expect(page.getByText('Key changed.', { exact: false })).toBeVisible()
    const update = page.waitForEvent('filechooser')
    await button(page, 'Update tablet profile').click()
    await (await update).setFiles(await original.path())
    const file = page.waitForEvent('download')
    await button(page, 'Save updated profile').click()
    expect((await file).suggestedFilename()).toBe('updated-tablet.json')
    await button(stale, 'Save recovery key').click()
    await expect(stale.getByRole('alert')).toContainText('library key changed')
    await expect(button(stale, 'Save existing key')).toHaveCount(0)
    await expect(page.getByText('updated-tablet.json', { exact: false })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Install it over USB' })).toHaveAttribute('href', '/docs/self-hosting#install-an-updated-profile')
    await button(page, 'Update another tablet').click()
    await button(page, 'API keys').click()
    await expect(page.locator('#devices')).toBeFocused()
})

test('a temporary access outage preserves cached notes without guessing recovery settings', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Saved locally')
    await page.route('**/api/account/library', route => route.fulfill({ status: 503 }), { times: 2 })
    await page.reload()
    await expect(button(page, 'Saved locally')).toBeVisible()
    await page.goto('/settings')
    await expect(page.getByRole('alert')).toContainText('check your sign-in settings')
    await expect(button(page, 'Get recovery code')).toHaveCount(0)
    await button(page, 'Try again').click()
    await expect(button(page, 'Replace recovery code')).toBeVisible()
    await button(page, 'Link another browser').click()
    await expect(page.getByTestId('recovery-code')).toBeVisible()
})

test('an expired setup has one reconnect action when online again', async ({ page, context }) => {
    await page.clock.install({ time: new Date(Date.now() + 29 * 86400000) })
    await login(page)
    await expect(button(page, 'Use a recovery code')).toBeVisible()
    await context.setOffline(true)
    await page.clock.fastForward(2 * 86400000)
    await expect(page.getByText('You’re offline.', { exact: false })).toBeVisible()
    await context.setOffline(false)
    await expect(page.getByText('Sign in and reopen your library', { exact: false })).toBeVisible()
    await expect(page.getByText('Connect to the internet', { exact: false })).toHaveCount(0)
    await expect(button(page, 'Reconnect')).toHaveCount(1)
})

test('signing out in another tab offline requires sign-in when online again', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Remembered notebook')
    const other = await context.newPage()
    await other.goto('/library')
    await expect(button(other, 'Sign out')).toBeVisible()
    await context.setOffline(true)
    await button(other, 'Sign out').click()
    await expect(page.getByText('Sign in to open your library.')).toBeVisible()
    await expect(button(page, 'Remembered notebook')).toHaveCount(0)
    await context.setOffline(false)
    await expect(button(page, 'Reconnect')).toHaveCount(1)
    await button(page, 'Reconnect').click()
    await expect(page.getByTestId('selfhost-login')).toBeVisible()
})

test('an expired session keeps Settings separate from the cached library', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Private notes')
    await page.clock.install({ time: new Date(Date.now() + 29 * 86400000) })
    await page.goto('/settings')
    await expect(button(page, 'Storage & sync')).toBeVisible()
    await page.clock.fastForward(2 * 86400000)
    await expect(button(page, 'Reconnect')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Open Library', exact: true })).toHaveAttribute('href', '/library')
    await expect(page.locator('.wf-library-grid')).toHaveCount(0)
    await expect(button(page, 'Storage & sync')).toHaveCount(0)
})

test('sign-in remembers this browser and its passkey opens the library on a clean browser', async ({ page, context, baseURL }) => {
    const origin = baseURL!.replace('127.0.0.1', 'localhost')
    const session = await context.newCDPSession(page)
    await session.send('WebAuthn.enable')
    await session.send('WebAuthn.addVirtualAuthenticator', {
        options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
            hasUserVerification: true, isUserVerified: true, hasPrf: true },
    })
    const signIn = async () => {
        await page.goto(origin + '/login')
        await page.getByTestId('selfhost-password').fill('browser-fixture')
        await page.getByTestId('selfhost-login').click()
    }
    await signIn()
    await button(page, 'Save passkey').click()
    await createItem(page, 'Travel notes')
    await button(page, 'Sign out').click()
    await expect(page.getByTestId('selfhost-login')).toBeVisible()
    const offline = await page.evaluate(() => new Promise<boolean>((resolve, reject) => {
        const db = indexedDB.open('weft-browsers')
        db.onerror = () => reject(db.error)
        db.onsuccess = () => {
            const rows = db.result.transaction('devices').objectStore('devices').getAll()
            db.result.close()
            rows.onerror = () => reject(rows.error)
            rows.onsuccess = () => resolve(rows.result.length === 1 && !rows.result[0].cache && !rows.result[0].key.extractable)
        }
    }))
    expect(offline).toBe(true)
    await signIn()
    await expect(button(page, 'Travel notes')).toBeVisible()
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    page.once('dialog', dialog => dialog.accept())
    await button(page, 'Replace passkey').click()
    await expect(page.getByText('Passkey saved.')).toBeVisible()
    await page.goto('about:blank')
    await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' })
    await signIn()
    await expect(button(page, 'Travel notes')).toHaveCount(0)
    await button(page, 'Use passkey').click()
    await expect(button(page, 'Travel notes')).toBeVisible()
})

test('a Weft password opens encrypted notes on a new computer and stays local', async ({ page, browser }) => {
    const password = '  Travel café and maps  '
    const other = await browser.newPage()
    let transmitted = false
    for (const tab of [page, other]) tab.on('request', request => {
        if (request.postData()?.includes(password.trim()) || decodeURI(request.url()).includes(password.trim()))
            transmitted = true
    })
    await login(page)
    await page.getByLabel('Weft password').fill(password)
    await page.getByLabel('Confirm password').fill(password)
    await button(page, 'Create library').click()
    await createItem(page, 'Travel notes')
    await login(other)
    await other.getByLabel('Weft password').fill(password.trim())
    await button(other, 'Open library').click()
    await expect(other.getByRole('alert')).toContainText('Check your Weft password')
    await other.getByLabel('Weft password').fill(password)
    await button(other, 'Open library').click()
    await expect(button(other, 'Travel notes')).toBeVisible()
    await other.reload()
    await expect(button(other, 'Travel notes')).toBeVisible()
    expect(transmitted).toBe(false)
    await other.close()
})

test('file recovery hands Settings a usable library without a reload', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Recover this notebook')
    await page.goto('/settings')
    await button(page, 'Advanced recovery').click()
    const download = page.waitForEvent('download')
    await button(page, 'Save recovery key').click()
    const key = await download
    await button(page, 'Recover from a file').click()
    await page.locator('input[type=file][accept*=".weft-key"]').setInputFiles(await key.path())
    await page.getByLabel('Weft password').fill('Recovery test password')
    await page.getByLabel('Confirm password').fill('Recovery test password')
    await button(page, 'Open library').click()
    await button(page, 'Advanced recovery').click()
    await expect(button(page, 'Save recovery key')).toBeVisible()
    const verified = page.waitForEvent('download')
    await button(page, 'Save recovery key').click()
    expect((await verified).suggestedFilename()).toBe('library.weft-key')
})

test('one Settings page manages the library, devices and API keys', async ({ page }) => {
    await createLibrary(page)
    await page.setViewportSize({ width: 320, height: 800 })
    const header = page.locator('header.wf-topbar')
    await createItem(page, 'Projects', 'folder')
    await button(page, 'Projects').click()
    await expect(button(page, 'Back to Library')).toBeVisible()
    for (const name of ['Library', 'Settings', 'Library']) {
        await header.getByRole('link', { name, exact: true }).click()
        if (name === 'Library') await expect(button(page, 'Projects')).toBeVisible()
        else {
            await expect(page.getByTestId('key-label')).toBeVisible()
            await expect(button(page, 'Add tablet')).toBeVisible()
            await expect(header.getByText('Access')).toHaveCount(0)
        }
        await expect(header.locator('[aria-current="page"]')).toHaveText(name)
        await expect(header.getByRole('button', { name: 'Sign out' })).toBeVisible()
        expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
})

test('Settings keeps the reading width and the API link after signing in', async ({ page }) => {
    await createLibrary(page)
    await page.goto('/settings')
    await expect(page.getByTestId('key-create')).toBeVisible()
    await expect(page).toHaveTitle('Settings · weft')
    for (const width of [320, 390, 900, 1100, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        const column = (await page.locator('main section.wf-content-column').boundingBox())!
        expect(column.width).toBeCloseTo(Math.min(width - 32, 760), 0)
        expect(column.x).toBeCloseTo((width - column.width) / 2, 0)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    }
    await page.getByRole('link', { name: 'API reference' }).click()
    await expect(page).toHaveURL(/\/docs\/api$/)
    await expect(page).toHaveTitle('API · weft')
})
