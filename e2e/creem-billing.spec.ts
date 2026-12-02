import { expect, test } from '@playwright/test'

test('signed-in Settings starts the selected Creem checkout and returns without trusting URL parameters', async ({ page }) => {
    let purchases = 0
    let manage = 0
    let checkoutConflict = false
    let state: 'free' | 'pending' | 'active' | 'ending' | 'error' = 'free'
    await page.route('https://**', route => route.abort())
    await page.addInitScript(() => {
        localStorage.setItem('weft-clerk-pk', 'pk_test_fixture')
        const claims = { sub: 'user_creem_fixture', iss: 'https://clerk.example', exp: Date.now() / 1000 + 3600 }
        const token = 'fixture.' + btoa(JSON.stringify(claims)) + '.fixture'
        Object.assign(window, { __WEFT_CLERK_MOCK__: {
            user: { id: claims.sub, username: 'fixture' }, session: { id: 'session_fixture', getToken: async () => token },
            openSignIn() {}, signOut: async () => {}, addListener() {},
        } })
    })
    await page.route('**/api/account/creem/**', async route => {
        expect(route.request().headers().authorization).toMatch(/^Bearer fixture\./)
        if (route.request().url().endsWith('/checkout')) {
            purchases++
            expect(route.request().postDataJSON()).toEqual({ period: 'annual' })
            if (checkoutConflict) return route.fulfill({ status: 409, json: {} })
            return route.fulfill({ json: { url: 'https://checkout.creem.io/ch_fixture' } })
        }
        if (route.request().url().endsWith('/portal')) {
            manage++
            return route.fulfill({ json: { url: 'https://creem.io/portal/fixture' } })
        }
        if (state === 'error') return route.fulfill({ status: 503, json: {} })
        return route.fulfill({ json: state === 'active' || state === 'ending'
            ? { plan: 'plus', period: 'annual', paidThrough: Date.now() + 86_400_000,
                ending: state === 'ending', manage: true }
            : { plan: 'free', checkout: true, manage: false,
                ...(state === 'pending' && { pendingPeriod: 'annual' }) } })
    })
    await page.route('https://checkout.creem.io/ch_fixture', route => route.fulfill({ body: 'Synthetic Creem checkout' }))
    await page.route('https://creem.io/portal/fixture', route => route.fulfill({ body: 'Synthetic Creem customer portal' }))
    await page.route('**/api/documents', route => route.fulfill({ json: { documents: [] } }))
    await page.route('**/api/sync-exclusions', route => route.fulfill({ json: { docs: [] } }))
    await page.route('**/api/usage/breakdown?*', route => route.fulfill({ json: {
        docs: [], created: { bytes: 0, limit: 0 }, availableSources: [],
        sources: { bytes: 25 * 1024 ** 2, limit: (state === 'active' || state === 'ending' ? 1024 : 256) * 1024 ** 2 },
    } }))
    await page.goto('/settings')
    const plan = page.getByRole('region', { name: 'Weft+ billing' })
    const upgrade = plan.getByRole('button', { name: 'Upgrade to Weft+' })
    const refresh = plan.getByRole('button', { name: 'Refresh billing status' })
    const dialog = page.getByRole('dialog', { name: 'Upgrade to Weft+' })
    const chooser = dialog.getByRole('group', { name: 'Choose a billing period' })
    const monthly = chooser.getByRole('radio', { name: /Monthly/ })
    const annual = chooser.getByRole('radio', { name: /Annual/ })
    const storage = page.getByTestId('storage-section')
    const meter = storage.getByRole('progressbar', { name: 'PDFs and books storage used' })
    await expect(plan.getByRole('heading', { name: 'Membership' })).toBeVisible()
    await expect(page.getByTestId('billing-preview')).toHaveCount(0)
    await expect(plan.getByText('Free', { exact: true })).toBeVisible()
    await expect(storage.getByText('25 MB of 256 MB used')).toBeVisible()
    await expect(meter).toHaveAttribute('max', String(256 * 1024 ** 2))
    await expect(page.getByRole('progressbar')).toHaveCount(1)
    await expect(refresh).toHaveCount(0)
    await expect(dialog).toHaveCount(0)

    await upgrade.click()
    await expect(monthly).toBeChecked()
    await expect(monthly).toBeFocused()
    await monthly.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(upgrade).toBeFocused()
    await upgrade.press('Enter')
    const cancel = dialog.getByRole('button', { name: 'Cancel' })
    await monthly.press('Tab')
    await expect(cancel).toBeFocused()
    await cancel.press('Enter')
    await expect(dialog).toHaveCount(0)
    await expect(upgrade).toBeFocused()

    checkoutConflict = true
    await upgrade.click()
    await monthly.press('ArrowDown')
    await expect(annual).toBeChecked()
    const checkout = dialog.getByRole('button', { name: 'Continue to checkout' })
    await checkout.click()
    await expect(dialog.getByRole('alert')).toContainText('Refresh billing status before trying again')
    await dialog.getByRole('button', { name: 'Refresh billing status' }).click()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(annual).toBeChecked()

    checkoutConflict = false
    await checkout.click()
    await expect(page).toHaveURL('https://checkout.creem.io/ch_fixture')
    expect(purchases).toBe(2)

    await page.goto('/billing/return.html?checkout_id=untrusted&signature=untrusted')
    await expect(page).toHaveURL(/\/settings$/)
    await expect(plan.getByText('Free', { exact: true })).toBeVisible()

    state = 'pending'
    await page.reload()
    await expect(plan.getByText('Your checkout is pending.')).toBeVisible()
    await expect(plan.getByRole('button', { name: 'Resume checkout' })).toBeVisible()
    await expect(upgrade).toHaveCount(0)
    await expect(refresh).toBeVisible()

    state = 'active'
    await refresh.click()
    await expect(plan.getByText('Weft+ (annual)', { exact: true })).toBeVisible()
    await expect(storage.getByText('25 MB of 1 GB used')).toBeVisible()
    await expect(plan.getByText('Current period ends', { exact: false })).toBeVisible()
    await expect(plan.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
    await expect(refresh).toHaveCount(0)

    state = 'ending'
    await page.reload()
    await expect(plan.getByText('Your Plus access ends', { exact: false })).toBeVisible()
    await expect(refresh).toHaveCount(0)
    await plan.getByRole('button', { name: 'Manage subscription' }).click()
    await expect(page).toHaveURL('https://creem.io/portal/fixture')
    expect(manage).toBe(1)

    state = 'error'
    await page.goto('/settings')
    await expect(plan.getByRole('alert')).toContainText('Billing is temporarily unavailable')
    await expect(refresh).toBeVisible()
    state = 'free'
    await refresh.click()
    await expect(upgrade).toBeVisible()
    await expect(plan.getByRole('alert')).toHaveCount(0)
})
