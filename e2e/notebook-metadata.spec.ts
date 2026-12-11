import { expect, test, type APIRequestContext, type BrowserContext } from '@playwright/test'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const auth = (user: string) => ({ authorization: `Bearer dev:${user}` })

async function signIn(context: BrowserContext, origin: string, user: string) {
    await context.addInitScript(({ origin, user }) => {
        localStorage.setItem('weft-server-url', origin)
        localStorage.setItem('weft-clerk-pk', '')
        if (!localStorage.getItem('weft-dev-user')) localStorage.setItem('weft-dev-user', user)
    }, { origin, user })
}

function notebook(request: APIRequestContext) {
    const doc = crypto.randomUUID()
    const first = crypto.randomUUID()
    let modified = Date.now()
    return {
        doc, first,
        async write(user: string, name: string, template = 'Blank', pages = [first]) {
            const response = await request.put('/api/documents', { headers: auth(user), data: { documents: [{
                id: doc, name, type: 'notebook', parent: '', lastModified: ++modified,
                pages: pages.map((id) => ({ id, template })),
            }] } })
            expect(response.ok()).toBe(true)
        },
    }
}


test('account handoff cannot display a prior title or thumbnail for the same notebook IDs', async ({ page, context, request, baseURL }) => {
    const { doc, first, write } = notebook(request)
    const alice = 'metadata-alice-' + doc
    const bob = 'metadata-bob-' + doc
    const bobPng = Buffer.concat([PNG, Buffer.from('bob')])
    const thumb = `/api/documents/${doc}/pages/${first}/thumbnail`
    const card = page.locator(`a[href="/app/${doc}/${first}"]`)
    const priorTitle = page.getByText('Alice private notebook', { exact: true })
    await write(alice, 'Alice private notebook')
    await write(bob, 'Bob notebook')
    expect((await request.put(thumb, { headers: auth(alice), data: PNG })).ok()).toBe(true)
    expect((await request.put(thumb, { headers: auth(bob), data: bobPng })).ok()).toBe(true)
    await signIn(context, baseURL!, alice)
    await page.goto('/library')
    await expect(priorTitle).toBeVisible()
    await expect(card.locator('img')).toBeVisible()

    let releaseList = () => {}
    const listGate = new Promise<void>((resolve) => { releaseList = resolve })
    let releaseThumbnail = () => {}
    const thumbnailGate = new Promise<void>((resolve) => { releaseThumbnail = resolve })
    const staleAlice = Promise.withResolvers<void>()
    const releaseAlice = Promise.withResolvers<void>()
    const bobList = Promise.withResolvers<void>()
    const bobThumbnail = Promise.withResolvers<void>()
    await page.route('**/api/documents', async (route) => {
        if (route.request().headers().authorization === auth(alice).authorization) {
            const response = await route.fetch()
            staleAlice.resolve()
            await releaseAlice.promise
            await route.fulfill({ response }).catch(() => {})
            return
        }
        if (route.request().headers().authorization === auth(bob).authorization) {
            bobList.resolve()
            await listGate
        }
        await route.continue()
    })
    await page.route(`**${thumb}`, async (route) => {
        if (route.request().headers().authorization === auth(bob).authorization) {
            bobThumbnail.resolve()
            await thumbnailGate
        }
        await route.continue()
    })
    try {
        await write(alice, 'Alice stale in-flight title')
        await staleAlice.promise
        await page.evaluate((user) => {
            localStorage.setItem('weft-dev-user', user)
            window.dispatchEvent(new StorageEvent('storage', { key: 'weft-dev-user' }))
        }, bob)
        await bobList.promise
        await expect(priorTitle).toHaveCount(0)
        releaseList()
        await expect(page.getByText('Bob notebook', { exact: true })).toBeVisible()
        await bobThumbnail.promise
        await expect(card.locator('img')).toHaveCount(0)
        releaseAlice.resolve()
        await expect(page.getByText('Bob notebook', { exact: true })).toBeVisible()
        await expect(page.getByText('Alice stale in-flight title', { exact: true })).toHaveCount(0)
        await expect(card.locator('img')).toHaveCount(0)
        releaseThumbnail()
        await expect(card.locator('img')).toBeVisible()
        const bytes = await card.locator('img').evaluate(async (image) => {
            const response = await fetch((image as HTMLImageElement).src)
            return Array.from(new Uint8Array(await response.arrayBuffer()))
        })
        expect(Buffer.from(bytes)).toEqual(bobPng)
    } finally {
        releaseAlice.resolve()
        releaseList()
        releaseThumbnail()
    }
})

test('queued cold and warm covers leave room to open a notebook', async ({ page, context, request, baseURL }) => {
    const user = 'metadata-cover-queue-' + crypto.randomUUID()
    const notebooks = Array.from({ length: 12 }, (_, index) => ({
        id: crypto.randomUUID(), name: `Queue notebook ${index}`, type: 'notebook', parent: '',
        lastModified: Date.now() - index, pages: [{ id: crypto.randomUUID(), template: 'Blank' }],
    }))
    const { id: doc, pages: [{ id: first }] } = notebooks[0]
    const card = page.locator(`a[href="/app/${doc}/${first}"]`)
    expect((await request.put('/api/documents', { headers: auth(user), data: { documents: notebooks } })).ok()).toBe(true)
    await Promise.all(notebooks.map(async ({ id, pages: [{ id: pageId }] }) => {
        expect((await request.put(`/api/documents/${id}/pages/${pageId}/thumbnail`, {
            headers: auth(user), data: PNG,
        })).ok()).toBe(true)
    }))
    await signIn(context, baseURL!, user)
    // A socket catch-up legitimately restarts cover validation. Exercise the
    // queue and its cancellation independently of when that socket opens.
    await page.routeWebSocket('**/ws*', socket => socket.close())
    let held = Promise.withResolvers<void>()
    const allowEditorRoute = Promise.withResolvers<void>()
    let coverRequests = 0
    let canceledCovers = 0
    let editorRouteHeld = false
    page.on('requestfailed', (request) => {
        if (request.url().endsWith('/thumbnail')) canceledCovers++
    })
    await page.route('**/api/documents/*/pages/*/thumbnail', async (route) => {
        coverRequests++
        await held.promise
        await route.continue().catch(() => {}) // The library can unmount while a request is held.
    })
    try {
        await page.goto('/library')
        await expect.poll(() => coverRequests).toBe(6)
        await page.route('**/_app/immutable/nodes/*.js', async (route) => {
            editorRouteHeld = true
            await allowEditorRoute.promise
            await route.continue()
        })
        await card.click()
        await expect.poll(() => editorRouteHeld).toBe(true)
        await expect.poll(() => canceledCovers).toBe(6)
        await expect(card).toBeVisible()
        allowEditorRoute.resolve()
        await expect(page.getByTestId('sync-status')).toHaveText(/^\s*synced\s*$/i)
        expect(coverRequests).toBe(6)
        held.resolve()

        await page.goto('/library')
        await expect(page.locator('a[href^="/app/"] img')).toHaveCount(notebooks.length)
        coverRequests = 0
        held = Promise.withResolvers<void>()
        await page.reload()
        await expect(card.locator('img')).toBeVisible()
        await expect.poll(() => coverRequests).toBe(6)
        await card.click()
        await expect(page.getByTestId('sync-status')).toHaveText(/^\s*synced\s*$/i)
        expect(coverRequests).toBe(6)
    } finally {
        allowEditorRoute.resolve()
        held.resolve()
    }
})

test('one notebook list updates the open header, page picker, and canvas without publishing a stale reply', async ({ page, context, request, baseURL }) => {
    const { doc, first, write } = notebook(request)
    const second = crypto.randomUUID()
    const user = 'metadata-live-' + doc
    await write(user, 'Before', 'Blank')
    await signIn(context, baseURL!, user)
    await context.addInitScript(() => {
        const NativeSocket = window.WebSocket
        window.WebSocket = class extends NativeSocket {
            constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols)
                if (new URL(url).pathname === '/ws') (window as Window & { notebookSocket?: WebSocket }).notebookSocket = this
            }
        }
    })
    let pushes = 0
    page.on('websocket', (ws) => ws.on('framereceived', ({ payload }) => {
        if (String(payload).includes('doc.list.changed')) pushes++
    }))
    await page.goto(`/app/${doc}/${first}`)
    const title = page.getByText('Before', { exact: true })
    await expect(title).toBeVisible()
    const names: string[] = []
    await page.exposeFunction('observeNotebookTitle', (value: string) => names.push(value))
    await title.evaluate((element) => new MutationObserver(() => {
        void (window as Window & { observeNotebookTitle(value: string): Promise<void> })
            .observeNotebookTitle(element.textContent ?? '')
    }).observe(element, { subtree: true, childList: true, characterData: true }))
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    let reads = 0
    const captured = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    await page.route('**/api/documents', async (route) => {
        if (++reads !== 1) return route.continue()
        const response = await route.fetch()
        captured.resolve()
        await resume.promise
        await route.fulfill({ response })
    })
    try {
        await write(user, 'Superseded')
        await captured.promise
        const before = pushes
        await write(user, 'Current', 'Grid', [second, first])
        await expect.poll(() => pushes).toBeGreaterThan(before)
        await expect(title).toBeVisible()
        resume.resolve()
        await expect(page.getByText('Current', { exact: true })).toBeVisible()
        await expect(page.getByText('Superseded', { exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Page 2', exact: true })).toBeVisible()
        await expect.poll(() => page.evaluate(() => (window as Window & {
            __weftController?: { pageMeta: { template: string } }
        }).__weftController?.pageMeta.template)).toBe('Grid')
        expect(reads).toBe(2)
        expect(names).not.toContain('Superseded')

        await context.setOffline(true)
        await page.evaluate(() => (window as Window & { notebookSocket?: WebSocket }).notebookSocket?.close())
        await write(user, 'Renamed while disconnected', 'Dots')
        await expect(page.getByText('Current', { exact: true })).toBeVisible()
        await context.setOffline(false)
        await expect(page.getByText('Renamed while disconnected', { exact: true })).toBeVisible({ timeout: 15_000 })
        await expect(page.getByRole('button', { name: 'Page 1', exact: true })).toBeVisible()
    } finally {
        resume.resolve()
    }
})

test('an uncached list error offers retry and a transient refresh keeps a good list', async ({ page, context, request, baseURL }) => {
    const { doc, write } = notebook(request)
    const user = 'metadata-retry-' + doc
    await write(user, 'Recovered notebook')
    await signIn(context, baseURL!, user)
    let fail = true
    const socket = Promise.withResolvers<void>()
    await page.route('**/api/ws-ticket', async (route) => {
        await socket.promise
        await route.continue()
    })
    await page.route('**/api/documents', (route) => fail ? route.fulfill({ status: 503 }) : route.continue())
    try {
        await page.goto('/library')
        const retry = page.getByRole('button', { name: 'Retry', exact: true })
        await expect(retry).toBeVisible()
        await expect(page.getByText('Set up your tablet to sync')).toHaveCount(0)
        fail = false
        await retry.click()
        await expect(page.getByText('Recovered notebook', { exact: true })).toBeVisible()
        const connected = page.waitForResponse((response) => response.url().endsWith('/api/documents') && response.status() === 304)
        socket.resolve()
        await connected
        fail = true
        const refreshed = page.waitForResponse((response) => response.url().endsWith('/api/documents') && response.status() === 503)
        await write(user, 'New relay title')
        await refreshed
        await expect(page.getByText('Recovered notebook', { exact: true })).toBeVisible()
        await expect(retry).toHaveCount(0)
    } finally {
        socket.resolve()
    }
})

for (const delayed of [false, true]) {
    test(`a notebook update retries a missing thumbnail without re-entry (delayed 204: ${delayed})`, async ({ page, context, request, baseURL }) => {
        const { doc, first, write } = notebook(request)
        const user = 'metadata-late-thumbnail-' + doc
        const thumb = `/api/documents/${doc}/pages/${first}/thumbnail`
        await write(user, 'Awaiting cover')
        await signIn(context, baseURL!, user)
        const miss = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const delivered = Promise.withResolvers<void>()
        let firstRead = true
        await page.route(`**${thumb}`, async (route) => {
            if (!firstRead) return route.continue()
            firstRead = false
            const response = await route.fetch()
            expect(response.status()).toBe(204)
            miss.resolve()
            if (delayed) await release.promise
            await route.fulfill({ response })
            delivered.resolve()
        })
        try {
            await page.goto('/library')
            await expect(page.getByText('Awaiting cover', { exact: true })).toBeVisible()
            await miss.promise
            if (!delayed) {
                await delivered.promise
                await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
            }
            const image = page.locator(`a[href="/app/${doc}/${first}"] img`)
            await expect(image).toHaveCount(0)
            expect((await request.put(thumb, { headers: auth(user), data: PNG })).ok()).toBe(true)
            await write(user, 'Cover arrived')
            await expect(page.getByText('Cover arrived', { exact: true })).toBeVisible()
            release.resolve()
            await expect(image).toBeVisible()
        } finally {
            release.resolve()
        }
    })
}

for (const delayed of [false, true]) {
    test(`a thumbnail-only upload updates just its open library cover (delayed 204: ${delayed})`, async ({ page, context, request, baseURL }) => {
        const { doc, first, write } = notebook(request)
        const siblingDoc = crypto.randomUUID()
        const siblingPage = crypto.randomUUID()
        const user = 'metadata-thumbnail-only-' + doc
        const cover = `/api/documents/${doc}/pages/${first}/thumbnail`
        const siblingCover = `/api/documents/${siblingDoc}/pages/${siblingPage}/thumbnail`
        expect((await request.put('/api/documents', { headers: auth(user), data: {
            documents: [{ id: siblingDoc, name: 'Existing cover', type: 'notebook', parent: '', lastModified: Date.now(),
                pages: [{ id: siblingPage, template: 'Blank' }] }],
        } })).ok()).toBe(true)
        await write(user, 'Awaiting thumbnail')
        expect((await request.put(siblingCover, { headers: auth(user), data: PNG })).ok()).toBe(true)
        await signIn(context, baseURL!, user)
        await context.addInitScript(() => {
            const NativeSocket = window.WebSocket
            window.WebSocket = class extends NativeSocket {
                constructor(url: string | URL, protocols?: string | string[]) {
                    super(url, protocols)
                    if (new URL(url).pathname === '/ws') this.addEventListener('open', () => {
                        document.documentElement.dataset.librarySocketOpen = '1'
                    })
                }
            }
        })
        const miss = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const delivered = Promise.withResolvers<void>()
        let holdFirst = delayed
        let coverReads = 0
        let siblingReads = 0
        let listReads = 0
        let notifications = 0
        page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
            if (String(payload).includes('page.thumbnail.changed')) notifications++
        }))
        await page.route(`**${cover}`, async (route) => {
            coverReads++
            if (!holdFirst) return route.continue()
            holdFirst = false
            const response = await route.fetch()
            expect(response.status()).toBe(204)
            miss.resolve()
            await release.promise
            // A cover wake may have cancelled the stale fetch.
            await route.fulfill({ response }).catch(() => {})
            delivered.resolve()
        })
        await page.route(`**${siblingCover}`, route => {
            siblingReads++
            return route.continue()
        })
        await page.route('**/api/documents', route => {
            listReads++
            return route.continue()
        })
        const initial = delayed ? miss.promise
            : page.waitForResponse(response => response.url().endsWith(cover) && response.status() === 204)
        try {
            await page.goto('/library')
            await expect(page.locator('html')).toHaveAttribute('data-library-socket-open', '1')
            await expect(page.getByText('Awaiting thumbnail', { exact: true })).toBeVisible()
            await expect(page.locator(`a[href="/app/${siblingDoc}/${siblingPage}"] img`)).toBeVisible()
            await initial
            const image = page.locator(`a[href="/app/${doc}/${first}"] img`)
            await expect(image).toHaveCount(0)
            const reads = { cover: coverReads, sibling: siblingReads, list: listReads }
            // Same URL on another account is an independent row and must not wake this library.
            expect((await request.put(cover, { headers: auth(user + '-other'), data: PNG })).ok()).toBe(true)
            expect((await request.put(cover, { headers: auth(user), data: PNG })).ok()).toBe(true)
            await expect(image).toBeVisible()
            release.resolve()
            if (delayed) await delivered.promise
            const firstUrl = await image.getAttribute('src')
            expect(firstUrl).toBeTruthy()
            expect(coverReads).toBe(reads.cover + 1)

            // Duplicate uploads do nothing. A changed cover updates the same
            // mounted element and still leaves the rest of the library alone.
            expect((await request.put(cover, { headers: auth(user), data: PNG })).ok()).toBe(true)
            const updated = Buffer.concat([PNG, Buffer.from([1])])
            expect((await request.put(cover, { headers: auth(user), data: updated })).ok()).toBe(true)
            await expect(image).not.toHaveAttribute('src', firstUrl!)
            await expect(page.getByText('Awaiting thumbnail', { exact: true })).toBeVisible()
            expect(notifications).toBe(2)
            expect(coverReads).toBe(reads.cover + 2)
            expect(siblingReads).toBe(reads.sibling)
            expect(listReads).toBe(reads.list)
        } finally {
            release.resolve()
        }
    })
}

test('keyboard edits notebook metadata and creates pages from the page picker', async ({
    page, context, request, baseURL,
}) => {
    const { doc, first, write } = notebook(request)
    const second = crypto.randomUUID()
    const user = 'metadata-editor-' + doc
    await write(user, 'Field notes', 'Blank', [first, second])
    await signIn(context, baseURL!, user)
    await page.goto(`/app/${doc}/${first}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    const title = page.getByRole('button', { name: 'Field notes', exact: true })
    await title.press('Enter')
    const input = page.getByRole('textbox', { name: 'Notebook title' })
    await expect(input).toBeFocused()
    await input.fill('Discarded title')
    await input.press('Escape')
    await expect(title).toBeFocused()
    await title.press('Enter')
    await input.fill('Field notebook')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: 'Field notebook', exact: true })).toBeFocused()

    const picker = page.getByRole('button', { name: 'Page 1', exact: true })
    await picker.press('Enter')
    await expect(page.getByRole('link', { name: 'Page 1', exact: true })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    const next = page.getByRole('link', { name: 'Page 2', exact: true })
    await expect(next).toBeFocused()
    await next.press('Enter')
    await expect(page).toHaveURL(new RegExp(second + '$'))
    await page.getByRole('button', { name: 'Page 2', exact: true }).click()
    await page.getByRole('button', { name: 'Actions for Page 2', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Rename page', exact: true }).click()
    const pageName = page.getByRole('textbox', { name: 'Page name' })
    await expect(pageName).toBeFocused()
    await pageName.fill('Observations')
    await pageName.press('Enter')
    await expect(page.getByRole('link', { name: 'Observations', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Create new page', exact: true }).press('Enter')
    await expect(page.getByRole('button', { name: 'Page 3', exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByRole('button', { name: 'Field notebook', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Page 3', exact: true }).click()
    await expect(page.getByRole('link', { name: 'Observations', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: 'Back to Library' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
})


test('Library card actions rename a notebook and move it into a nested folder', async ({
    page, context, request, baseURL,
}) => {
    const { doc, first, write } = notebook(request)
    const user = 'library-card-actions-' + doc
    const original = 'Field notebook'
    const renamed = 'Creek survey notes'
    const archive = crypto.randomUUID()
    const surveys = crypto.randomUUID()
    await write(user, original)
    const response = await request.put('/api/documents', { headers: auth(user), data: { documents: [
        { id: archive, name: 'Archive', type: 'folder', parent: '', pages: [], lastModified: Date.now() },
        { id: surveys, name: 'Past surveys', type: 'folder', parent: archive, pages: [], lastModified: Date.now() },
    ] } })
    expect(response.ok()).toBe(true)
    await signIn(context, baseURL!, user)
    await page.goto('/library')

    const actionsFor = (title: string) => page.getByRole('button', { name: `Actions for ${title}`, exact: true })
    const renameDialog = page.getByRole('dialog', { name: 'Rename notebook' })
    const name = renameDialog.getByRole('textbox', { name: 'Name' })
    const rename = page.getByRole('menuitem', { name: 'Rename', exact: true })
    await actionsFor(original).press('Enter')
    await rename.click()
    await expect(name).toBeFocused()
    await expect(name).toHaveValue(original)
    await name.fill('   ')
    await expect(renameDialog.getByRole('button', { name: 'Rename' })).toBeDisabled()
    await name.press('Escape')
    await expect(renameDialog).toBeHidden()
    await expect(actionsFor(original)).toBeFocused()
    await actionsFor(original).click()
    await rename.click()
    await name.fill(` ${renamed} `)
    await name.press('Enter')
    await expect(renameDialog).toBeHidden()
    const card = page.getByRole('link', { name: renamed, exact: true })
    await expect(card).toBeVisible()
    await page.reload()
    await expect(card).toBeVisible()

    const move = page.getByRole('menuitem', { name: 'Move', exact: true })
    const moveDialog = page.getByRole('dialog', { name: 'Move notebook' })
    const destinationPath = moveDialog.getByRole('navigation', { name: 'Destination path' })
    const moveHere = moveDialog.getByRole('button', { name: 'Move here' })
    await actionsFor(renamed).click()
    await move.click()
    await expect(moveHere).toBeDisabled()
    await moveDialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect(destinationPath.getByText('Archive', { exact: true })).toBeFocused()
    await moveDialog.getByRole('button', { name: 'Past surveys', exact: true }).click()
    await expect(destinationPath.getByText('Past surveys', { exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(moveDialog).toBeHidden()
    await expect(actionsFor(renamed)).toBeFocused()
    await actionsFor(renamed).click()
    await move.click()
    await expect(moveHere).toBeDisabled()
    await moveDialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await destinationPath.getByRole('button', { name: 'Library', exact: true }).click()
    await expect(moveHere).toBeDisabled()
    await moveDialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await moveDialog.getByRole('button', { name: 'Past surveys', exact: true }).click()
    await moveHere.click()
    await expect(card).toBeHidden()
    await page.getByRole('button', { name: 'Archive', exact: true }).click()
    await page.getByRole('button', { name: 'Past surveys', exact: true }).click()
    await expect(card).toBeVisible()
    await card.click()
    await expect(page).toHaveURL(new RegExp(`/app/${doc}/${first}$`))
    await expect(page.getByRole('button', { name: renamed, exact: true })).toBeVisible()
})

test('Library metadata shows a separator only when there is a second value', async ({
    page, context, request, baseURL,
}) => {
    const { doc, first, write } = notebook(request)
    const user = 'library-card-metadata-' + doc
    await write(user, 'Field notebook', 'Blank', [first])
    await signIn(context, baseURL!, user)
    await page.goto('/library')

    const metadata = page.locator('.wf-library-card-meta')
    const caption = metadata.locator('.wf-library-card-caption')
    await expect(metadata).toContainText('1 page')
    await expect(caption).toHaveCSS('border-inline-start-width', '1px')
    const sort = page.getByRole('button', { name: 'Sort documents' })
    await sort.click()
    await page.getByRole('menuitemradio', { name: 'Page count' }).click()
    await page.mouse.move(0, 0)
    await expect(sort).toHaveAttribute('aria-expanded', 'false')
    await expect(sort).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect.poll(() => sort.evaluate(button => getComputedStyle(button, '::after').content)).toBe('none')
    await expect(caption).toHaveCount(0)
    await expect(metadata).toHaveText('1 page')
})

test('light pages share header sizing and the notebook opens on the same background', async ({
    page, context, request, baseURL,
}) => {
    const { first, doc, write } = notebook(request)
    const user = 'shared-chrome-' + doc
    await write(user, 'Light notebook')
    await signIn(context, baseURL!, user)

    for (const [width, fontSize] of [[1440, '16px'], [390, '14px']] as const) {
        await page.setViewportSize({ width, height: 900 })
        for (const url of ['/', '/docs', '/install', '/settings', '/library']) {
            await page.goto(url)
            const header = page.getByRole('banner')
            await expect(header.getByRole('link', { name: 'Settings', exact: true })).toHaveCSS('font-size', fontSize)
            await expect(page.locator(':is(.wf-home, .wf-light-site, .wf-library)')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
            if (url === '/settings') {
                await expect(page.getByRole('main').getByRole('button', { name: /Sign out/ })).toHaveCSS('font-size', fontSize)
            }
        }
        const account = page.getByRole('navigation', { name: 'Library account' })
        await expect(account.getByRole('button', { name: 'Sign out' })).toHaveCSS('font-size', fontSize)
        if (width === 1440) await expect(account.getByText(user)).toHaveCSS('font-size', fontSize)
    }

    await page.getByRole('link', { name: 'Light notebook', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/app/${doc}/${first}$`))
    await expect(page.locator('.wf-editor-surface').first()).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(page.locator('.tl-background')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
})

test('Library levels share the compact toolbar and contain long names on a narrow screen', async ({
    page, context, request, baseURL,
}) => {
    const user = 'library-long-names-' + crypto.randomUUID()
    const folder = crypto.randomUUID()
    const nested = crypto.randomUUID()
    const folderName = 'Field notes from the northern shoreline and western watershed'
    const noteName = 'UnbrokenNotebookName'.repeat(7)
    const response = await request.put('/api/documents', { headers: auth(user), data: { documents: [
        { id: folder, name: folderName, type: 'folder', parent: '', pages: [] },
        { id: nested, name: 'Empty folder', type: 'folder', parent: folder, pages: [] },
        { id: crypto.randomUUID(), name: noteName, type: 'notebook', parent: folder, pages: [{ id: crypto.randomUUID() }] },
    ] } })
    expect(response.ok()).toBe(true)
    await signIn(context, baseURL!, user)
    await page.setViewportSize({ width: 320, height: 900 })
    await page.goto('/library')
    await page.addStyleTag({ content: 'html { font-size: 130%; }' })

    const tools = page.getByRole('group', { name: 'Library tools' })
    const checkLayout = async () => {
        await expect(tools.locator('svg')).toHaveCount(4)
        const create = tools.getByRole('button', { name: 'New notebook' })
        await expect(create).toHaveCSS('width', '44px')
        await expect(create.locator('svg')).toHaveCSS('width', '16px')
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    }

    await expect(page.getByRole('link', { name: 'Back to Home' })).toBeVisible()
    const folderButton = page.getByRole('button', { name: folderName, exact: true })
    const folderLabel = folderButton.getByText(folderName, { exact: true })
    await folderLabel.hover()
    await expect(folderLabel).toHaveAttribute('title', folderName)
    await expect(folderButton).toHaveText(folderName)
    await checkLayout()
    await folderButton.click()
    await expect(page.getByRole('heading', { name: folderName, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Back to Library' })).toBeVisible()
    await expect(page.getByRole('link', { name: noteName, exact: true }).getByText(noteName)).toHaveCSS('-webkit-line-clamp', '2')
    await checkLayout()
    await page.getByRole('button', { name: 'Empty folder', exact: true }).click()
    await expect(page.getByText('This folder is empty.')).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'Folder path' }).getByRole('button', { name: folderName })).toBeVisible()
    await checkLayout()
})

test('the empty Library can create and open a first notebook', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL!, 'metadata-empty-' + crypto.randomUUID())
    await page.goto('/library')
    await page.getByRole('button', { name: 'New notebook', exact: true }).click()
    const name = page.getByPlaceholder('Notebook name')
    await name.fill('First notebook')
    await name.press('Enter')
    await page.getByText('First notebook', { exact: true }).click()
    await expect(page.getByRole('button', { name: 'First notebook', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'reMarkable text' })).toBeVisible()
    await page.locator('.tl-canvas').click({ position: { x: 400, y: 180 } })
    await page.keyboard.press('t')
    await expect(page.getByTestId('tools.text')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Shift+T')
    await expect(page.locator('[data-shape-type="device-text"] .ProseMirror')).toBeFocused()
})

test('header arrows navigate adjacent pages and stop at notebook boundaries', async ({ page, context, request, baseURL }) => {
    const { doc, first, write } = notebook(request)
    const middle = crypto.randomUUID()
    const last = crypto.randomUUID()
    const user = 'page-navigation-' + doc
    await write(user, 'Notebook navigation', 'Blank', [first, middle, last])
    await signIn(context, baseURL!, user)
    await page.goto(`/app/${doc}/${middle}`)
    const navigation = page.getByRole('group', { name: 'Page navigation' })
    const previous = navigation.getByRole('link', { name: 'Previous page' })
    const next = navigation.getByRole('link', { name: 'Next page' })
    await previous.click()
    await expect(page).toHaveURL(`/app/${doc}/${first}`)
    await expect(previous).toHaveCount(0)
    await next.focus()
    await next.press('Enter')
    await expect(page).toHaveURL(`/app/${doc}/${middle}`)
    await next.click()
    await expect(page).toHaveURL(`/app/${doc}/${last}`)
    await expect(next).toHaveCount(0)
    await expect(previous).toHaveAttribute('href', `/app/${doc}/${middle}`)
    await navigation.getByRole('button', { name: 'Page 3' }).click()
    await expect(page.getByRole('navigation', { name: 'Pages' })).toBeVisible()
})
