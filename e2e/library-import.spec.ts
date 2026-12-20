import { expect } from '@playwright/test'
import { button, createItem, createLibrary, login, test, unlock } from './notebook'

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' })

test('an interrupted import keeps independent verified notebooks through a reload and resume', async ({ page, browser }) => {
    const code = await createLibrary(page)
    for (const name of ['Alpha', 'Beta', 'Gamma']) await createItem(page, name)

    // Use real encrypted directories, journal storage, reader and relay. The
    // archive has one unreadable packet, then a transient outage on retry.
    let root = '', accountUnavailable = false
    await page.route('**/api/account/library', async route => {
        if (accountUnavailable) return route.fulfill({ status: 503 })
        const response = await route.fetch()
        const account = await response.json()
        root = account.root
        await route.fulfill({ response, json: { ...account, import: true } })
    })
    const children: string[] = []
    let resume!: () => void
    const release = new Promise<void>(resolve => { resume = resolve })
    await page.route('**/api/encrypted/v3/import*', async route => {
        const library = new URL(route.request().url()).searchParams.get('library')!
        if (library !== root) {
            children.push(library)
            if (children.length === 2)
                return route.fulfill({ json: { rows: [{ id: 'a'.repeat(64), library, branch: library, parent: 'new', bytes: 'AQID' }], next: null } })
            if (children.length === 4) {
                await release
                return route.fulfill({ status: 503 })
            }
        }
        return route.continue()
    })

    await page.reload()
    const retry = button(page, 'Resume import')
    const caption = page.getByText('2 of 3 notebooks verified', { exact: true })
    const bar = page.getByRole('progressbar', { name: 'Import progress' })
    await expect(retry).toBeVisible()
    await expect(page.getByRole('alert')).toContainText('earlier history of 1 notebook')
    await expect(caption).toBeVisible()
    await expect(bar).toHaveAttribute('value', '2')
    await expect(bar).toHaveAttribute('max', '3')
    expect(new Set(children).size).toBe(3)

    // A cached account carries no fresh server completion decision.
    accountUnavailable = true
    await page.reload()
    try {
        const title = page.getByRole('heading', { name: 'Importing your encrypted notes' })
        await expect(title).toBeVisible()
        await expect(caption).toBeVisible()
        await expect(bar).toHaveAttribute('value', '2')
        for (const item of [caption, title]) {
            await expect(item).toHaveCSS('font-weight', '400')
            await expect(item).toHaveCSS('font-family', /JetBrains Mono/)
        }
        await expect.poll(() => children.length).toBe(4)
        expect(children[3]).toBe(children[1])
    } finally { accountUnavailable = false; resume() }
    await expect(retry).toBeEnabled()
    await expect(page.getByRole('alert')).toContainText('Check your connection')
    await retry.click()
    await expect(button(page, 'Sort documents')).toBeVisible()
    expect(children).toHaveLength(5)
    expect(children[4]).toBe(children[1])
    for (const name of ['Alpha', 'Beta', 'Gamma']) await expect(button(page, name)).toBeVisible()

    // A fresh client receives the relay's completed account status.
    const fresh = await browser.newPage()
    try {
        let requests = 0
        await fresh.route('**/api/encrypted/v3/import*', route => { requests++; return route.abort() })
        await login(fresh)
        await unlock(fresh, code)
        await expect(button(fresh, 'Beta')).toBeVisible()
        expect(requests).toBe(0)
    } finally { await fresh.close() }
})
