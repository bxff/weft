import { expect, test } from '@playwright/test'

test('signed-in Settings starts the selected Creem checkout and returns without trusting URL parameters', async ({ page }) => {
    let purchases = 0
    let manage = 0
    let state: 'free' | 'pending' | 'active' | 'ending' = 'free'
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
            return route.fulfill({ json: { url: 'https://checkout.creem.io/ch_fixture' } })
        }
        if (route.request().url().endsWith('/portal')) {
            manage++
            return route.fulfill({ json: { url: 'https://creem.io/portal/fixture' } })
        }
        return route.fulfill({ json: state === 'active' || state === 'ending'
            ? { plan: 'plus', period: 'annual', paidThrough: Date.now() + 86_400_000,
                ending: state === 'ending', manage: true }
            : { plan: 'free', checkout: true, manage: false,
                ...(state === 'pending' && { pendingPeriod: 'annual' }) } })
    })
    await page.route('https://checkout.creem.io/ch_fixture', route => route.fulfill({ body: 'Synthetic Creem checkout' }))
    await page.route('https://creem.io/portal/fixture', route => route.fulfill({ body: 'Synthetic Creem customer portal' }))
    await page.goto('/settings')
    await expect(page.getByRole('region', { name: 'Weft+ billing' })).toContainText('You’re on Free')
    await page.getByRole('button', { name: /\$39\.99 annually/ }).click()
    await expect(page).toHaveURL('https://checkout.creem.io/ch_fixture')
    expect(purchases).toBe(1)

    await page.goto('/billing/return.html?checkout_id=untrusted&signature=untrusted')
    await expect(page).toHaveURL(/\/settings$/)
    await expect(page.getByRole('region', { name: 'Weft+ billing' })).toContainText('You’re on Free')
    const card = page.getByRole('region', { name: 'Weft+ billing' })
    const refresh = card.getByRole('button', { name: 'Refresh billing status' })
    state = 'pending'
    await refresh.click()
    await expect(card.getByText('Checkout pending')).toBeVisible()
    await expect(card.getByRole('button', { name: 'Resume checkout' })).toBeVisible()
    await expect(card.getByRole('button', { name: /monthly/ })).toHaveCount(0)

    state = 'active'
    await refresh.click()
    await expect(card.getByText('Active', { exact: true })).toBeVisible()
    await expect(card.getByText('Current period ends')).toBeVisible()
    await expect(card.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)

    state = 'ending'
    await refresh.click()
    await expect(card.getByText('Ends this period')).toBeVisible()
    await expect(card.getByText('Your Plus access ends')).toBeVisible()
    await page.getByRole('button', { name: /Manage subscription/ }).click()
    await expect(page).toHaveURL('https://creem.io/portal/fixture')
    expect(manage).toBe(1)
})
