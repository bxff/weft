import { expect, test, type Page } from '@playwright/test'
import { CLOUD_ORIGIN, E2E_USER } from './cloud-mode'

async function selectAccount(page: Page, user: string) {
    await page.addInitScript(({ origin, user }) => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-dev-user', user)
        localStorage.setItem('weft-clerk-pk', '')
    }, { origin: CLOUD_ORIGIN, user })
}

test('the library searches synced notebook names and tablet tags, and opens the tagged page', async ({ page }) => {
    await selectAccount(page, E2E_USER)
    await page.goto('/library')
    const search = page.getByRole('searchbox', { name: 'Search library' })
    const results = page.getByRole('list', { name: 'Search results' })

    await search.fill('NOTES centered')
    await expect(results.getByRole('link', { name: 'Centered Notes' })).toBeVisible()
    await expect(results.getByRole('link', { name: 'Dev Notebook' })).toHaveCount(0)

    await search.fill('travel PLANS')
    await expect(results.getByRole('link', { name: 'Dev Notebook' })).toBeVisible()
    await search.press('Escape')
    await expect(search).toHaveValue('')

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('combobox', { name: 'Filter by tag' }).selectOption({ label: 'Exam review' })
    const pageLink = results.getByRole('link', { name: 'Tiny PDF, page 2' })
    const path = '/app/33333333-3333-4333-a333-333333333333/cccc0001-0000-4000-a000-0000000000cc'
    await expect(pageLink).toHaveAttribute('href', path)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await pageLink.click()
    await expect(page).toHaveURL(new RegExp(path + '$'))
    await page.goBack()
    await expect(pageLink).toBeVisible()

    await page.getByRole('button', { name: 'Clear search' }).click()
    await search.fill('this does not match a notebook')
    await expect(page.getByText('No matches in your library.')).toBeVisible()
})

test('search crosses folder boundaries and reflects a tag removal without a reload', async ({ page, request }) => {
    const user = 'library-search-' + crypto.randomUUID()
    const folder = crypto.randomUUID()
    const doc = crypto.randomUUID()
    const pair = await request.post('/api/pair', {
        headers: { authorization: `Bearer dev:${user}` },
        data: { label: 'search fixture' },
    })
    expect(pair.ok()).toBe(true)
    const { token } = await pair.json() as { token: string }
    const documents = [
        { id: folder, name: 'Course notes', parent: '', type: 'folder', pages: [], lastModified: 1 },
        { id: doc, name: 'Outside notebook', parent: '', type: 'notebook', pages: [{ id: crypto.randomUUID() }], lastModified: 1 },
    ]
    const push = (lastModified: number, tags: string[]) => request.put('/api/documents', {
        headers: { 'x-device-token': token },
        data: { documents: [documents[0], { ...documents[1], lastModified, nativeTags: { document: tags } }] },
    })
    expect((await push(1, ['Reference'])).ok()).toBe(true)
    await selectAccount(page, user)
    await page.goto('/library?folder=' + folder)
    await expect(page.getByRole('heading', { name: 'Course notes' })).toBeVisible()
    const search = page.getByRole('searchbox', { name: 'Search library' })
    await search.fill('Outside notebook')
    const result = page.getByRole('link', { name: 'Outside notebook' })
    await expect(result).toBeVisible()
    await search.fill('Reference')
    await expect(result).toBeVisible()
    expect((await push(2, [])).ok()).toBe(true)
    await expect(page.getByText('No matches in your library.')).toBeVisible()
})
