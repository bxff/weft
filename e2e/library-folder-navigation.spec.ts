import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page, request }) => {
    const user = `library-navigation-${crypto.randomUUID()}`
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

test('desktop folder navigation uses the folder strip and keyboard-accessible path', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/library')

    const folders = page.getByRole('navigation', { name: 'Folders', exact: true })
    const breadcrumb = page.getByRole('navigation', { name: 'Folder path' })
    await expect(folders.getByRole('button', { name: /^Workspace 9/ })).toBeVisible()
    await folders.getByRole('button', { name: /^Archive/ }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Archive', exact: true })).toBeFocused()
    await folders.getByRole('button', { name: /^2025/ }).press('Enter')
    await expect(page.getByRole('heading', { name: '2025', exact: true })).toBeFocused()
    await expect(page.getByText('This folder is empty.')).toBeVisible()

    await breadcrumb.getByRole('button', { name: 'Archive' }).click()
    await expect(folders.getByRole('button', { name: /^2025/ })).toBeVisible()
    await breadcrumb.getByRole('button', { name: 'Library' }).click()
    await expect(folders.getByRole('button', { name: /^Reference/ })).toBeVisible()
    await expect(page).toHaveURL(/\/library$/)
})

test.describe('mobile library', () => {
    test.use({ viewport: { width: 320, height: 740 }, hasTouch: true, isMobile: true })

    test('touch navigation shows current folders and returns via breadcrumb', async ({ page }) => {
        await page.goto('/library')

        const folders = page.getByRole('navigation', { name: 'Folders', exact: true })
        const disclosure = folders.getByRole('button', { name: 'Show 8 more folders' })
        const remainingFolder = folders.getByRole('button', { name: /^Workspace 9/ })
        await expect(remainingFolder).toBeHidden()
        const label = folders.locator('.folder-name').filter({ hasText: 'Workspace' }).first()
        await expect(label).toBeVisible()
        expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
        await expect(page.getByText('Planning notes with a long name that wraps at narrow widths')).toBeVisible()
        await disclosure.focus()
        await page.keyboard.press('Enter')
        await expect(folders.getByRole('button', { name: 'Show fewer folders' })).toHaveAttribute('aria-expanded', 'true')
        await expect(remainingFolder).toBeVisible()
        await page.keyboard.press('Tab')
        await expect(folders.locator('#more-folders').getByRole('button').first()).toBeFocused()
        await folders.getByRole('button', { name: 'Show fewer folders' }).tap()
        await expect(remainingFolder).toBeHidden()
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

test('returning to a notebook deep in a sorted folder restores its visible keyboard target', async ({ page, request }) => {
    await page.goto('/library')
    const user = await page.evaluate(() => localStorage.getItem('weft-dev-user'))
    const headers = { authorization: `Bearer dev:${user}` }
    const created = await request.post('/api/documents/new', { headers, data: { name: 'Zebra notebook' } })
    expect(created.ok()).toBe(true)
    const { doc } = await created.json()
    const folder = { id: crypto.randomUUID(), name: 'Projects', type: 'folder', parent: '', pages: [] }
    const documents = Array.from({ length: 16 }, (_, index) => ({
        id: crypto.randomUUID(), type: 'notebook', parent: folder.id, pages: [], name: `Draft ${index + 1}`,
    }))
    const saved = await request.put('/api/documents', {
        headers,
        data: { documents: [folder, ...documents, { ...doc, parent: folder.id }] },
    })
    expect(saved.ok()).toBe(true)
    await page.setViewportSize({ width: 390, height: 700 })
    await page.reload()
    await page.getByRole('button', { name: /Projects/ }).click()
    await page.getByTestId('library-sort').selectOption('name')
    const cover = page.getByRole('link', { name: 'Zebra notebook', exact: true })
    await cover.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.getByRole('link', { name: 'Back to Library' }).click()
    await expect(page).toHaveURL(new RegExp(`folder=${folder.id}$`))
    await expect(page.getByTestId('library-sort')).toHaveValue('name')
    await expect(cover).toBeFocused()
    await expect(cover).toBeInViewport()
})
