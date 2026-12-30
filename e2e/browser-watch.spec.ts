import { expect, type Browser, type Page, type Route } from '@playwright/test'
import { flowSeeds } from '../scripts/flow-seeds'
import { directoryId, notebookAppend } from './v3'
import { button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

type Probe = {
    bookReads: number, bookReplies: number, appends: number,
    active: number, opened: number, aborted: number, pulls: number, changed: number, writes: number, notebookChanges: number, unsafe: boolean,
    hold: false | 'directory' | 'inventory' | 'append', expire?: () => void, held: boolean, last: number, mock: 'none' | 'wire' | 'deny',
    send?: (wire: string) => void, bookSend?: (wire: string) => void, release?: () => void, unavailable?: 'directory' | 'notebook'
}
declare global { interface Window { weftWatch: Probe } }

// Keep only counters. No credentials, notebook IDs or encrypted responses
// leave the disposable browser. All ordinary requests still use the PG relay.
async function observe(page: Page, mock: Probe['mock'] = 'none') {
    await page.addInitScript(mock => {
        const probe: Probe = window.weftWatch = {
            bookReads: 0, bookReplies: 0, appends: 0,
            active: 0, opened: 0, aborted: 0, pulls: 0, changed: 0, writes: 0, notebookChanges: 0, unsafe: false,
            hold: false, held: false, last: Date.now(), mock,
        }
        const fetch = window.fetch.bind(window)
        window.fetch = (async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href)
            const match = /^\/api\/encrypted\/v3\/([a-f0-9]{32})\/(events|inventory|append)$/.exec(url.pathname)
            if (!match) return fetch(input, init)
            if (match[2] !== 'events') {
                const root = match[1] === location.hash.slice(1).split('/')[0]
                if (!root && match[2] === 'append') probe.appends++
                if (match[2] === 'inventory') {
                    probe.last = Date.now()
                    probe.pulls++
                    if (!root) probe.bookReads++
                    if (probe.unavailable === (root ? 'directory' : 'notebook')) return new Response(null, { status: 503 })
                }
                const response = await fetch(input, init)
                if (response.ok && !root && match[2] === 'inventory') probe.bookReplies++
                if (response.ok && (root ? probe.hold === 'directory' && match[2] === 'inventory' : probe.hold === match[2])) {
                    probe.hold = false
                    probe.held = true
                    try {
                        await new Promise<void>(resolve => {
                            init?.signal?.throwIfAborted()
                            probe.release = resolve
                            init?.signal?.addEventListener('abort', () => resolve(), { once: true })
                        })
                        init?.signal?.throwIfAborted()
                    } finally { probe.held = false }
                }
                return response
            }
            probe.opened++
            probe.unsafe ||= !!url.search || !!url.username || !!url.password || !init?.signal ||
                init.credentials !== 'omit' || init.redirect !== 'error' || !new Headers(init.headers).has('authorization')
            if (probe.mock === 'deny') return new Response('', { status: 401 })
            const response = probe.mock === 'wire' ? new Response(new ReadableStream({
                start(controller) {
                    probe.send = wire => controller.enqueue(new TextEncoder().encode(wire))
                    if (match[1] !== location.hash.slice(1).split('/')[0]) probe.bookSend = probe.send
                    probe.send(': connected\n\n')
                },
            }), { headers: { 'Content-Type': 'text/event-stream' } }) : await fetch(input, init)
            if (!response.ok || !response.body || init?.signal?.aborted) return response
            probe.active++
            init?.signal?.addEventListener('abort', () => { probe.active--; probe.aborted++ }, { once: true })
            const decoder = new TextDecoder()
            const body = response.body.pipeThrough(new TransformStream({
                transform(chunk, output) {
                    if (decoder.decode(chunk, { stream: true }).includes('changed')) {
                        probe.changed++
                        if (match[1] !== location.hash.slice(1).split('/')[0]) probe.notebookChanges++
                    }
                    output.enqueue(chunk)
                },
            }))
            return new Response(body, { status: response.status, headers: response.headers })
        }) as typeof window.fetch
    }, mock)
}

const count = (page: Page, name: keyof Pick<Probe, 'active' | 'opened' | 'aborted' | 'pulls' | 'changed' | 'writes' | 'notebookChanges' | 'bookReads' | 'bookReplies' | 'appends'>) =>
    page.evaluate(name => window.weftWatch[name], name)

async function feeds(page: Page, total: number) {
    await expect.poll(() => count(page, 'active')).toBe(total)
    expect(await page.evaluate(() => window.weftWatch.unsafe)).toBe(false)
}
async function quiet(page: Page) {
    await expect.poll(() => page.evaluate(() => Date.now() - window.weftWatch.last), { timeout: 10_000 }).toBeGreaterThan(1500)
}

// The previous response can still be held when the next hold is armed.
async function held(page: Page, timeout = 5000) {
    await expect.poll(() => page.evaluate(() => window.weftWatch.held && !window.weftWatch.hold), { timeout }).toBe(true)
}

async function holdRead(page: Page, request: 'directory' | 'inventory') {
    return page.evaluate(request => {
        const { bookReads, bookReplies, appends } = window.weftWatch
        window.weftWatch.hold = request
        return { bookReads, bookReplies, appends }
    }, request)
}

async function holdUntilDeadline(page: Page) {
    await page.evaluate(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal)
        AbortSignal.timeout = ms => {
            if (ms !== 20_000) return timeout(ms)
            AbortSignal.timeout = timeout
            const pass = new AbortController()
            window.weftWatch.expire = () => pass.abort(new DOMException('Expired', 'TimeoutError'))
            return pass.signal
        }
        window.weftWatch.hold = 'directory'
    })
}

async function show(page: Page, visible: boolean) {
    await page.evaluate(visible => {
        if (visible) Reflect.deleteProperty(document, 'hidden')
        else Object.defineProperty(document, 'hidden', { value: true, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
    }, visible)
}

async function countOutboxWrites(page: Page) {
    await page.evaluate(() => {
        const add = IDBObjectStore.prototype.add
        const directory = 'v3/send/' + location.hash.slice(1).split('/')[0] + '/'
        IDBObjectStore.prototype.add = function (value, key) {
            if (typeof key === 'string' && key.startsWith('v3/send/') && !key.startsWith(directory))
                this.transaction.addEventListener('complete', () => window.weftWatch.writes++)
            return add.call(this, value, key)
        }
    })
}

async function writeLabel(page: Page, text: string, y: number) {
    await button(page, 'Text — T').click()
    const box = (await canvas(page).boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + y)
    const shape = page.locator('.tl-shape[data-shape-type=text]')
    await expect(shape.locator('[contenteditable=true]')).toBeFocused()
    await page.keyboard.type(text)
    await canvas(page).click({ position: { x: 210, y: 340 } })
    await expect(shape.locator('[contenteditable=true]')).toHaveCount(0)
    await expect(shape.filter({ hasText: text })).toHaveText(text)
}

async function label(page: Page, text: string) {
    await writeLabel(page, text, 260)
    await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText(text)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
}

async function checkFreshReader(browser: Browser, code: string, name: string, text: string) {
    const reader = await browser.newPage()
    try {
        await login(reader)
        await unlock(reader, code)
        await openNotebook(reader, name)
        await expect(reader.locator('.tl-shape[data-shape-type=text]')).toHaveText(text)
    } finally { await reader.close() }
}

test('three visible tabs without Web Locks leave connections for edits and poll for updates', async ({ page, context, browser }) => {
    await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }))
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Shared')
    await openNotebook(page, 'Shared')
    const tabs = [page]
    for (let i = 0; i < 2; i++) {
        const tab = await context.newPage()
        await observe(tab)
        await tab.goto('/library')
        await openNotebook(tab, 'Shared')
        tabs.push(tab)
    }
    const before = await count(tabs[2]!, 'pulls')
    await countOutboxWrites(page)
    const directory = directoryId(page)
    let accepted = false
    context.on('response', r => { if (r.ok() && notebookAppend(r.request(), directory)) accepted = true })
    await writeLabel(page, 'Staged text', 260)
    await expect.poll(async () => ({
        committed: await count(page, 'writes') > 0,
        accepted,
        synced: await page.getByText('Synced with Weft.', { exact: true }).isVisible(),
    }), { timeout: 5000 }).toEqual({ committed: true, accepted: true, synced: true })
    await expect.poll(() => count(tabs[2]!, 'pulls'), { timeout: 12_000 }).toBeGreaterThan(before)
    for (const tab of tabs) {
        expect(await count(tab, 'opened')).toBe(0)
        await expect(tab.locator('.tl-shape[data-shape-type=text]')).toHaveText('Staged text', { timeout: 12_000 })
    }
    await checkFreshReader(browser, code, 'Shared', 'Staged text')
})

test('a receipt that arrives during a pointer gesture is rechecked when the gesture ends', async ({ page, context, browser }) => {
    await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }))
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'While pointing')
    await openNotebook(page, 'While pointing')
    const directory = directoryId(page)
    await page.evaluate(() => { window.weftWatch.hold = 'append' })
    const accepted = page.waitForResponse(r => r.ok() && notebookAppend(r.request(), directory))
    await writeLabel(page, 'On the move', 260)
    await accepted
    await held(page)
    const box = (await canvas(page).boundingBox())!
    await page.mouse.move(box.x + 145, box.y + 360)
    await page.mouse.down()
    const seen = await count(page, 'pulls')
    await page.evaluate(() => window.weftWatch.release!())
    await expect.poll(() => count(page, 'pulls')).toBeGreaterThan(seen)
    await quiet(page)
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    let rechecked = false
    page.on('response', r => {
        const match = /^\/api\/encrypted\/v3\/([a-f0-9]{32})\/inventory$/.exec(new URL(r.url()).pathname)
        if (match && match[1] !== directory && r.ok()) rechecked = true
    })
    await page.mouse.up()
    await expect.poll(async () => ({
        rechecked, synced: await page.getByText('Synced with Weft.', { exact: true }).isVisible(),
    }), { timeout: 2500 }).toEqual({ rechecked: true, synced: true })
    await checkFreshReader(browser, code, 'While pointing', 'On the move')
})

test('simultaneous tabs share owner connections, hand off on hide, and stop offline or in Settings',
    async ({ page, context }) => {
        await observe(page)
        await createLibrary(page)
        await createItem(page, 'Live')
        await openNotebook(page, 'Live')
        await feeds(page, 2)
        const peer = await context.newPage()
        await observe(peer)
        await peer.goto('/library')
        await openNotebook(peer, 'Live')
        await feeds(peer, 0)
        await show(page, false)
        await feeds(page, 0)
        await feeds(peer, 2)
        expect(await count(page, 'aborted')).toBeGreaterThanOrEqual(2)
        await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await context.setOffline(true)
        await feeds(peer, 0)
        await expect(peer.getByText('Editing offline.', { exact: true })).toBeVisible()
        await context.setOffline(false)
        await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await feeds(peer, 2)
        await feeds(page, 0)
        await button(peer, 'Close').click()
        await feeds(peer, 1)
        await peer.getByRole('link', { name: 'Settings' }).click()
        await expect(button(peer, 'Sign out')).toBeVisible()
        await feeds(peer, 0)
        await show(page, true)
        await feeds(page, 2)
        await button(peer, 'Sign out').click()
        await page.waitForURL('**/login')
        await feeds(page, 0)
    })

test('offline siblings hand off verified edits on the open canvas without interrupting input', async ({ page, context, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Offline')
    await openNotebook(page, 'Offline')
    await label(page, 'Base')
    const peer = await context.newPage()
    await observe(peer)
    await peer.goto('/library')
    await openNotebook(peer, 'Offline')
    const synced = (tab: Page) => tab.getByText('Synced with Weft.', { exact: true })
    const shape = (tab: Page, text: string) => tab.locator('.tl-shape[data-shape-type=text]').filter({ hasText: text })
    await expect(shape(peer, 'Base')).toHaveText('Base')
    await expect(synced(peer)).toBeVisible()
    // Lose the connection during a notebook pull. Its late rejection
    // must not leave the editor showing a network error while offline.
    const directory = directoryId(page)
    const inventory = (url: URL) => url.pathname.endsWith('/inventory') && !url.pathname.includes('/' + directory + '/')
    const failed = page.waitForEvent('requestfailed', request => inventory(new URL(request.url())))
    await page.route(inventory, async route => {
        await context.setOffline(true)
        await route.abort('internetdisconnected')
    }, { times: 1 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await failed
    for (const tab of [page, peer]) {
        await feeds(tab, 0)
        await countOutboxWrites(tab)
        await expect(tab.getByText('Editing offline.', { exact: true })).toBeVisible()
    }
    let requests = 0
    context.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests++ })
    const write = async (text: string, y: number) => {
        const before = await count(page, 'writes')
        await writeLabel(page, text, y)
        await expect.poll(() => count(page, 'writes')).toBeGreaterThan(before)
    }

    // A slow local read must still be adopted after the network deadline.
    await peer.evaluate(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal)
        AbortSignal.timeout = ms => !navigator.onLine && ms === 20_000 ? AbortSignal.abort() : timeout(ms)
    })
    await write('Visible', 160)
    await expect(shape(peer, 'Visible')).toHaveText('Visible', { timeout: 3000 })
    expect(await count(peer, 'writes')).toBe(0)
    await expect(synced(peer)).toBeHidden()

    // Interrupt one real read. Subsequent handoffs must preserve input
    // even after the receiving tab has read the sibling's save body.
    await peer.evaluate(() => {
        const get = IDBObjectStore.prototype.get
        let interrupt = true
        IDBObjectStore.prototype.get = function (key) {
            const request = get.call(this, key)
            const tx = this.transaction
            if (tx.mode === 'readonly' && typeof key === 'string' && key.includes('/save/')) {
                if (interrupt) {
                    interrupt = false
                    tx.addEventListener('abort', () => document.body.dataset.interrupted = 'yes')
                    tx.abort()
                } else tx.addEventListener('complete', () => document.body.dataset.replayed = 'yes')
            }
            return request
        }
    })
    await write('Retry', 310)
    await expect(peer.locator('body')).toHaveAttribute('data-interrupted', 'yes')
    await expect(shape(peer, 'Retry')).toHaveText('Retry', { timeout: 3000 })

    const defer = async (text: string, y: number, release: () => Promise<void>) => {
        await peer.evaluate(() => { delete document.body.dataset.replayed })
        await write(text, y)
        await expect(peer.locator('body')).toHaveAttribute('data-replayed', 'yes')
        await expect(shape(peer, text)).toHaveCount(0)
        await release()
        await expect(shape(peer, text)).toHaveText(text, { timeout: 3000 })
    }
    const box = (await canvas(peer).boundingBox())!
    await peer.mouse.move(box.x + 150, box.y + 340)
    await peer.mouse.down()
    await defer('Pressed', 210, () => peer.mouse.up())

    await button(peer, 'Page 1').click()
    await defer('Picking', 420, async () => {
        await expect(peer.getByRole('navigation', { name: 'Pages' })).toBeVisible()
        await peer.keyboard.press('Escape')
    })

    await button(peer, 'Text — T').click()
    await peer.mouse.click(box.x + box.width / 2, box.y + 370)
    const input = peer.locator('.tl-shape[data-shape-type=text] [contenteditable=true]')
    await expect(input).toBeFocused()
    await peer.keyboard.type('My')
    // Let the other canvas adopt the first part before clicking on it.
    await expect(shape(page, 'My')).toHaveText('My', { timeout: 3000 })
    await expect(input).toBeFocused()
    await defer('Remote', 470, async () => {
        await expect(input).toBeFocused()
        await peer.keyboard.type(' draft')
        await canvas(peer).click({ position: { x: 210, y: 340 } })
    })
    await expect(shape(page, 'My draft')).toHaveText('My draft', { timeout: 3000 })

    // Receiving another tab's edit must never add another write.
    const localWrites = await count(peer, 'writes')
    expect(localWrites).toBeGreaterThan(0)
    await show(peer, false)
    await write('While hidden', 560)
    await show(peer, true)
    await expect(shape(peer, 'While hidden')).toHaveText('While hidden', { timeout: 3000 })
    await expect(synced(peer)).toBeHidden()
    await expect(synced(page)).toBeHidden()
    expect(await count(peer, 'writes')).toBe(localWrites)
    expect(requests).toBe(0)
    await page.close()
    await context.setOffline(false)
    await expect(synced(peer)).toBeVisible({ timeout: 12_000 })
    const fresh = await browser.newPage()
    try {
        await login(fresh)
        await unlock(fresh, code)
        await openNotebook(fresh, 'Offline')
        for (const tab of [peer, fresh]) {
            await expect(tab.locator('.tl-shape[data-shape-type=text]')).toHaveCount(8)
            for (const text of ['Base', 'Visible', 'Retry', 'Pressed', 'Picking', 'Remote', 'My draft', 'While hidden'])
                await expect(shape(tab, text)).toHaveText(text)
        }
    } finally { await fresh.close() }
})

test('turning a page during offline sibling replay still refreshes the new canvas', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Pages')
    await openNotebook(page, 'Pages')
    await button(page, 'Page 1').click()
    await button(page, 'Create new page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    await label(page, 'Second page')
    const peer = await context.newPage()
    await observe(peer)
    await peer.goto('/library')
    await openNotebook(peer, 'Pages')
    if (await button(peer, 'Page 2').count()) await button(peer, 'Previous page').click()
    await expect(button(peer, 'Page 1')).toBeVisible()
    await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await context.setOffline(true)
    await expect(peer.getByText('Editing offline.', { exact: true })).toBeVisible()

    // Hold delivery to the reader after IndexedDB completed the transaction.
    // Navigation cancels the pending handoff while the editor is still open.
    await peer.evaluate(() => {
        const get = IDBObjectStore.prototype.get
        IDBObjectStore.prototype.get = function (key) {
            const request = get.call(this, key)
            const tx = this.transaction
            if (tx.mode === 'readonly' && typeof key === 'string' && key.includes('/save/')) {
                IDBObjectStore.prototype.get = get
                request.addEventListener('success', () => {
                    const done = tx.oncomplete!
                    tx.oncomplete = event => {
                        window.weftWatch.held = true
                        window.weftWatch.release = () => done.call(tx, event)
                    }
                })
            }
            return request
        }
    })
    await writeLabel(page, 'Sibling', 160)
    await held(peer)
    await button(peer, 'Next page').click()
    await expect(peer.getByText('Working…', { exact: true })).toBeVisible()
    await peer.evaluate(() => window.weftWatch.release!())
    await expect(button(peer, 'Page 2')).toBeVisible()
    const text = peer.locator('.tl-shape[data-shape-type=text]')
    for (const label of ['Second page', 'Sibling'])
        await expect(text.filter({ hasText: label })).toHaveText(label, { timeout: 3000 })
    await expect(peer.getByText('Editing offline.', { exact: true })).toBeVisible()
})

test('a cached notebook checks for changes on reopen without claiming an old page is synced', async ({ page, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Reopen')
    await openNotebook(page, 'Reopen')
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await expect(synced).toBeVisible()
    await button(page, 'Close').click()
    await feeds(page, 1)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Reopen')
        await label(peer, 'While away')
        await quiet(page)
        await page.evaluate(() => { window.weftWatch.hold = 'inventory' })
        await openNotebook(page, 'Reopen')
        await held(page)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        await expect(page.getByText('Checking for updates…', { exact: true })).toBeVisible()
        await expect(synced).toBeHidden()
        await page.evaluate(() => window.weftWatch.release!())
        await expect(text).toHaveText('While away', { timeout: 4200 })
        await expect(synced).toBeVisible()
    } finally { await peer.close() }
})

test('a visible tab retries a failed directory check after missing an edit while hidden', async ({ page, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Background')
    await openNotebook(page, 'Background')
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await expect(synced).toBeVisible()
    await quiet(page)
    await show(page, false)
    await feeds(page, 0)
    const hiddenReads = await count(page, 'bookReads')
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Background')
        await label(peer, 'Written while hidden')
        expect(await count(page, 'bookReads')).toBe(hiddenReads)
        await page.evaluate(() => { window.weftWatch.unavailable = 'directory' })
        await show(page, true)
        await feeds(page, 2)
        await expect(page.getByText('Couldn’t check for updates. Weft will retry.', { exact: true })).toBeVisible()
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        await expect(synced).toBeHidden()
        await page.evaluate(() => { delete window.weftWatch.unavailable })
        await expect(text).toHaveText('Written while hidden', { timeout: 8000 })
        await expect(synced).toBeVisible()
    } finally { await peer.close() }
})

test('a pause during foreground read while a sibling drains blocks visible adoption', async ({ page, context, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    const creating = page.waitForRequest('**/api/encrypted/v3/commit')
    await createItem(page, 'Queued')
    const queued = (await creating).postDataJSON().items.find((item: { tag: string | null }) => item.tag === null).stream
    await createItem(page, 'Foreground')
    await openNotebook(page, 'Foreground')
    await feeds(page, 2)
    const peer = await browser.newPage()
    const slow = Promise.withResolvers<void>()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Foreground')
        const sender = await context.newPage()
        await observe(sender, 'wire')
        await sender.goto('/library')
        await openNotebook(sender, 'Queued')
        await expect(sender.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await Promise.all([quiet(page), quiet(sender)])
        let waiting = 0
        await page.route('**/' + queued + '/inventory', async route => {
            waiting++
            await slow.promise
            await route.continue().catch(() => {})
        })
        await sender.route('**/api/encrypted/v3/*/append', r => r.abort())
        await countOutboxWrites(sender)
        await writeLabel(sender, 'Preserved offline', 260)
        await expect.poll(() => count(sender, 'writes')).toBeGreaterThan(0)
        await sender.close()
        await expect.poll(() => waiting).toBe(1)
        // The primary exchange is complete. The next GET runs inside
        // resumeEdits, with a separate deadline and read-only handoff.
        await holdRead(page, 'inventory')
        await label(peer, 'Do not install')
        await held(page)
        await button(peer, 'Close').click()
        await peer.goto('/settings')
        await button(peer, 'Storage & sync').click()
        const choice = peer.getByRole('checkbox', { name: 'Sync Foreground' })
        await expect(choice).toBeChecked()
        const notices = () => page.evaluate(() => window.weftWatch.changed - window.weftWatch.notebookChanges)
        const before = await notices()
        const paused = peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
        await choice.click()
        await paused
        await expect(choice).not.toBeChecked()
        await expect.poll(notices).toBeGreaterThan(before)
        await page.evaluate(() => {
            new MutationObserver(() => {
                if (document.querySelector('.tl-shape[data-shape-type=text]')) document.body.dataset.staleAdoption = 'yes'
            }).observe(document.body, { childList: true, subtree: true })
            window.weftWatch.release!()
        })
        slow.resolve()
        await expect(page.getByText('Sync is off. Edits stay in this browser.')).toBeVisible()
        await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveCount(0)
        expect(await page.evaluate(() => document.body.dataset.staleAdoption)).toBeUndefined()
    } finally { slow.resolve(); await peer.close() }
})

test('an idle poll without a notebook hint checks the directory first', async ({ page }) => {
    await observe(page)
    await page.clock.install()
    await createLibrary(page)
    await createItem(page, 'Quiet')
    await openNotebook(page, 'Quiet')
    await feeds(page, 2)
    await quiet(page)
    const { bookReads } = await holdRead(page, 'directory')
    await page.clock.fastForward(30_100)
    await held(page)
    expect(await count(page, 'bookReads')).toBe(bookReads)
    await page.evaluate(() => window.weftWatch.release!())
    await expect.poll(() => count(page, 'bookReads')).toBeGreaterThan(bookReads)
})

test('a live page read overlaps the directory check but cannot display or publish before it finishes', async ({ page, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Together')
    await openNotebook(page, 'Together')
    await feeds(page, 2)
    const text = page.locator('.tl-shape[data-shape-type=text]')
    const synced = page.getByText('Synced with Weft.', { exact: true })
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Together')
        await quiet(page)
        const before = await holdRead(page, 'directory')
        await label(peer, 'Across the wire')
        await held(page)
        await expect.poll(() => count(page, 'bookReplies'), { timeout: 2400 }).toBe(before.bookReplies + 1)
        await expect(text).toHaveCount(0)
        await expect(synced).toBeHidden()
        expect(await count(page, 'appends')).toBe(before.appends)
        await page.evaluate(() => window.weftWatch.release!())
        await expect(text).toHaveText('Across the wire')
        await expect(synced).toBeVisible()
        expect(await count(page, 'bookReads')).toBe(before.bookReads + 1)
        expect(await count(page, 'bookReplies')).toBe(before.bookReplies + 1)
        expect(await count(page, 'appends')).toBe(before.appends)
    } finally { await peer.close() }
})

const policyChanges = ['one visit', 'a pause', 'another visit then pause', 'a pause during download']
for (const after of policyChanges) test('a live edit follows policy after ' + after, async ({ page, browser }) => {
    const pause = after !== 'one visit'
    await observe(page)
    const code = await createLibrary(page)
    if (after === 'another visit then pause') await createItem(page, 'Other')
    await createItem(page, 'Together')
    await openNotebook(page, 'Together')
    await feeds(page, 2)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await quiet(page)
        const notices = () => page.evaluate(() => window.weftWatch.changed - window.weftWatch.notebookChanges)
        const visit = (name: string) => Promise.all([
            peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit')),
            openNotebook(peer, name),
        ])
        const download = after === 'a pause during download'
        if (download) {
            const listed = page.waitForResponse('**/api/encrypted/v3/' + directoryId(page) + '/inventory')
            await visit('Together')
            await listed
            await quiet(page)
        }
        // Delay either the notebook response after a successful listing,
        // or the first listing triggered by the peer's lastOpened.
        const before = await holdRead(page, download ? 'inventory' : 'directory')
        if (!download) {
            await visit('Together')
            await held(page)
        }
        await label(peer, 'Only once')
        if (download) await held(page)
        await expect.poll(() => count(page, 'bookReplies'), { timeout: 2400 }).toBe(before.bookReplies + 1)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeHidden()
        if (pause) {
            await button(peer, 'Close').click()
            if (after === 'another visit then pause') {
                const first = await notices()
                await visit('Other')
                await expect.poll(notices).toBeGreaterThan(first)
                await page.evaluate(() => {
                    window.weftWatch.hold = 'directory'
                    window.weftWatch.release!()
                })
                await held(page)
                await button(peer, 'Close').click()
            }
            const previous = await notices()
            await peer.goto('/settings')
            await button(peer, 'Storage & sync').click()
            const choice = peer.getByRole('checkbox', { name: 'Sync Together' })
            await choice.click()
            await expect(choice).not.toBeChecked()
            await expect.poll(notices).toBeGreaterThan(previous)
        }
        await page.evaluate(() => window.weftWatch.release!())
        if (pause) {
            await expect(page.getByText('Sync is off. Edits stay in this browser.')).toBeVisible()
            await expect(text).toHaveCount(0)
        } else {
            await expect(text).toHaveText(['Only once'])
            await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        }
        expect(await count(page, 'bookReads')).toBe(before.bookReads + 1)
        expect(await count(page, 'bookReplies')).toBe(before.bookReplies + 1)
        expect(await count(page, 'appends')).toBe(before.appends)
    } finally { await peer.close() }
})

for (const race of ['rejected', 'superseded']) test('a ' + race + ' live read cannot cover the next update',
    async ({ page, browser }) => {
        await observe(page)
        let errors = 0
        page.on('pageerror', () => errors++)
        const code = await createLibrary(page)
        await createItem(page, 'Overlap')
        await openNotebook(page, 'Overlap')
        await feeds(page, 2)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        const synced = page.getByText('Synced with Weft.', { exact: true })
        const peer = await browser.newPage()
        try {
            await login(peer)
            await unlock(peer, code)
            await openNotebook(peer, 'Overlap')
            await quiet(page)
            if (race === 'rejected') await page.evaluate(() => { window.weftWatch.unavailable = 'notebook' })
            const before = await holdRead(page, 'directory')
            await label(peer, 'First')
            await held(page)
            await expect.poll(() => count(page, 'bookReads')).toBe(before.bookReads + 1)
            if (race === 'superseded') {
                // The first response is already back. Only a fresh inventory
                // can cover the notification received during the same pass.
                await expect.poll(() => count(page, 'bookReplies')).toBe(before.bookReplies + 1)
                const changes = await count(page, 'notebookChanges')
                await writeLabel(peer, 'Second', 400)
                await expect.poll(() => count(page, 'notebookChanges')).toBeGreaterThan(changes)
            }
            await expect(text).toHaveCount(0)
            await expect(synced).toBeHidden()
            await page.evaluate(() => {
                delete window.weftWatch.unavailable
                window.weftWatch.hold = 'inventory'
                window.weftWatch.release!()
            })
            await held(page, 9000)
            await expect(synced).toBeHidden()
            if (race === 'rejected') {
                await expect(page.getByText('Couldn’t check for updates. Weft will retry.', { exact: true })).toBeVisible()
                await expect(text).toHaveCount(0)
            } else await expect(text.filter({ hasText: 'Second' })).toHaveCount(0)
            await page.evaluate(() => window.weftWatch.release!())
            await expect.poll(async () => (await text.allTextContents()).sort())
                .toEqual(race === 'rejected' ? ['First'] : ['First', 'Second'])
            await expect(synced).toBeVisible()
            expect(await count(page, 'appends')).toBe(before.appends)
            expect(errors).toBe(0)
        } finally { await peer.close() }
    })

test('a single change survives an expired directory check on a live connection', async ({ page, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Deadline')
    await openNotebook(page, 'Deadline')
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await feeds(page, 2)
    await expect(synced).toBeVisible()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Deadline')
        await quiet(page)
        const before = await count(page, 'notebookChanges')
        const reads = await count(page, 'bookReplies')
        // Expire the next real refresh exactly when its directory response
        // is held. Leave both event feeds running without a second hint.
        await holdUntilDeadline(page)
        await label(peer, 'One notification')
        await expect.poll(() => count(page, 'notebookChanges')).toBeGreaterThan(before)
        await held(page)
        await expect.poll(() => count(page, 'bookReplies')).toBe(reads + 1)
        await page.evaluate(() => {
            window.weftWatch.hold = 'inventory'
            window.weftWatch.expire!()
        })
        await held(page)
        await expect(page.getByText('Couldn’t check for updates. Weft will retry.', { exact: true })).toBeVisible()
        await expect(synced).toBeHidden()
        await page.evaluate(() => window.weftWatch.release!())
        await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText('One notification', { timeout: 4200 })
        expect(await count(page, 'bookReplies')).toBeGreaterThan(reads + 1)
        await expect(synced).toBeVisible()
        await feeds(page, 2)
    } finally { await peer.close() }
})

for (const policy of ['pause', 'move to Trash']) test('a completed notebook read cannot bypass a ' + policy,
    async ({ page, browser }) => {
        await observe(page)
        const code = await createLibrary(page)
        await createItem(page, 'Retired', 'folder')
        await button(page, 'Retired').click()
        await createItem(page, 'Draft')
        await openNotebook(page, 'Draft')
        await feeds(page, 2)
        const peer = await browser.newPage()
        let release!: () => void
        const allow = new Promise<void>(resolve => { release = resolve })
        try {
            await login(peer)
            await unlock(peer, code)
            await button(peer, 'Retired').click()
            await openNotebook(peer, 'Draft')
            await quiet(page)
            // Hold the outgoing request, so the directory response will include
            // the change even though the notebook inventory predates it.
            const root = '**/api/encrypted/v3/' + directoryId(page) + '/inventory'
            await page.route(root, async route => { await allow; await route.continue() }, { times: 1 })
            const checked = page.waitForRequest(root)
            const before = await count(page, 'bookReplies')
            const sent = await count(page, 'appends')
            await label(peer, 'Unverified')
            await checked
            await expect.poll(() => count(page, 'bookReplies')).toBe(before + 1)
            await button(peer, 'Close').click()
            if (policy === 'pause') {
                await peer.goto('/settings')
                await button(peer, 'Storage & sync').click()
                const choice = peer.getByRole('checkbox', { name: 'Sync Retired' })
                await choice.click()
                await expect(choice).not.toBeChecked()
            } else {
                await button(peer, 'Back to Library').click()
                await button(peer, 'Actions for Retired').click()
                peer.once('dialog', dialog => dialog.accept())
                await peer.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click()
                await button(peer, 'Trash').click()
                await expect(button(peer, 'Restore Retired')).toBeEnabled()
            }
            release()
            await expect(page.getByText(policy === 'pause' ? 'Sync is off. Edits stay in this browser.'
                : 'Moved to Trash. Unsynced edits stay in this browser.')).toBeVisible()
            await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveCount(0)
            expect(await count(page, 'appends')).toBe(sent)
        } finally { release(); await peer.close() }
    })

for (const hidden of [false, true]) test('a sibling pause invalidates a page download after a missed feed' +
    (hidden ? ' while switching tabs' : ''), async ({ page, context, browser }) => {
    await observe(page, 'wire')
    // Observe the existing notification without exposing its channel name.
    await page.addInitScript(() => {
        window.BroadcastChannel = class extends BroadcastChannel {
            constructor(name: string) {
                super(name)
                if (name.startsWith('weft-cards/')) this.addEventListener('message', event => {
                    if (event.data === 'directory') document.body.dataset.siblingListing = 'yes'
                })
            }
        }
    })
    const code = await createLibrary(page)
    await createItem(page, 'Together')
    await openNotebook(page, 'Together')
    await feeds(page, 2)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await quiet(page)
        await openNotebook(peer, 'Together')
        await label(peer, 'Unverified')
        const settings = await context.newPage()
        await settings.goto('/settings')
        await button(settings, 'Storage & sync').click()
        const choice = settings.getByRole('checkbox', { name: 'Sync Together' })
        await expect(choice).toBeChecked()
        await quiet(page)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        await holdRead(page, 'inventory')
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await held(page)
        if (hidden) {
            await show(page, false)
            // No live stream on return. Focus queues a new policy check
            // but the older download still owns this foreground turn.
            await page.evaluate(() => { Object.defineProperty(navigator, 'locks', { value: undefined }) })
        }
        await page.evaluate(() => { delete document.body.dataset.siblingListing })
        const paused = settings.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
        await choice.click()
        await paused
        await expect(choice).not.toBeChecked()
        await page.waitForFunction(() => document.body.dataset.siblingListing === 'yes')
        if (hidden) await show(page, true)
        await page.evaluate(() => window.weftWatch.release!())
        await expect(page.getByText('Sync is off. Edits stay in this browser.')).toBeVisible()
        await expect(text).toHaveCount(0)
    } finally { await peer.close() }
})

for (const hidden of [false, true]) test('directory notices do not starve a closed notebook ' +
    (hidden ? 'when the owner hides' : 'during a burst'), async ({ page, context, browser }) => {
    await observe(page, 'wire')
    const code = await createLibrary(page)
    await createItem(page, 'Queued')
    await createItem(page, 'Foreground')
    // Capture only the directory feed before the notebook opens.
    await feeds(page, 1)
    const root = await page.evaluateHandle(() => window.weftWatch.send!)
    await openNotebook(page, 'Foreground')
    await feeds(page, 2)
    const directory = directoryId(page)
    const sender = await context.newPage()
    await observe(sender, 'wire')
    await sender.goto('/library')
    await openNotebook(sender, 'Queued')
    await expect(sender.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await Promise.all([quiet(page), quiet(sender)])
    const replies: number[] = []
    page.on('response', r => { if (notebookAppend(r.request(), directory)) replies.push(r.status()) })
    const changes = await count(page, 'notebookChanges')
    await holdRead(page, 'directory')
    // Retain the real, durable edit. Only the surviving tab can send it.
    await sender.route('**/api/encrypted/v3/*/append', r => r.abort())
    await countOutboxWrites(sender)
    await writeLabel(sender, 'Send this once', 260)
    await expect.poll(() => count(sender, 'writes')).toBeGreaterThan(0)
    await sender.close()
    await held(page)
    // The current listing is valid. Untagged notices can still arrive for
    // revisions it already includes, without any hint for the active page.
    for (let i = 0; i < (hidden ? 1 : 3); i++) {
        const previous = await count(page, 'changed')
        await root.evaluate(send => send('data: changed\n\n'))
        await expect.poll(() => count(page, 'changed')).toBeGreaterThan(previous)
        expect(await count(page, 'notebookChanges')).toBe(changes)
        if (hidden) await show(page, false)
        await page.evaluate(again => {
            if (again) window.weftWatch.hold = 'directory'
            window.weftWatch.release!()
        }, !hidden)
        if (!hidden) await held(page)
    }
    // No quiet directory pass or foreground wake may be required.
    if (hidden) await expect.poll(() => replies, { timeout: 8_000 }).toEqual([200])
    else {
        expect(replies).toEqual([200])
        await page.evaluate(() => window.weftWatch.release!())
    }
    await checkFreshReader(browser, code, 'Queued', 'Send this once')
    expect(replies).toEqual([200])
})

test('manual sync rechecks Trash before sending a queued edit', async ({ page, browser, context }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Archived', 'folder')
    await button(page, 'Archived').click()
    await createItem(page, 'Draft')
    await openNotebook(page, 'Draft')
    const directory = directoryId(page)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await context.setOffline(true)
    await feeds(page, 0)
    await writeLabel(page, 'Keep local', 260)
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await button(peer, 'Actions for Archived').click()
        peer.once('dialog', dialog => dialog.accept())
        const trashed = peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
        await peer.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click()
        await trashed
        let sent = false
        page.on('request', request => { if (notebookAppend(request, directory)) sent = true })
        await page.evaluate(() => { window.weftWatch.hold = 'directory' })
        await context.setOffline(false)
        await held(page)
        await button(page, 'Sync').click()
        await expect(page.getByText('Moved to Trash. Unsynced edits stay in this browser.')).toBeVisible()
        await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText('Keep local')
        expect(sent).toBe(false)
    } finally { await peer.close() }
})

for (const gesture of ['canvas', 'retry', 'header']) test('a peer update waits for pointer release' +
    (gesture === 'retry' ? ' after a failed read' : gesture === 'header' ? ' outside Branches' : ''), async ({ page, browser }) => {
    const fail = gesture === 'retry'
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Gesture')
    await openNotebook(page, 'Gesture')
    await feeds(page, 2)
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await expect(synced).toBeVisible()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Gesture')
        await quiet(page)
        const before = await count(page, 'notebookChanges')
        const box = (await canvas(page).boundingBox())!
        if (gesture === 'header') await button(page, 'Branches').hover()
        else await page.mouse.move(box.x + 150, box.y + 340)
        await page.mouse.down()
        const seen = await count(page, 'pulls')
        if (fail) await page.evaluate(() => { window.weftWatch.unavailable = 'notebook' })
        await label(peer, 'After release')
        await expect.poll(() => count(page, 'notebookChanges')).toBeGreaterThan(before)
        await expect.poll(() => count(page, 'pulls')).toBeGreaterThan(seen + 1)
        await quiet(page)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        await expect(synced).toBeHidden({ timeout: 1000 })
        if (fail) {
            await expect(page.getByText('Couldn’t check for updates. Weft will retry.', { exact: true })).toBeVisible()
            await page.evaluate(() => { delete window.weftWatch.unavailable })
        }
        const beforeRelease = await count(page, 'pulls')
        if (gesture === 'header') await page.mouse.move(box.x + 150, box.y + 340)
        await page.mouse.up()
        if (gesture === 'header') await expect(page.getByRole('dialog')).toBeHidden()
        await expect.poll(() => count(page, 'pulls'), { timeout: 1800 }).toBeGreaterThan(beforeRelease)
        await expect(text).toHaveText('After release', { timeout: 4200 })
        await expect(synced).toBeVisible()
    } finally { await peer.close() }
})

test('a second profile wakes the editor while an older verified read is stalled', async ({ page, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Together')
    await openNotebook(page, 'Together')
    await feeds(page, 2)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Together')
        await quiet(page)
        const before = await count(page, 'changed')
        const { bookReads } = await holdRead(page, 'directory')
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await held(page)
        expect(await count(page, 'bookReads')).toBe(bookReads)
        await page.evaluate(() => {
            window.weftWatch.hold = 'inventory'
            window.weftWatch.release!()
        })
        await held(page)
        await label(peer, 'Arrived remotely')
        await expect.poll(() => count(page, 'changed'), { timeout: 4000 }).toBeGreaterThan(before)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeHidden()
        const title = page.getByTitle('Rename notebook')
        await title.focus()
        await page.evaluate(() => {
            window.weftWatch.hold = 'inventory'
            window.weftWatch.release!()
        })
        // The old reply has now finished. It cannot vouch for the update
        // announced while it was in flight.
        await held(page)
        await expect(text).toHaveCount(0)
        await expect(page.getByText('Checking for updates…', { exact: true })).toBeVisible()
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeHidden()
        await page.evaluate(() => window.weftWatch.release!())
        await expect(text).toHaveText('Arrived remotely', { timeout: 4200 })
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        await expect(title).toBeFocused()
    } finally { await peer.close() }
})

test('a live update waits for local typing and both profiles keep both edits', async ({ page, browser }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'In progress')
    await openNotebook(page, 'In progress')
    await feeds(page, 2)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'In progress')
        await quiet(page)
        const column = '[data-shape-type=device-text]'
        const input = page.locator(column + ' .ProseMirror')
        await page.getByTestId('tools.device-text').click()
        await expect(input).toBeFocused()
        await page.keyboard.type('Keep')
        const before = await count(page, 'changed')
        await label(peer, 'Remote label')
        await expect.poll(() => count(page, 'changed'), { timeout: 4000 }).toBeGreaterThan(before)
        await quiet(page)
        await expect(input).toBeFocused()
        await expect(input).toHaveText('Keep')
        await page.keyboard.type(' typing')
        await page.keyboard.press('Escape')
        for (const tab of [page, peer]) {
            await expect(tab.locator(column)).toHaveText('Keep typing', { timeout: 8000 })
            await expect(tab.locator('.tl-shape[data-shape-type=text]')).toHaveText('Remote label')
        }
    } finally { await peer.close() }
})

test('following a private branch tracks its own saves and archive state without importing onto Main',
    async ({ page, browser }) => {
        await observe(page)
        const code = await createLibrary(page)
        await createItem(page, 'Review')
        await openNotebook(page, 'Review')
        await feeds(page, 2)
        await button(page, 'Branches').click()
        await button(page, 'Create branch').click()
        await page.getByLabel('Branch name').fill('Draft')
        await button(page, 'Create branch').click()
        await expect(button(page, 'Branches')).toContainText('Draft')
        await feeds(page, 3)
        const peer = await browser.newPage()
        try {
            await login(peer)
            await unlock(peer, code)
            await peer.goto(page.url())
            await expect(button(peer, 'Branches')).toContainText('Draft')
            await quiet(page)
            const { bookReads } = await holdRead(page, 'directory')
            await label(peer, 'Draft only')
            await held(page)
            expect(await count(page, 'bookReads')).toBe(bookReads)
            await page.evaluate(() => window.weftWatch.release!())
            await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText('Draft only', { timeout: 4200 })
            await button(peer, 'Close').click()
            await openNotebook(peer, 'Review')
            await expect(peer.locator('.tl-shape[data-shape-type=text]')).toHaveCount(0)
            await button(peer, 'Branches').click()
            await button(peer, 'Archive Draft').click()
            await button(peer, 'Archive branch').click()
            await expect(page.getByText('Branch archived. Restore it to continue editing.')).toBeVisible({ timeout: 4200 })
            await expect(button(page, 'Text — T')).toBeHidden()
        } finally { await peer.close() }
    })

test('split frames and bursts coalesce, keepalives outlive a request timeout, a silent feed reconnects',
    async ({ page }) => {
        await observe(page, 'wire')
        await page.clock.install()
        await createLibrary(page)
        await feeds(page, 1)
        await quiet(page)
        const before = await count(page, 'pulls')
        await page.evaluate(() => {
            const send = window.weftWatch.send!
            send('data: cha')
            send('nged\r\n\r\n')
            for (let i = 0; i < 75; i++) send('data: changed\n\n')
        })
        await expect.poll(() => count(page, 'pulls')).toBeGreaterThan(before)
        await quiet(page)
        expect(await count(page, 'pulls')).toBe(before + 1)
        for (let i = 0; i < 5; i++) {
            await page.clock.fastForward(10_000)
            await page.evaluate(() => window.weftWatch.send!(': keepalive\n\n'))
        }
        expect(await count(page, 'opened')).toBe(1)
        await page.clock.fastForward(36_000)
        await expect.poll(() => count(page, 'aborted')).toBe(1)
        await page.clock.fastForward(2000)
        await expect.poll(() => count(page, 'opened')).toBe(2)
        await feeds(page, 1)
    })

test('a denied subscription backs off while ordinary polling still reconciles the directory',
    async ({ page, browser }) => {
        await observe(page, 'deny')
        await page.clock.install()
        const code = await createLibrary(page)
        await expect.poll(() => count(page, 'opened')).toBe(1)
        const peer = await browser.newPage()
        try {
            await login(peer)
            await unlock(peer, code)
            await createItem(peer, 'During backoff')
            await page.clock.fastForward(6000)
            await expect(button(page, 'During backoff')).toBeVisible()
            expect(await count(page, 'opened')).toBe(1)
            await page.evaluate(() => window.weftWatch.mock = 'none')
            await page.clock.fastForward(31_000)
            await feeds(page, 1)
            expect(await count(page, 'opened')).toBe(2)
        } finally { await peer.close() }
    })

test('many visible books leave room for user requests and take over released sockets', async ({ page, context }) => {
    await observe(page)
    await createLibrary(page)
    const books = ['First', 'Second', 'Third', 'Fourth']
    for (const title of books) await createItem(page, title)
    await feeds(page, 1)
    const tabs: Page[] = []
    for (const title of books) {
        const tab = await context.newPage()
        tabs.push(tab)
        await observe(tab)
        await tab.goto('/library')
        await openNotebook(tab, title)
        await feeds(tab, tabs.length < 4 ? 1 : 0)
    }
    await label(tabs[3]!, 'Waiting on a socket')
    await feeds(tabs[3]!, 0)
    await show(tabs[0]!, false)
    await feeds(tabs[0]!, 0)
    await expect.poll(() => count(tabs[3]!, 'active'), { timeout: 12_000 }).toBe(1)
    await feeds(page, 1)
})

for (const seed of flowSeeds(2)) test(`tab handoff seed ${seed} keeps edits across a delayed receipt and live reconnect`,
    async ({ page, context, browser }) => {
        // The low bits choose who disappears, when the network returns and
        // whether the response races reconnection. Vary the offline suffix
        // and placement independently, without relying on sleep durations.
        const loseSender = !!(seed & 1)
        const reconnectFirst = !!(seed & 2)
        const late = !!(seed & 4)
        const local = 2 + (((seed >>> 3) + (loseSender ? 0 : 1)) % 3)
        const labels = Array.from({ length: local + 1 }, (_, i) => 'Note ' + (i + 1))
        const y = (i: number) => 165 + (((seed >>> 5) + i) % labels.length) * 84
        const check = async (tab: Page, n: number) => {
            const shapes = tab.locator('.tl-shape[data-shape-type=text]')
            await expect(shapes).toHaveCount(n, { timeout: 12_000 })
            for (const text of labels.slice(0, n)) await expect(shapes.filter({ hasText: text })).toHaveText(text)
        }

        await observe(page)
        const code = await createLibrary(page)
        await createItem(page, 'Handoff')
        await openNotebook(page, 'Handoff')
        await feeds(page, 2)
        const directory = directoryId(page)
        const writers = new Set<string>(), saves = new Set<number>(), commitments = new Set<string>()
        context.on('response', response => {
            if (!response.ok() || !notebookAppend(response.request(), directory)) return
            for (const save of response.request().postDataJSON().saves) {
                writers.add(save.writer)
                saves.add(save.seq)
                commitments.add(save.commitment)
            }
        })

        // Only delay the successful reply. The relay has the first edit
        // before the original tab receives its acknowledgement.
        await page.evaluate(() => { window.weftWatch.hold = 'append' })
        await writeLabel(page, labels[0]!, y(0))
        await held(page)
        const prefix = saves.size
        expect(prefix).toBeGreaterThan(0)
        const peer = await context.newPage()
        await observe(peer)
        await peer.goto('/library')
        await openNotebook(peer, 'Handoff')
        await check(peer, 1)
        await context.setOffline(true)
        await feeds(page, 0)
        await feeds(peer, 0)
        // Each label needs its own committed outbox entry before we can
        // terminate this tab. A stale previous status must never count.
        await countOutboxWrites(peer)
        for (let i = 1; i < local; i++) {
            const prior = await count(peer, 'writes')
            await writeLabel(peer, labels[i]!, y(i))
            await expect(peer.getByText('Saved in this browser.', { exact: true })).toBeVisible()
            expect(await count(peer, 'writes')).toBeGreaterThan(prior)
        }

        const [lost, survivor] = loseSender ? [page, peer] : [peer, page]
        const release = () => page.evaluate(() => window.weftWatch.release!())
        if (!loseSender && !late) await release()
        if (!reconnectFirst) await lost.close()
        await context.setOffline(false)
        if (reconnectFirst) {
            await expect.poll(async () => await count(page, 'active') + await count(peer, 'active')).toBe(2)
            await lost.close()
        }
        await survivor.bringToFront()
        await feeds(survivor, 2)
        if (!loseSender && late) await release()
        await check(survivor, local)
        await expect.poll(() => saves.size, { timeout: 12_000 }).toBeGreaterThan(prefix)
        expect(writers.size).toBe(1)
        expect(commitments.size).toBe(saves.size)

        // A separate profile has no local journal to mask a missing upload.
        const reader = await browser.newPage()
        try {
            await login(reader)
            await unlock(reader, code)
            await openNotebook(reader, 'Handoff')
            await check(reader, local)
            const before = await count(survivor, 'notebookChanges')
            await writeLabel(reader, labels[local]!, y(local))
            await expect.poll(() => count(survivor, 'notebookChanges'), { timeout: 8000 }).toBeGreaterThan(before)
            await check(survivor, labels.length)
        } finally { await reader.close() }
        await survivor.reload()
        await check(survivor, labels.length)
    })

test('a verified download does not wake hidden tabs for a redundant upload pass', async ({ page, browser, context }) => {
    await observe(page)
    const code = await createLibrary(page)
    await createItem(page, 'Incoming')
    await openNotebook(page, 'Incoming')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const hidden = await context.newPage()
    await observe(hidden)
    await hidden.goto('/library')
    await expect(button(hidden, 'Incoming')).toBeVisible()
    await show(hidden, false)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Incoming')
        await quiet(hidden)
        const before = await count(hidden, 'pulls')
        await label(peer, 'Already on the relay')
        await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText('Already on the relay')
        // The scheduled 650 ms upload would have fired by this point.
        await quiet(page)
        expect(await count(hidden, 'pulls')).toBe(before)
    } finally { await peer.close() }
})

for (const delayed of [false, true]) test(delayed
    ? 'a late notebook hint does not refetch the edit just verified by a sibling'
    : 'a visible peer refreshes a verified download even when its live feed missed the change',
    async ({ page, context, browser }) => {
    if (delayed) await page.clock.install()
    await observe(page, 'wire')
    const code = await createLibrary(page)
    await createItem(page, 'Unrelated')
    await createItem(page, 'Shared')
    await openNotebook(page, 'Shared')
    await feeds(page, 2)
    const synced = page.getByText('Synced with Weft.', { exact: true })
    await expect(synced).toBeVisible()
    // The sibling polls independently, without sharing either live feed.
    const sibling = await context.newPage()
    await sibling.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
    await sibling.goto('/library')
    await openNotebook(sibling, 'Shared')
    await expect(sibling.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const unrelated = await context.newPage()
    await observe(unrelated, 'wire')
    await unrelated.goto('/library')
    await openNotebook(unrelated, 'Unrelated')
    await expect(unrelated.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        // The independent profile publishes lastOpened asynchronously.
        // A first pull that sees that directory save must wake every editor.
        const visit = peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
        await openNotebook(peer, 'Shared')
        await visit
        await Promise.all([quiet(page), quiet(unrelated)])

        // Hold the actual notebook append so typing and projection cannot
        // consume the follower's five-second fallback interval. Both tabs
        // must finish reading the directory and child before publication.
        const pending = Promise.withResolvers<Route>()
        await peer.route('**/api/encrypted/v3/*/append', route => pending.resolve(route), { times: 1 })
        const publish = async () => {
            const append = await pending.promise
            expect(notebookAppend(append.request(), directoryId(peer))).toBe(true)
            await Promise.all([page, unrelated].map(async tab => {
                const prior = await count(tab, 'pulls')
                await tab.evaluate(() => window.dispatchEvent(new Event('pageshow')))
                await expect.poll(() => count(tab, 'pulls')).toBeGreaterThanOrEqual(prior + 2)
                await expect(tab.getByText('Synced with Weft.', { exact: true })).toBeVisible()
            }))
            const otherReads = await count(unrelated, 'pulls')
            const before = await count(page, 'pulls')
            if (delayed) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 250))
            await append.continue()
            expect((await append.request().response())?.ok()).toBe(true)
            return { otherReads, before }
        }
        const [{ otherReads, before }] = await Promise.all([publish(), label(peer, 'Received elsewhere')])
        await sibling.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        const shape = '.tl-shape[data-shape-type=text]'
        if (delayed) {
            // The browser clock is shared. Start the sibling's zero-delay
            // pageshow check, leaving the visible tab's 16ms poll pending.
            await page.clock.runFor(2)
            await expect(page.getByText('Checking for updates…', { exact: true })).toHaveCount(1)
            expect(await count(page, 'pulls')).toBe(before)
            const old = await count(page, 'notebookChanges')
            await page.evaluate(() => window.weftWatch.bookSend!('data: changed\n\n'))
            await expect.poll(() => count(page, 'notebookChanges')).toBe(old + 1)
            await page.clock.resume()
        }
        await expect(sibling.locator(shape)).toHaveText('Received elsewhere')
        await expect(page.locator(shape)).toHaveText('Received elsewhere', { timeout: 3500 })
        await expect(synced).toBeVisible()
        expect(await count(unrelated, 'pulls')).toBe(otherReads)
        await quiet(page)
        // A single directory and child pull, no self-triggered upload loop.
        expect(await count(page, 'pulls') - before).toBe(2)
    } finally { await peer.close() }
})

test('a peer adopting a directory-only move wakes the visible editor after a missed feed', async ({ page, context, browser }) => {
    await observe(page, 'wire')
    const code = await createLibrary(page)
    await createItem(page, 'Container', 'folder')
    await button(page, 'Container').click()
    await createItem(page, 'Moved')
    await openNotebook(page, 'Moved')
    await feeds(page, 2)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const sibling = await context.newPage()
    await observe(sibling, 'wire')
    await sibling.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
    await sibling.goto('/library')
    await expect(button(sibling, 'Container')).toBeVisible()
    const hidden = await context.newPage()
    await observe(hidden)
    await hidden.goto('/library')
    await expect(button(hidden, 'Container')).toBeVisible()
    await show(hidden, false)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await Promise.all([quiet(page), quiet(sibling), quiet(hidden)])
        const hiddenReads = await count(hidden, 'pulls')
        await button(peer, 'Actions for Container').click()
        peer.once('dialog', dialog => dialog.accept())
        const moved = peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
        await peer.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click()
        await moved
        const before = await count(page, 'pulls')
        const own = await count(sibling, 'pulls')
        await sibling.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await expect(button(sibling, 'Container')).toBeHidden()
        await expect(page.getByText('Moved to Trash. Unsynced edits stay in this browser.')).toBeVisible({ timeout: 3000 })
        await Promise.all([quiet(page), quiet(sibling)])
        // Only the directory changed. No stale child read or echoed checks.
        expect(await count(page, 'pulls') - before).toBe(1)
        expect(await count(sibling, 'pulls') - own).toBe(1)
        expect(await count(hidden, 'pulls')).toBe(hiddenReads)
    } finally { await peer.close() }
})

test('a directory broadcast repeats only an outdated or expired pull', async ({ page, context, browser }) => {
    await observe(page, 'wire')
    const code = await createLibrary(page)
    await createItem(page, 'Inbox', 'folder')
    await button(page, 'Inbox').click()
    const sibling = await context.newPage()
    await observe(sibling, 'wire')
    await sibling.goto(page.url())
    await expect(button(sibling, 'Back to Library')).toBeVisible()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await button(peer, 'Inbox').click()
        await Promise.all([quiet(page), quiet(sibling)])
        for (const name of ['Same listing', 'Newer listing', 'Expired pull']) {
            const before = await count(page, 'pulls')
            if (name === 'Same listing') await createItem(peer, name, 'folder')
            if (name === 'Expired pull') await holdUntilDeadline(page)
            else await page.evaluate(() => { window.weftWatch.hold = 'directory' })
            await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
            await held(page)
            // The receiving tab has the relay reply but has not read it.
            // Let a sibling install and broadcast its verified copy first.
            if (name !== 'Same listing') await createItem(peer, name, 'folder')
            await sibling.evaluate(() => window.dispatchEvent(new Event('pageshow')))
            await expect(button(sibling, name)).toBeVisible()
            if (name === 'Expired pull') await page.evaluate(() => window.weftWatch.expire!())
            else await page.evaluate(() => window.weftWatch.release!())
            await expect(button(page, name)).toBeVisible({ timeout: 3500 })
            await quiet(page)
            expect(await count(page, 'pulls') - before).toBe(name === 'Same listing' ? 1 : 2)
        }
    } finally { await peer.close() }
})
