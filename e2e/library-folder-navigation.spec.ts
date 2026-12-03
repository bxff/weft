import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page, request }, { title }) => {
    const user = `library-navigation-${title.includes('touch') ? 'touch' : 'desktop'}`
    const archive = crypto.randomUUID()
    const extraFolders = Array.from({ length: 10 }, (_, index) => ({
        id: crypto.randomUUID(),
        name: `Workspace ${index + 1}`,
        parent: '',
    }))
    const folders = [
        { id: archive, name: 'Archive', parent: '' },
        { id: crypto.randomUUID(), name: 'Reference', parent: '' },
        { id: crypto.randomUUID(), name: '2025', parent: archive },
        ...extraFolders,
    ]
    const result = await request.put('/api/documents', {
        headers: { authorization: `Bearer dev:${user}` },
        data: {
            documents: [
                ...folders.map(folder => ({
                    ...folder,
                    type: 'folder',
                    pages: [],
                    lastModified: Date.now(),
                })),
                {
                    id: crypto.randomUUID(),
                    type: 'notebook',
                    name: 'Planning notes with a long name that wraps at narrow widths',
                    parent: '',
                    pages: [],
                    lastModified: Date.now(),
                },
            ],
        },
    })
    expect(result.ok()).toBeTruthy()

    await page.addInitScript(({ origin, user }) => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', user)
    }, { origin: new URL(result.url()).origin, user })
})

test('desktop folder navigation keeps root siblings accessible inside a leaf', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/library')

    const rail = page.getByRole('navigation', { name: 'Browse folders' })
    await rail.getByRole('button', { name: /^Archive/ }).click()
    await rail.getByRole('button', { name: /^2025/ }).click()
    await expect(page.getByRole('heading', { name: '2025', exact: true })).toBeVisible()
    await expect(rail.getByRole('button', { name: /^2025/ })).toHaveAttribute('aria-current', 'location')
    await expect(page.getByText('This folder is empty.')).toBeVisible()

    await rail.getByRole('button', { name: /^Reference/ }).click()
    await expect(page.getByRole('heading', { name: 'Reference', exact: true })).toBeVisible()
    await rail.getByRole('button', { name: 'Library' }).click()
    await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible()
    await expect(page).toHaveURL(/\/library$/)
})

test.describe('mobile library', () => {
    test.use({ viewport: { width: 320, height: 740 }, hasTouch: true, isMobile: true })

    test('touch navigation shows current folders and returns via breadcrumb', async ({ page }) => {
        await page.goto('/library')

        const folders = page.getByRole('navigation', { name: 'Folders', exact: true })
        await expect(page.getByRole('navigation', { name: 'Browse folders' })).toHaveCount(0)
        const disclosure = folders.getByRole('button', { name: 'Show 8 more folders' })
        const remainingFolder = folders.getByRole('button', { name: /^Workspace 9/ })
        await expect(remainingFolder).toHaveCount(0)
        const label = folders.locator('.folder-name').filter({ hasText: 'Workspace' }).first()
        await expect(label).toBeVisible()
        expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
        await expect(page.getByText('Planning notes with a long name that wraps at narrow widths')).toBeVisible()
        await disclosure.focus()
        await page.keyboard.press('Enter')
        await expect(folders.getByRole('button', { name: 'Show fewer folders' })).toHaveAttribute('aria-expanded', 'true')
        await expect(remainingFolder).toBeVisible()
        await page.keyboard.press('Tab')
        await expect(folders.locator('#more-mobile-folders').getByRole('button').first()).toBeFocused()
        await folders.getByRole('button', { name: 'Show fewer folders' }).tap()
        await expect(remainingFolder).toHaveCount(0)
        await folders.getByRole('button', { name: /^Archive/ }).tap()
        await expect(folders.getByRole('button', { name: /^Reference/ })).toHaveCount(0)
        await folders.getByRole('button', { name: /^2025/ }).tap()
        await expect(page.getByRole('heading', { name: '2025', exact: true })).toBeVisible()

        const breadcrumb = page.getByRole('navigation', { name: 'Folder path' })
        await breadcrumb.getByRole('button', { name: 'Library' }).tap()
        await expect(folders.getByRole('button', { name: /^Reference/ })).toBeVisible()
        await expect(page).toHaveURL(/\/library$/)
    })
})
