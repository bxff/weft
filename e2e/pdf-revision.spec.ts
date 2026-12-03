import { expect, test } from '@playwright/test'
import { inkRm } from './device-blob'
import { colorPagesPdf } from './pdf-fixture'

test('drop a revised PDF on its original and choose where to carry unmatched notes', async ({ page, request, baseURL }) => {
    const user = 'review-' + crypto.randomUUID()
    const headers = { authorization: 'Bearer dev:' + user }
    await page.context().addInitScript(([url, user]) => {
        localStorage.setItem('weft-server-url', url)
        localStorage.setItem('weft-dev-user', user)
        localStorage.setItem('weft-clerk-pk', '')
    }, [baseURL!, user])
    await page.goto('/library')
    const original = colorPagesPdf(['1 0 0', '0 1 0', '0 0 1'])
    const revised = colorPagesPdf(['0 0 1', '1 0 1', '1 0 0', '1 1 0'])
    const importPicker = page.getByLabel('Import files')
    await importPicker.setInputFiles({ name: 'Draft A.PDF', mimeType: 'application/pdf', buffer: original })
    const card = page.getByRole('link', { name: /Draft A/ })
    await expect(card).toBeVisible()
    const docs = async () => (await (await request.get('/api/documents', { headers })).json()).documents as {
        id: string; name: string; pages: { id: string }[]
    }[]
    const v1 = (await docs()).find(d => d.name === 'Draft A')!
    const rm = (d: typeof v1, i: number) => `/api/documents/${d.id}/pages/${d.pages[i].id}/rm`
    const files = await page.evaluateHandle(bytes => {
        const transfer = new DataTransfer()
        transfer.items.add(new File([new Uint8Array(bytes)], 'Draft B.pdf', { type: 'application/pdf' }))
        return transfer
    }, [...revised])

    // Standalone RM import exercises the same picker, including extension casing.
    const ink = Buffer.from(await inkRm(1))
    const changedPageInk = Buffer.from(await inkRm(2))
    await importPicker.setInputFiles({ name: 'Reviewer ink.RM', mimeType: 'application/octet-stream', buffer: ink })
    await expect(page.getByRole('link', { name: /Reviewer ink/ })).toBeVisible()
    const imported = (await docs()).find(d => d.name === 'Reviewer ink')!
    const bytes = async (d: typeof v1, i: number) => (await request.get(rm(d, i), { headers })).body()
    const source = await bytes(imported, 0)
    expect(source.equals(ink)).toBe(true)
    const pair = await request.post('/api/pair', { headers, data: { label: 'reviewer' } })
    const deviceHeaders = { 'x-device-token': (await pair.json()).token }
    for (const index of [0, 1]) {
        const state = await request.get(rm(v1, index), { headers: deviceHeaders })
        const update = await request.put(rm(v1, index), {
            headers: { ...deviceHeaders, 'x-base-revision': state.headers()['x-rm-revision'] }, data: index === 0 ? ink : changedPageInk,
        })
        expect(update.ok()).toBe(true)
    }
    await page.getByLabel('Choose revised PDF for Draft A').setInputFiles({
        name: 'Abandoned.pdf', mimeType: 'application/pdf', buffer: revised,
    })
    await expect(page.getByRole('button', { name: 'Review 1 page', exact: true })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.getByRole('button', { name: 'Cancel' }).click()
    expect(await docs()).toHaveLength(2)

    const sourcePath = '**/api/documents/' + v1.id + '/file'
    await page.route(sourcePath, route => route.fulfill({ status: 503 }))
    await card.dispatchEvent('drop', { dataTransfer: files })
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.getByRole('button', { name: 'Review 1 page', exact: true }).click()
    const review = page.getByRole('dialog')
    const destination = review.getByLabel('Page in Draft B.pdf')
    await expect(destination.locator('option:checked')).toHaveText('Choose page…')
    await expect(review.getByRole('button', { name: 'Save new draft' })).toHaveCount(0)
    await expect(review.getByRole('button', { name: 'Compare again' })).toBeVisible()
    await page.unroute(sourcePath)
    await review.getByRole('button', { name: 'Compare again' }).click()
    await destination.selectOption({ label: '4' })
    await expect(review.locator('canvas')).toHaveCount(2)
    await page.setViewportSize({ width: 320, height: 650 })
    const before = review.getByLabel('Original PDF page', { exact: true })
    const after = review.getByLabel('Revised PDF page', { exact: true })
    const carry = review.getByRole('button', { name: 'Carry notes to page 4', exact: true })
    for (const target of [before, after, carry]) await expect(target).toBeInViewport({ ratio: 1 })
    await review.getByRole('button', { name: 'Enlarge revised page' }).click()
    await expect(before).toBeHidden()
    await expect(after).toBeVisible()
    await review.getByRole('button', { name: 'Compare both pages' }).click()
    await expect(before).toBeVisible()
    await expect(destination.locator('option:checked')).toHaveText('4')
    // Inspecting the source ink opens the actual editor and must leave this review valid.
    const inkTab = page.waitForEvent('popup')
    await review.getByRole('link', { name: /Open handwriting/ }).click()
    const editor = await inkTab
    await expect(editor.getByTestId('pdf-underlay')).toBeVisible()
    await editor.close()
    await review.getByRole('button', { name: 'Carry notes to page 4', exact: true }).click()
    await review.getByRole('button', { name: 'Save new draft' }).click()
    await expect(page.getByRole('link', { name: /Open Draft B/ })).toBeFocused()
    const v2 = (await docs()).find(d => d.name === 'Draft B')!
    expect(v2.id).not.toBe(v1.id)
    expect(v2.pages).toHaveLength(4)
    expect(await bytes(v2, 2)).toEqual(ink)
    expect(await bytes(v2, 3)).toEqual(changedPageInk)
    expect(await bytes(v2, 1)).not.toEqual(ink)
    expect(await bytes(v1, 0)).toEqual(ink)
    expect(await (await request.get('/api/documents/' + v1.id + '/file', { headers })).body()).toEqual(original)

    // A pure insertion/reorder needs no UI decision or original PDF fetch.
    const exact = colorPagesPdf(['0 0 1', '1 0 1', '1 0 0', '0 1 0'])
    let sourceReads = 0
    await page.route(sourcePath, async route => { sourceReads++; await route.abort() })
    await page.getByLabel('Choose revised PDF for Draft A', { exact: true }).setInputFiles({
        name: 'Moved pages.pdf', mimeType: 'application/pdf', buffer: exact,
    })
    await expect(page.getByRole('link', { name: /Moved pages/ }).first()).toBeVisible()
    expect(sourceReads).toBe(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const moved = (await docs()).find(d => d.name === 'Moved pages')!
    expect(await bytes(moved, 2)).toEqual(ink)
    expect(await bytes(moved, 3)).toEqual(changedPageInk)
})
