import { expect, type Page } from '@playwright/test'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

// Inspect only record counts in this disposable profile, never notebook
// identifiers, account names, dates, keys or page contents.
async function activity(page: Page) {
    return page.evaluate(async () => {
        const name = (await indexedDB.databases()).find(db => db.name?.startsWith('weft-encrypted/'))?.name
        if (!name) throw Error('Missing browser journal')
        return new Promise<{ views: number; outgoing: number }>((resolve, reject) => {
            const open = indexedDB.open(name)
            open.onerror = () => reject(open.error)
            open.onsuccess = () => {
                const db = open.result
                const keys = db.transaction('pages').objectStore('pages').getAllKeys()
                db.close()
                keys.onerror = () => reject(keys.error)
                keys.onsuccess = () => resolve({
                    views: keys.result.filter(key => String(key).endsWith('/view')).length,
                    outgoing: keys.result.filter(key => String(key).startsWith('activity/')).length,
                })
            }
        })
    })
}

async function sort(page: Page, name: string) {
    await button(page, 'Sort documents').click()
    await page.getByRole('menuitemradio', { name }).click()
}

// Terminate the disposable Chromium renderer without running unload
// handlers. Firefox exercises the same path with an abrupt tab close.
async function loseTab(tab: Page) {
    if (tab.context().browser()?.browserType().name() === 'chromium') {
        const session = await tab.context().newCDPSession(tab)
        const crashed = tab.waitForEvent('crash')
        void session.send('Page.crash').catch(() => {})
        await crashed
    }
    await tab.close({ runBeforeUnload: false })
}

async function offlineText(tab: Page, text: string) {
    await tab.bringToFront()
    // Branch dialogs can restore keyboard focus to the header. Exercise
    // the visible tool and wait until this canvas owns the input.
    await button(tab, 'Text — T').click()
    await placeLabel(tab, text)
}

async function placeLabel(tab: Page, text: string, onFocus?: () => Promise<void>) {
    const box = (await canvas(tab).boundingBox())!
    await tab.mouse.click(box.x + box.width / 2, box.y + 260)
    const label = tab.locator('.tl-shape[data-shape-type=text]')
    await expect(label.locator('[contenteditable=true]')).toBeFocused()
    if (onFocus) {
        await onFocus()
        await expect(label.locator('[contenteditable=true]')).toBeFocused()
    }
    await tab.keyboard.type(text)
    await canvas(tab).click({ position: { x: 210, y: 340 } })
    await expect(label.locator('[contenteditable=true]')).toHaveCount(0)
    await expect(label.filter({ hasText: text })).toHaveText(text)
    await expect(tab.getByText('Saved in this browser.', { exact: true })).toBeVisible()
}

async function blockWrites(page: Page) {
    let count = 0
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/encrypted/**', async route => {
        const request = route.request()
        if (request.method() === 'PUT' || /\/(?:append|commit)$/.test(request.url())) {
            count++
            await waiting
        }
        await route.continue().catch(() => {})
    })
    return { release, count: () => count }
}

test('the first visible card takes a single click while the prior notebook upload stalls', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'First')
    await createItem(page, 'Second')
    const destination = await button(page, 'Second').getAttribute('href')
    await openNotebook(page, 'First')
    const gate = await blockWrites(page)
    try {
        await addText(page, 'Kept locally')
        await expect.poll(gate.count).toBeGreaterThan(0)
        await button(page, 'Close').click()
        // Locator.click() would mask an inert grid by waiting and retrying.
        const target = page.locator('.wf-library-card-link[href="' + destination + '"]')
        await target.waitFor({ state: 'visible', timeout: 2500 })
        const point = await target.evaluate(link => {
            const rect = link.getBoundingClientRect()
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, inert: !!link.closest('[inert]') }
        })
        expect(point.inert).toBe(false)
        await page.mouse.click(point.x, point.y)
        const feedback = page.getByRole('status').filter({ hasText: 'Opening Second' })
        await expect(feedback.or(canvas(page)).first()).toBeVisible({ timeout: 1000 })
        await expect(canvas(page)).toBeVisible()
        await expect.poll(() => page.url().includes(destination + '/')).toBe(true)
    } finally { gate.release() }
    await button(page, 'Close').click()
    await openNotebook(page, 'First')
    await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText('Kept locally')
})

test('a stalled cold open gives feedback, cancels, times out and retries without counting failed visits', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Cold')
    const peer = await browser.newPage()
    try {
        await peer.clock.install()
        await login(peer)
        await unlock(peer, code)
        let blocked = 0, release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        await peer.route('**/api/encrypted/**', async route => {
            if (!route.request().url().endsWith('/cover')) { blocked++; await gate }
            await route.continue().catch(() => {})
        })
        try {
            await button(peer, 'Cold').click()
            await expect(peer.getByRole('status').filter({ hasText: 'Opening Cold' })).toBeVisible({ timeout: 1000 })
            await expect.poll(() => blocked).toBeGreaterThan(0)
            await button(peer, 'Cancel').click()
            await expect(button(peer, 'Cold')).toBeVisible()
            await expect(button(peer, 'Retry opening')).toHaveCount(0)
            const prior = blocked
            await button(peer, 'Cold').click()
            await expect.poll(() => blocked).toBeGreaterThan(prior)
            await peer.clock.fastForward(21_000)
            await expect(peer.getByRole('alert')).toContainText('took too long')
            await expect(button(peer, 'Retry opening')).toBeVisible()
            expect(await activity(peer)).toEqual({ views: 0, outgoing: 0 })
        } finally { release() }
        await button(peer, 'Retry opening').click()
        await expect(canvas(peer)).toBeVisible()
        await expect.poll(async () => (await activity(peer)).views).toBe(1)
        await expect(peer.getByRole('alert')).toHaveCount(0)
    } finally { await peer.close() }
})

test('an offline foreground visit survives reload and sorts another profile without modifying the notebook', async ({ page, browser, context }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Earlier')
    await createItem(page, 'Later')
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await sort(peer, 'Last opened')
        const titles = peer.locator('.wf-library-card-title')
        await expect(titles).toHaveText(['Later', 'Earlier'])
        await sort(page, 'Last opened')
        await expect(page.locator('.wf-library-card-title')).toHaveText(['Later', 'Earlier'])
        await context.setOffline(true)
        await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }))
        await openNotebook(page, 'Earlier')
        expect(await activity(page)).toEqual({ views: 0, outgoing: 0 })
        await page.evaluate(() => {
            Reflect.deleteProperty(document, 'hidden')
            document.dispatchEvent(new Event('visibilitychange'))
        })
        await expect.poll(() => activity(page)).toEqual({ views: 1, outgoing: 1 })
        await button(page, 'Close').click()
        await expect(page.locator('.wf-library-card-title')).toHaveText(['Earlier', 'Later'])
        const writes = await blockWrites(page)
        try {
            await context.setOffline(false)
            await page.reload()
            await expect(page.locator('.wf-library-card-title')).toHaveText(['Earlier', 'Later'])
            await expect.poll(writes.count).toBeGreaterThan(0)
            expect(await activity(page)).toEqual({ views: 1, outgoing: 1 })
        } finally { writes.release() }
        await expect.poll(() => activity(page)).toEqual({ views: 1, outgoing: 0 })
        await peer.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await expect(titles).toHaveText(['Earlier', 'Later'])
        await peer.reload()
        await expect(titles).toHaveText(['Earlier', 'Later'])
        await sort(peer, 'Last modified')
        await expect(titles).toHaveText(['Later', 'Earlier'])
        expect(await activity(peer)).toEqual({ views: 0, outgoing: 0 })
    } finally { await peer.close() }
})

test('a known page link opens locally when encrypted reads stall after a wake', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Local')
    await openNotebook(page, 'Local')
    const url = page.url()
    await button(page, 'Close').click()
    await expect(button(page, 'Local')).toBeVisible()
    await page.goto('about:blank')
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/encrypted/**', async route => {
        await blocked
        await route.continue().catch(() => {})
    })
    try {
        await page.goto(url)
        await expect(canvas(page)).toBeVisible({ timeout: 3500 })
        await expect(page.locator('.wf-editor-opening')).toHaveCount(0)
        expect(page.url()).toBe(url)
    } finally { release() }
})

test('active search catches a typed column edit in another tab without reopening search or the notebook', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Study')
    const writer = await context.newPage()
    await writer.goto('/library')
    await openNotebook(writer, 'Study')
    await button(page, 'Search library').click()
    await page.getByRole('searchbox').fill('archipelago')
    await button(page, 'Search synced files').click()
    const match = page.getByRole('link', { name: 'Study, page 1' })
    await expect(page.getByText('No matches.', { exact: true })).toBeVisible()
    await writer.getByTestId('tools.device-text').click()
    await expect(writer.locator('[data-shape-type=device-text] .ProseMirror')).toBeFocused()
    await writer.keyboard.type('archipelago')
    await writer.keyboard.press('Escape')
    await expect(writer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await expect(match).toBeVisible()
    await writer.close()
    await expect(canvas(page)).toHaveCount(0)
})

// Delay the browser's next write lock after reading the sibling's
// journal. Forward the request unchanged, including its real callback.
function holdAdoption(tab: Page) {
    return tab.evaluateHandle(() => {
        const get = IDBObjectStore.prototype.get
        const resume = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>()
        const gate = { held: false, release() { resume.resolve(); return finished.promise } }
        IDBObjectStore.prototype.get = function (key) {
            if (this.transaction.mode === 'readonly' && typeof key === 'string' && key.includes('/save/')) {
                IDBObjectStore.prototype.get = get
                navigator.locks.request = new Proxy(navigator.locks.request, {
                    apply(request, locks, args) {
                        if (args[0] !== 'weft-key-change') return Reflect.apply(request, locks, args)
                        navigator.locks.request = request
                        gate.held = true
                        return resume.promise.then(() => Reflect.apply(request, locks, args)).finally(finished.resolve)
                    },
                })
            }
            return get.call(this, key)
        }
        return gate
    })
}

for (const closed of ['first', 'second']) test(`offline edits from both canvases survive losing the ${closed} tab`,
    async ({ page, context, browser }) => {
        const code = await createLibrary(page)
        await createItem(page, 'Shared')
        await openNotebook(page, 'Shared')
        const peer = await context.newPage()
        await peer.goto('/library')
        await openNotebook(peer, 'Shared')
        await context.setOffline(true)

        const labels = ['From the first tab', 'From the second tab']
        const gate = closed === 'first' ? await holdAdoption(peer) : undefined
        if (gate) await button(peer, 'Text — T').click()
        await offlineText(page, labels[0]!)
        if (gate) {
            await peer.bringToFront()
            await expect.poll(() => gate.evaluate(g => g.held)).toBe(true)
            await placeLabel(peer, labels[1]!, () => gate.evaluate(g => g.release()))
        } else await offlineText(peer, labels[1]!)
        const [lost, survivor] = closed === 'first' ? [page, peer] : [peer, page]
        await loseTab(lost)
        await survivor.bringToFront()
        await context.setOffline(false)
        const verify = async (tab: Page) => {
            const shapes = tab.locator('.tl-shape[data-shape-type=text]')
            await expect(shapes).toHaveCount(2, { timeout: 12_000 })
            for (const text of labels) await expect(shapes.filter({ hasText: text })).toHaveCount(1)
        }
        await verify(survivor)
        await expect(survivor.getByText('Synced with Weft.', { exact: true })).toBeVisible()

        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, 'Shared')
            await verify(fresh)
        } finally { await fresh.close() }
    })

test('a waking tab rechecks sign-out when a suspended page missed storage events', async ({ page, context }) => {
    await page.addInitScript(() => window.addEventListener('storage', event => event.stopImmediatePropagation(), true))
    await createLibrary(page)
    await createItem(page, 'Bound account')
    await openNotebook(page, 'Bound account')
    const settings = await context.newPage()
    await settings.goto('/settings')
    await button(settings, 'Sign out').click()
    await expect(settings.getByTestId('selfhost-password')).toBeVisible()
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await page.waitForURL('**/login', { timeout: 5000 })
    await expect(canvas(page)).toHaveCount(0)
})

async function reviewBranch(draft: Page) {
    await button(draft, 'Branches').click()
    await button(draft, 'Create branch').click()
    await draft.getByLabel('Branch name').fill('Review')
    await button(draft, 'Create branch').click()
    await expect(draft.getByRole('dialog')).toBeHidden()
    await expect(button(draft, 'Branches')).toContainText('Review')
    await expect(button(draft, 'Text — T')).toBeVisible()
    await expect(button(draft, 'Sync')).toBeEnabled()
    await expect(draft).toHaveURL(/\/branch\/[a-f0-9]{32}\//)
    return /\/branch\/([a-f0-9]{32})\//.exec(draft.url())![1]!
}

for (const closed of ['Main', 'Review']) test(`the surviving tab delivers the closed ${closed} edit without switching or merging`,
    async ({ page, context, browser }) => {
        const code = await createLibrary(page)
        await createItem(page, 'Book')
        await openNotebook(page, 'Book')
        const draft = await context.newPage()
        await draft.goto('/library')
        await openNotebook(draft, 'Book')
        const branch = await reviewBranch(draft)
        const directory = directoryId(page)
        await context.setOffline(true)
        await offlineText(page, 'Main only')
        await offlineText(draft, 'Private only')
        const [lost, survivor] = closed === 'Main' ? [page, draft] : [draft, page]
        const foreground = survivor.url()
        await loseTab(lost)
        await survivor.bringToFront()
        const delivered = new Set<string>()
        survivor.on('response', response => {
            if (response.ok() && notebookAppend(response.request(), directory))
                delivered.add(response.url().endsWith('/' + branch + '/append') ? 'private' : 'main')
        })
        await context.setOffline(false)
        await expect.poll(() => [...delivered].sort(), { timeout: 18_000 }).toEqual(['main', 'private'])
        expect(survivor.url()).toBe(foreground)
        const text = '.tl-shape[data-shape-type=text]'
        await expect(survivor.locator(text)).toHaveText(survivor === page ? 'Main only' : 'Private only')

        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, 'Book')
            await expect(fresh.locator(text)).toHaveText('Main only')
            await button(fresh, 'Branches').click()
            await button(fresh, 'Review').click()
            await expect(fresh.locator(text)).toHaveText('Private only')
        } finally { await fresh.close() }
    })

test('a private offline edit waits for explicit restoration of its archived branch', async ({ page, context, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Book')
    await openNotebook(page, 'Book')
    const branch = await reviewBranch(page)
    await context.setOffline(true)
    await offlineText(page, 'While away')
    await button(page, 'Close').click()
    await expect(button(page, 'Book')).toBeVisible()
    const other = await browser.newPage()
    try {
        await login(other)
        await unlock(other, code)
        await openNotebook(other, 'Book')
        await button(other, 'Branches').click()
        await button(other, 'Archive Review').click()
        await button(other, 'Archive branch').click()
        await expect(other.getByText(/Archived branches/)).toBeVisible()

        let attempts = 0
        page.on('request', request => {
            if (request.url().endsWith('/' + branch + '/append')) attempts++
        })
        await context.setOffline(false)
        await page.reload()
        await expect(page.getByText('Edits saved on this device. Weft will retry sync.')).toBeVisible()
        expect(attempts).toBe(0)
        await other.getByText(/Archived branches/).click()
        await button(other, 'Restore Review').click()
        await expect(button(other, 'Review')).toBeVisible()
        await page.bringToFront()
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await expect.poll(() => attempts, { timeout: 12_000 }).toBe(1)
        await expect(page.getByText('Edits saved on this device. Weft will retry sync.')).toBeHidden()
        await button(other, 'Review').click()
        await expect(other.locator('.tl-shape[data-shape-type=text]')).toHaveText('While away')
    } finally { await other.close() }
})

test('one unreadable outbox leaves other notebooks free to sync and keeps the original edit',
    async ({ page, browser, context }) => {
        const code = await createLibrary(page)
        await createItem(page, 'Held')
        await createItem(page, 'Healthy')
        await openNotebook(page, 'Held')
        const directory = directoryId(page)
        await context.setOffline(true)
        const write = async (text: string) => {
            await addText(page, text)
            await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
            await button(page, 'Close').click()
            await expect(button(page, 'Healthy')).toBeVisible()
        }
        await write('Recover me')
        // Keep the exact retry marker inside the disposable browser. Only
        // the one marker becomes unreadable, its signed body stays in place.
        const repair = await page.evaluateHandle(async () => {
            const get = <T>(read: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
                read.onsuccess = () => resolve(read.result)
                read.onerror = () => reject(read.error)
            })
            const name = (await indexedDB.databases()).find(db => db.name?.startsWith('weft-encrypted/'))?.name
            if (!name) throw Error('Missing browser journal')
            const db = await get(indexedDB.open(name))
            const keys = await get(db.transaction('pages').objectStore('pages').getAllKeys())
            const pending = keys.filter(key => String(key).startsWith('v3/send/'))
            if (pending.length !== 1) throw Error('Expected one pending edit')
            const marker = pending[0]!
            const prior = await get(db.transaction('pages').objectStore('pages').get(marker))
            const swap = (value: Uint8Array) => new Promise<void>((resolve, reject) => {
                const tx = db.transaction('pages', 'readwrite')
                tx.oncomplete = () => resolve()
                tx.onabort = () => reject(tx.error)
                tx.objectStore('pages').put(value, marker)
            })
            await swap(Uint8Array.of(255))
            return async () => { await swap(prior); db.close() }
        })
        await openNotebook(page, 'Healthy')
        await write('Send me')
        const delivered = new Set<string>()
        page.on('response', result => {
            if (notebookAppend(result.request(), directory) && result.ok()) delivered.add(result.url())
        })
        await context.setOffline(false)
        await expect.poll(() => delivered.size).toBe(1)
        const warning = page.getByText('Edits saved on this device. Weft will retry sync.')
        await expect(warning).toBeVisible()
        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, 'Healthy')
            const text = fresh.locator('.tl-shape[data-shape-type=text]')
            await expect(text).toHaveText('Send me')
            await button(fresh, 'Close').click()
            await repair.evaluate(restore => restore())
            await repair.dispose()
            await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
            await expect.poll(() => delivered.size, { timeout: 12_000 }).toBe(2)
            await expect(warning).toBeHidden()
            await openNotebook(fresh, 'Held')
            await expect(text).toHaveText('Recover me')
        } finally { await fresh.close() }
    })

async function cacheBranches(page: Page) {
    await reviewBranch(page)
    await button(page, 'Branches').click()
    await button(page, 'Main').click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(button(page, 'Branches')).toContainText('Main')
}

for (const review of ['History', 'Branches']) test(`an offline sibling publishes while ${review} stays open`,
    async ({ page, browser, context }) => {
        const code = await createLibrary(page)
        await createItem(page, 'Review')
        await createItem(page, 'Queued')
        await openNotebook(page, 'Review')
        if (review === 'Branches') await cacheBranches(page)
        await addText(page, 'Live page')
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await button(page, 'Close').click()
        await openNotebook(page, 'Queued')
        await context.setOffline(true)
        await offlineText(page, 'Offline edit')
        await button(page, 'Close').click()
        await openNotebook(page, 'Review')
        await button(page, review).click()
        const version = page.getByLabel('Page version', { exact: true })
        if (review === 'History') {
            await version.selectOption({ label: 'Version 1' })
            await expect(version.locator('option:checked')).toHaveText('Version 1')
        } else await expect(button(page, 'Review')).toBeVisible()

        // Leave the review undisturbed. No other tab can send this edit.
        const directory = directoryId(page)
        const sent = page.waitForResponse(r => r.ok() && notebookAppend(r.request(), directory), { timeout: 10_000 })
        await context.setOffline(false)
        await sent
        const reader = await browser.newPage()
        try {
            await login(reader)
            await unlock(reader, code)
            await openNotebook(reader, 'Queued')
            await expect(reader.locator('.tl-shape[data-shape-type=text]')).toHaveText('Offline edit')
        } finally { await reader.close() }
        const label = page.locator('.tl-shape[data-shape-type=text]:visible')
        if (review === 'History') {
            await expect(version.locator('option:checked')).toHaveText('Version 1')
            await expect(label).toHaveCount(0)
            await button(page, 'Back').click()
        } else await button(page, 'Close branches').click()
        await expect(label).toHaveText('Live page')
    })

test('Trash during branch review keeps the offline edit until the notebook is restored', async ({ page, browser, context }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Archived', 'folder')
    await button(page, 'Archived').click()
    await createItem(page, 'Draft')
    await openNotebook(page, 'Draft')
    await cacheBranches(page)
    const directory = directoryId(page)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await context.setOffline(true)
        await offlineText(page, 'Still mine')
        await button(page, 'Branches').click()
        await expect(button(page, 'Review')).toBeVisible()
        await button(peer, 'Actions for Archived').click()
        peer.once('dialog', dialog => dialog.accept())
        await peer.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click()
        await button(peer, 'Trash').click()
        await expect(button(peer, 'Restore Archived')).toBeEnabled()
        let sent = 0
        page.on('request', request => { if (notebookAppend(request, directory)) sent++ })
        await context.setOffline(false)
        await expect(page.getByText('Moved to Trash. Unsynced edits stay in this browser.')).toBeVisible()
        await expect(page.getByRole('dialog')).toBeHidden()
        expect(sent).toBe(0)
        await button(peer, 'Restore Archived').click()
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await button(peer, 'Back to Library').click()
        await button(peer, 'Archived').click()
        await openNotebook(peer, 'Draft')
        await expect(peer.locator('.tl-shape[data-shape-type=text]')).toHaveText('Still mine')
    } finally { await peer.close() }
})

async function createStream(page: Page, name: string): Promise<string> {
    const creating = page.waitForRequest('**/api/encrypted/v3/commit')
    await createItem(page, name)
    return (await creating).postDataJSON().items.find((item: { tag: string | null }) => item.tag === null).stream
}

test('an edit during a failed active inventory leaves a sibling free to upload', async ({ page, context, browser }) => {
    const code = await createLibrary(page)
    const active = await createStream(page, 'Foreground')
    const queued = await createStream(page, 'Queued')
    await openNotebook(page, 'Queued')
    await context.setOffline(true)
    await offlineText(page, 'Unrelated upload')
    await button(page, 'Close').click()
    await openNotebook(page, 'Foreground')
    const fail = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    let attempts = 0, delivered = false
    await page.route('**/' + active + '/inventory', async route => {
        if (++attempts === 1) {
            await fail.promise
            await route.fulfill({ status: 503 }).catch(() => {})
        } else {
            await resume.promise
            await route.continue().catch(() => {})
        }
    })
    page.on('response', response => {
        if (response.ok() && response.url().endsWith('/' + queued + '/append')) delivered = true
    })
    try {
        await context.setOffline(false)
        await expect.poll(() => attempts).toBe(1)
        await offlineText(page, 'Keep active')
        fail.resolve()
        await expect.poll(() => delivered).toBe(true)
        await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    } finally { fail.resolve(); resume.resolve() }
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const reader = await browser.newPage()
    try {
        await login(reader)
        await unlock(reader, code)
        const text = reader.locator('.tl-shape[data-shape-type=text]')
        await openNotebook(reader, 'Queued')
        await expect(text).toHaveText('Unrelated upload')
        await button(reader, 'Close').click()
        await openNotebook(reader, 'Foreground')
        await expect(text).toHaveText('Keep active')
    } finally { await reader.close() }
})

for (const throttled of [false, true]) test(throttled
    ? 'a stalled sibling cannot turn a rejected foreground probe into a per-stroke retry'
    : 'a stalled sibling yields to active ink and resumes its exact offline save', async ({ page, browser, context }) => {
    const code = await createLibrary(page)
    const stalled = await createStream(page, 'Stalled')
    const foreground = await createStream(page, 'Foreground')
    const peer = await browser.newPage()
    const delayed = Promise.withResolvers<void>()
    const visit = Promise.withResolvers<void>(), incoming = Promise.withResolvers<void>()
    const releaseSecond = Promise.withResolvers<void>()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Foreground')
        await openNotebook(page, 'Stalled')
        await context.setOffline(true)
        await offlineText(page, 'Preserved offline')
        await button(page, 'Close').click()
        await openNotebook(page, 'Foreground')
        let waiting = 0, interrupted = 0, reads = 0, secondHeld = false
        let uploaded = 0, echoed = 0
        page.on('request', request => {
            if (request.url().endsWith('/' + stalled + '/append')) uploaded++
            if (request.url().endsWith('/' + foreground + '/append')) echoed++
        })
        // Observe the actual notebook feed. Wait for the third notification
        // before releasing the older reply, regardless of network timing.
        await page.evaluate(id => {
            const fetch = window.fetch.bind(window)
            window.fetch = async (...args) => {
                const response = await fetch(...args)
                if (response.ok && response.url.endsWith('/' + id + '/events')) {
                    let pending = ''
                    void response.clone().body!.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
                        write(chunk) {
                            const frames = (pending + chunk).split('\n\n')
                            pending = frames.pop()!
                            if (frames.some(frame => frame.startsWith('data: changed')))
                                document.body.dataset.pageChanged = 'yes'
                        },
                    })).catch(() => {}) // navigation cancels the stream
                }
                return response
            }
        }, foreground)
        page.on('requestfailed', request => {
            if (request.url().endsWith('/' + stalled + '/inventory')) interrupted++
        })
        await page.route('**/' + stalled + '/inventory', async route => {
            waiting++
            await delayed.promise
            await route.continue().catch(() => {})
        })
        // Finish the encrypted last-opened batch while a page read is in
        // flight. The directory objects change, the registration does not.
        await page.route('**/api/encrypted/v3/commit', async route => {
            await visit.promise
            await route.continue().catch(() => {})
        })
        await page.route('**/' + foreground + '/inventory', async route => {
            if (waiting) {
                reads++
                if (reads === 2) {
                    const response = await route.fetch()
                    secondHeld = true
                    await releaseSecond.promise
                    if (throttled) return route.fulfill({ status: 429, body: '' })
                    return route.fulfill({ response })
                }
                await incoming.promise
            }
            await route.continue().catch(() => {})
        })
        await context.setOffline(false)
        await expect.poll(() => waiting).toBe(1)
        const text = '.tl-shape[data-shape-type=text]'
        await addText(peer, 'Incoming')
        await expect.poll(() => reads).toBe(1)
        visit.resolve()
        await expect.poll(() => activity(page), { timeout: 3000 }).toEqual({ views: 2, outgoing: 0 })
        incoming.resolve()
        // The sibling still has no reply. Waiting for the old, shared 20 s
        // deadline would leave the active page stale.
        await expect(page.locator(text)).toHaveText('Incoming', { timeout: 6000 })
        const send = async (label: string, y: number) => {
            await page.evaluate(() => { delete document.body.dataset.pageChanged })
            const next = peer.waitForResponse(r => r.ok() && r.url().endsWith('/' + foreground + '/append'))
            await peer.keyboard.press('t')
            await canvas(peer).click({ position: { x: 350, y } })
            await peer.keyboard.type(label)
            await peer.keyboard.press('Escape')
            await next
            await page.waitForFunction(() => document.body.dataset.pageChanged, undefined, { timeout: 3000 })
        }
        await send('Follow-up', 400)
        await expect.poll(() => secondHeld).toBe(true)
        await send('During read', 520)
        expect(reads).toBe(2)
        releaseSecond.resolve()
        const labels = async (tab: Page) => {
            const expected = ['Incoming', 'Follow-up', 'During read']
            if (throttled) expected.push('After limit', 'One more')
            await expect(tab.locator(text)).toHaveCount(expected.length)
            for (const label of expected) {
                const shape = tab.locator(text).filter({ hasText: label })
                await expect(shape).toHaveText(label)
                await expect(shape).toBeVisible()
            }
        }
        if (throttled) {
            // A rejected inventory cannot certify the page. A fresh hint
            // still gets a normal policy-checked exchange after the drain.
            await expect(page.locator(text)).toHaveCount(1)
            await send('After limit', 160)
            await send('One more', 590)
            expect(reads).toBe(2)
        } else {
            await labels(page)
            expect(reads).toBe(3)
        }
        expect(uploaded).toBe(0)
        expect(waiting).toBe(1)
        const accepted = page.waitForResponse(r => r.url().endsWith('/' + stalled + '/append') && r.ok())
        delayed.resolve()
        await accepted
        expect(interrupted).toBe(0)
        await labels(page)
        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, 'Stalled')
            await expect(fresh.locator(text)).toHaveText('Preserved offline')
            await button(fresh, 'Close').click()
            await openNotebook(fresh, 'Foreground')
            await labels(fresh)
        } finally { await fresh.close() }
        expect(uploaded).toBe(1)
        expect(echoed).toBe(0)
    } finally {
        visit.resolve()
        incoming.resolve()
        releaseSecond.resolve()
        delayed.resolve()
        await peer.close()
    }
})

test('damaged activity stays isolated across restart and two rejected directory writes', async ({ page, context, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Second')
    await createItem(page, 'First')
    await createItem(page, 'Archived', 'folder')
    await button(page, 'Archived').click()
    await createItem(page, 'Held')
    await button(page, 'Back to Library').click()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await context.setOffline(true)
        await openNotebook(page, 'First')
        await expect.poll(() => activity(page)).toEqual({ views: 1, outgoing: 1 })
        await button(page, 'Close').click()
        // One damaged packet and an older availability record without holders
        // in this test's disposable browser journal. Neither grants a visit.
        await page.evaluate(async () => {
            const name = (await indexedDB.databases()).find(db => db.name?.startsWith('weft-encrypted/'))!.name!
            await new Promise<void>((resolve, reject) => {
                const open = indexedDB.open(name)
                open.onerror = () => reject(open.error)
                open.onsuccess = () => {
                    const db = open.result
                    const tx = db.transaction('pages', 'readwrite')
                    const store = tx.objectStore('pages')
                    const keys = store.getAllKeys()
                    keys.onsuccess = () => {
                        store.put(Uint8Array.of(0), keys.result.find(k => String(k).startsWith('activity/'))!)
                        store.put(new TextEncoder().encode('{"plans":{},"status":{}}'), 'availability/' + location.origin)
                    }
                    tx.oncomplete = () => resolve()
                    tx.onabort = () => reject(tx.error)
                    db.close()
                }
            })
        })
        await button(page, 'Archived').click()
        await openNotebook(page, 'Held')
        await expect.poll(() => activity(page)).toEqual({ views: 2, outgoing: 2 })
        await button(page, 'Close').click()
        await button(page, 'Back to Library').click()
        await openNotebook(page, 'Second')
        await expect.poll(() => activity(page)).toEqual({ views: 3, outgoing: 3 })
        await button(page, 'Close').click()
        await page.goto('about:blank')
        await context.setOffline(false)
        const statuses: number[] = []
        await page.route('**/api/encrypted/v3/commit', async route => {
            if (!statuses.length) {
                await button(peer, 'Actions for Archived').click()
                peer.once('dialog', dialog => dialog.accept())
                const trashed = peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
                await peer.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click()
                await trashed
            } else if (statuses.length === 1) await createItem(peer, 'Race', 'folder')
            const response = await route.fetch()
            statuses.push(response.status())
            await route.fulfill({ response })
        })
        await page.goto('/library')
        await expect.poll(() => statuses, { timeout: 12_000 }).toEqual([412, 412, 200])
        await expect.poll(() => activity(page)).toEqual({ views: 3, outgoing: 2 })
        await peer.reload()
        await sort(peer, 'Last opened')
        await expect(button(peer, 'Race')).toBeVisible()
        await expect(peer.locator('.wf-library-card-title')).toHaveText(['Second', 'First'])
        // The other two markers survive. Only restoration makes the
        // archived one eligible. A new visit replaces the damaged packet.
        await button(peer, 'Trash').click()
        await button(peer, 'Restore Archived').click()
        await expect.poll(() => activity(page)).toEqual({ views: 3, outgoing: 1 })
        await openNotebook(page, 'First')
        await expect.poll(() => activity(page)).toEqual({ views: 3, outgoing: 0 })
    } finally { await peer.close() }
})

test('a hidden tab retries the same visit after two consecutive pairs of directory races', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Notebook')
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        const commits: number[] = []
        await page.route('**/api/encrypted/v3/commit', async route => {
            if (!commits.length) await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true })
                document.dispatchEvent(new Event('visibilitychange'))
            })
            if (commits.length < 4) await createItem(peer, 'Race ' + commits.length, 'folder')
            const response = await route.fetch()
            commits.push(response.status())
            await route.fulfill({ response })
        })
        await openNotebook(page, 'Notebook')
        await expect.poll(() => commits, { timeout: 20_000 }).toEqual([412, 412, 412, 412, 200])
        await expect.poll(() => activity(page)).toEqual({ views: 1, outgoing: 0 })
        expect(await page.evaluate(() => document.hidden)).toBe(true)
    } finally { await peer.close() }
})

for (const slow of ['active', 'sibling'])
test(`a timed-out ${slow} inventory yields to a closed save after a fresh directory check`, async ({ page, context, browser }) => {
    const code = await createLibrary(page)
    const stalled = await createStream(page, 'Stalled')
    const healthy = await createStream(page, 'Healthy')
    await openNotebook(page, 'Stalled')
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await expect(synced).toBeVisible()
    await button(page, 'Close').click()
    await openNotebook(page, 'Healthy')
    await expect(synced).toBeVisible()
    await context.setOffline(true)
    await offlineText(page, 'Survive the stall')
    await button(page, 'Close').click()
    await openNotebook(page, 'Stalled')
    // A complete inline directory response can renew the idle alarm.
    // Let the real deadline expire. A second trip through the same
    // stalled inventory would consume another full 20 seconds.
    const directory = directoryId(page)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let stalls = 0, refreshed = false
    await page.route('**/' + stalled + '/inventory', async route => {
        if (slow === 'sibling' && !stalls) return route.continue()
        stalls++
        await held
        await route.continue().catch(() => {})
    })
    // A successful foreground request can still leave too little of the
    // shared deadline for the first sibling transfer. Expire it there.
    if (slow === 'sibling') await page.route('**/' + healthy + '/inventory', async route => {
        stalls++
        await held
        await route.continue().catch(() => {})
    }, { times: 1 })
    const accepted: boolean[] = []
    page.on('response', response => {
        if (stalls && response.ok() && response.url().endsWith('/' + directory + '/inventory')) refreshed = true
        if (response.ok() && notebookAppend(response.request(), directory)) accepted.push(refreshed)
    })
    const peer = await browser.newPage()
    try {
        await context.setOffline(false)
        await expect.poll(() => stalls).toBeGreaterThan(0)
        await expect.poll(() => accepted, { timeout: 28_500 }).toEqual([true])
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Healthy')
        await expect(peer.locator('.tl-shape[data-shape-type=text]')).toHaveText('Survive the stall')
        await expect(synced).toBeHidden()
    } finally { release(); await peer.close() }
    await expect(synced).toBeVisible()
    expect(accepted).toEqual([true])
})

test('manual Sync leaves the editor usable before the first byte and Close cancels the transfer', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Interactive')
    await openNotebook(page, 'Interactive')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await page.evaluate(id => {
        window.fetch = new Proxy(window.fetch, { async apply(request, target, args: Parameters<typeof fetch>) {
            if (String(args[0]).endsWith('/' + id + '/inventory') && !document.body.dataset.waiting) {
                const signal = args[1]!.signal!
                document.body.dataset.waiting = 'yes'
                await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
                document.body.dataset.stopped = 'yes'
                signal.throwIfAborted()
            }
            return Reflect.apply(request, target, args)
        } })
    }, directoryId(page))
    await button(page, 'Sync').click()
    await page.waitForFunction(() => document.body.dataset.waiting)
    await expect(button(page, 'Close')).toBeEnabled({ timeout: 2000 })
    expect(await canvas(page).evaluate(el => el.closest('[inert]') === null)).toBe(true)
    await button(page, 'Close').click()
    await page.waitForFunction(() => document.body.dataset.stopped, undefined, { timeout: 2000 })
    await expect(button(page, 'Actions for Interactive')).toBeVisible()
})

for (const manual of [false, true])
test('a slow directory download keeps its progress' + (manual ? ' during manual Sync' : ' while an edit waits to send'), async ({ page, browser, context }) => {
    const code = await createLibrary(page)
    const notebook = await createStream(page, 'Testing')
    await openNotebook(page, 'Testing')
    const directory = directoryId(page)
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await expect(synced).toBeVisible()
    await context.setOffline(true)
    await offlineText(page, 'Hello after reconnect')
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await createItem(peer, 'New on another device')
        await page.bringToFront()
        // Force ordinary range paging, as for a prefix older than 16 saves.
        await page.route('**/' + directory + '/inventory', route => {
            const headers = route.request().headers()
            delete headers['x-weft-have']
            return route.continue({ headers })
        })
        // Slow only the body of the real signed directory response. The
        // first bytes and the tail each arrive within the idle allowance,
        // but the complete transfer takes longer than the old fixed limit.
        await page.evaluate(id => {
            const timeout = AbortSignal.timeout.bind(AbortSignal)
            AbortSignal.timeout = ms => timeout(ms === 20_000 ? 1500 : ms)
            window.fetch = new Proxy(window.fetch, { async apply(request, target, args: Parameters<typeof fetch>) {
                const response: Response = await Reflect.apply(request, target, args)
                if (!response.url.endsWith('/' + id + '/read') || !response.ok) return response
                const bytes = new Uint8Array(await response.arrayBuffer())
                const signal = args[1]?.signal
                return new Response(new ReadableStream({
                    async start(controller) {
                        for (const part of [bytes.subarray(0, 128), bytes.subarray(128)]) {
                            await new Promise(resolve => setTimeout(resolve, 900))
                            signal?.throwIfAborted()
                            controller.enqueue(part)
                            document.body.dataset.receiving = 'yes'
                        }
                        controller.close()
                    },
                }), response)
            } })
        }, directory)
        let downloads = 0
        page.on('request', req => { if (req.url().endsWith('/' + directory + '/read')) downloads++ })
        const confirmed = page.waitForResponse(r => r.url().endsWith('/' + notebook + '/append') && r.ok(), { timeout: 9000 })
        await context.setOffline(false)
        if (manual) {
            await page.waitForFunction(() => document.body.dataset.receiving)
            await button(page, 'Sync').click()
            await expect(canvas(page)).toBeVisible()
        }
        await confirmed
        await expect(synced).toBeVisible()
        expect(downloads).toBe(1)
        await openNotebook(peer, 'Testing')
        await expect(peer.locator('.tl-shape[data-shape-type=text]')).toHaveText('Hello after reconnect')
    } finally { await peer.close() }
})
