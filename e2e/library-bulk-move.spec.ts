import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'

type Item = { id: string; name: string; type: 'folder' | 'notebook' | 'pdf'; parent: string; pages: { id: string }[]; lastModified: number }

async function fixture(request: APIRequestContext, context: BrowserContext, origin: string, archiveName = 'Archive') {
    const user = 'bulk-library-' + crypto.randomUUID()
    const headers = { authorization: 'Bearer dev:' + user }
    const item = (name: string, type: Item['type'], parent = ''): Item => ({
        id: crypto.randomUUID(), name, type, parent, lastModified: Date.now(),
        pages: type === 'folder' ? [] : [{ id: crypto.randomUUID() }],
    })
    const source = item('Fieldwork', 'folder')
    const child = item('Survey sheets', 'folder', source.id)
    const archive = item(archiveName, 'folder')
    const destination = item('2026', 'folder', archive.id)
    const notebook = item('Field notebook', 'notebook')
    const reference = item('Site plan', 'pdf')
    const nestedNotebook = item('Measurements', 'notebook', child.id)
    const untouched = item('Daily notes', 'notebook')
    const documents = [source, child, archive, destination, notebook, reference, nestedNotebook, untouched]
    expect((await request.put('/api/documents', { headers, data: { documents } })).ok()).toBe(true)
    await context.addInitScript(({ origin, user }) => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-clerk-pk', '')
        if (!localStorage.getItem('weft-dev-user')) localStorage.setItem('weft-dev-user', user)
    }, { origin, user })
    async function parents() {
        const response = await request.get('/api/documents', { headers })
        expect(response.ok()).toBe(true)
        return Object.fromEntries((await response.json()).documents.map((doc: Item) => [doc.id, doc.parent]))
    }
    return { source, child, archive, destination, notebook, reference, nestedNotebook, untouched, headers, parents }
}

async function begin(page: Page) {
    await page.goto('/library')
    await page.getByRole('button', { name: 'Actions for Daily notes' }).click()
    await page.getByRole('menuitem', { name: 'Select items', exact: true }).click()
    const tools = page.getByRole('group', { name: 'Selection tools' })
    await named(page, 'Daily notes').click()
    return { select: page.getByRole('button', { name: 'Actions for Daily notes' }), tools, move: tools.getByRole('button', { name: 'Move', exact: true }) }
}

const named = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('selects folders, notebooks and a PDF; moves them together without flattening descendants', async ({
    request, context, page, baseURL,
}) => {
    const fx = await fixture(request, context, baseURL!)
    const { select, tools, move } = await begin(page)
    await expect(move).toBeDisabled()
    await tools.getByRole('button', { name: 'Select all' }).click()
    await expect(tools.getByRole('status')).toHaveText('5 selected')
    await tools.getByRole('button', { name: 'Deselect all' }).click()
    await named(page, fx.source.name).press('Space')
    await named(page, fx.notebook.name).click()
    await named(page, fx.reference.name).click()
    await expect(named(page, fx.source.name)).toHaveAttribute('aria-pressed', 'true')
    await expect(named(page, fx.notebook.name)).toHaveAttribute('aria-pressed', 'true')
    await expect(named(page, fx.reference.name)).toHaveAttribute('aria-pressed', 'true')
    await expect(tools.getByRole('status')).toHaveText('3 selected')
    await expect(page).toHaveURL(/\/library$/)
    if (process.env.WEFT_BULK_SCREENSHOT) {
        await page.screenshot({ path: `${process.env.WEFT_BULK_SCREENSHOT}/selection.png`, animations: 'disabled' })
    }

    await move.click()
    const dialog = page.getByRole('dialog', { name: 'Move 3 items' })
    const moveHere = dialog.getByRole('button', { name: 'Move here' })
    await expect(dialog.getByRole('button', { name: fx.source.name })).toBeDisabled()
    await expect(moveHere).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(move).toBeFocused()
    await expect(tools.getByRole('status')).toHaveText('3 selected')

    await move.click()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()

    await move.click()
    await dialog.getByRole('button', { name: fx.archive.name }).click()
    await dialog.getByRole('button', { name: fx.destination.name }).click()
    if (process.env.WEFT_BULK_SCREENSHOT) {
        await page.screenshot({ path: `${process.env.WEFT_BULK_SCREENSHOT}/destination.png`, animations: 'disabled' })
    }
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/library/move' && r.request().method() === 'POST')
    await moveHere.click()
    const batch = await response
    expect(batch.ok()).toBe(true)
    const payload = batch.request().postDataJSON()
    expect({ ...payload, ids: payload.ids.sort() }).toEqual({
        ids: [fx.source.id, fx.notebook.id, fx.reference.id].sort(), source: '', destination: fx.destination.id,
    })
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('status').filter({ hasText: 'Moved 3 items to 2026.' })).toBeVisible()
    await expect(select).toBeFocused()
    expect(await fx.parents()).toMatchObject({
        [fx.source.id]: fx.destination.id,
        [fx.notebook.id]: fx.destination.id,
        [fx.reference.id]: fx.destination.id,
        [fx.child.id]: fx.source.id,
        [fx.nestedNotebook.id]: fx.child.id,
        [fx.untouched.id]: '',
    })
    await page.reload()
    await named(page, fx.archive.name).click()
    await named(page, fx.destination.name).click()
    await expect(named(page, fx.source.name)).toBeVisible()
    await expect(page.getByRole('link', { name: fx.notebook.name, exact: true })).toBeVisible()
})

test('reports when an item moves elsewhere after the relay commits the batch', async ({ request, context, page, baseURL }) => {
    const fx = await fixture(request, context, baseURL!)
    const { move } = await begin(page)
    await named(page, fx.notebook.name).click()
    await named(page, fx.reference.name).click()
    await page.route('**/api/library/move', async route => {
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        const elsewhere = await request.post('/api/library/move', {
            headers: fx.headers, data: { ids: [fx.reference.id], source: fx.archive.id, destination: fx.source.id },
        })
        expect(elsewhere.ok()).toBe(true)
        await route.fulfill({ response })
    })
    await move.click()
    const dialog = page.getByRole('dialog', { name: 'Move 2 items' })
    await dialog.getByRole('button', { name: fx.archive.name }).click()
    await dialog.getByRole('button', { name: 'Move here' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'Only 1 of 2 items are in Archive.' })).toBeVisible()
    expect(Object.values(await fx.parents()).filter(parent => parent === fx.archive.id)).toHaveLength(2)
})

test('rejects the whole batch when a selected item has left the source', async ({
    request, context, page, baseURL,
}) => {
    const fx = await fixture(request, context, baseURL!)
    const { move } = await begin(page)
    await named(page, fx.notebook.name).click()
    await named(page, fx.reference.name).click()
    await move.click()
    const dialog = page.getByRole('dialog', { name: 'Move 2 items' })
    await dialog.getByRole('button', { name: fx.archive.name }).click()
    expect((await request.put('/api/documents', {
        headers: fx.headers,
        data: { documents: [{ ...fx.reference, parent: fx.source.id, lastModified: Date.now() }] },
    })).ok()).toBe(true)
    await dialog.getByRole('button', { name: 'Move here' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(/no longer in this folder/)
    expect(await fx.parents()).toMatchObject({ [fx.reference.id]: fx.source.id, [fx.notebook.id]: '' })
})


test('adds selection through existing menus without replacing or moving normal controls', async ({
    request, context, page, baseURL,
}) => {
    const fx = await fixture(request, context, baseURL!)
    await page.goto('/library')
    const normalTools = page.getByRole('group', { name: 'Library tools' })
    const selectionTools = page.getByRole('group', { name: 'Selection tools' })
    const card = page.getByRole('link', { name: fx.notebook.name, exact: true })
    const cardActions = page.getByRole('button', { name: `Actions for ${fx.notebook.name}` })
    await expect(card).toBeVisible()
    await expect(page.getByRole('button', { name: 'Select', exact: true })).toHaveCount(0)
    const toolsBefore = await normalTools.boundingBox()
    const cardBefore = await card.boundingBox()
    if (process.env.WEFT_BULK_SCREENSHOT) {
        await page.screenshot({ path: `${process.env.WEFT_BULK_SCREENSHOT}/normal.png`, animations: 'disabled' })
    }
    await cardActions.press('Enter')
    await page.getByRole('menuitem', { name: 'Select items', exact: true }).click()
    await expect(selectionTools.getByRole('status')).toHaveText('1 selected')
    await expect(named(page, fx.notebook.name)).toHaveAttribute('aria-pressed', 'true')
    expect(await normalTools.boundingBox()).toEqual(toolsBefore)
    await selectionTools.getByRole('button', { name: 'Done' }).click()
    await expect(cardActions).toBeFocused()
    await expect(selectionTools).toHaveCount(0)
    expect(await normalTools.boundingBox()).toEqual(toolsBefore)
    expect(await card.boundingBox()).toEqual(cardBefore)
})


test('folder selection controls fit beside both short and wrapped names', async ({ request, context, page, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const fx = await fixture(request, context, baseURL!, 'Weft paired sync check')
    await page.goto('/library')
    for (const folder of [fx.source, fx.archive]) {
        const tile = named(page, folder.name)
        await tile.hover()
        const select = named(page, `Select ${folder.name}`)
        await expect(select).toHaveCSS('opacity', '1')
        const [tileBox, nameBox, checkBox] = await Promise.all([
            tile.boundingBox(), tile.locator('.wf-library-folder-name').boundingBox(), select.boundingBox(),
        ])
        expect(checkBox!.y).toBeCloseTo(tileBox!.y, 1)
        expect(checkBox!.height).toBeCloseTo(tileBox!.height, 1)
        expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(checkBox!.x)
    }
    await named(page, `Select ${fx.archive.name}`).click()
    await expect(named(page, fx.archive.name)).toHaveAttribute('aria-pressed', 'true')
})

test.describe('folder selection on touch', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

    test('touch and hold selects a folder without navigating or deselecting on release', async ({
        request, context, page, baseURL,
    }) => {
        const fx = await fixture(request, context, baseURL!)
        await page.goto('/library')
        const folder = named(page, fx.source.name)
        await expect(folder).toBeVisible()
        const actual = await folder.boundingBox()
        if (!actual) throw Error('Folder is not displayed')
        const cdp = await context.newCDPSession(page)
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart', touchPoints: [{ x: actual.x + 24, y: actual.y + actual.height / 2 }],
        })
        const tools = page.getByRole('group', { name: 'Selection tools' })
        await expect(tools.getByRole('status')).toHaveText('1 selected')
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await expect(tools.getByRole('status')).toHaveText('1 selected')
        await expect(page).toHaveURL(/\/library$/)
        await tools.getByRole('button', { name: 'Done' }).tap()
        await folder.tap()
        await expect(page).toHaveURL(new RegExp(`[?]folder=${fx.source.id}$`))
    })
})


test('older relay does not fall back to the full document-list PUT', async ({ request, context, page, baseURL }) => {
    const fx = await fixture(request, context, baseURL!)
    const { move } = await begin(page)
    await named(page, fx.notebook.name).click()
    let legacyWrites = 0
    await page.route('**/api/documents', route => {
        if (route.request().method() === 'PUT') legacyWrites++
        return route.continue()
    })
    await page.route('**/api/library/move', route => route.fulfill({ status: 404, body: 'not found' }))
    await move.click()
    const dialog = page.getByRole('dialog', { name: 'Move 1 item' })
    await dialog.getByRole('button', { name: fx.archive.name }).click()
    await dialog.getByRole('button', { name: 'Move here' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(/Update it to use this action/)
    expect(legacyWrites).toBe(0)
    expect(await fx.parents()).toMatchObject({ [fx.notebook.id]: '' })
})
