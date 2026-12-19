import { expect, type Page } from '@playwright/test'
import { button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

type Probe = {
    active: number, opened: number, aborted: number, pulls: number, changed: number, unsafe: boolean,
    hold: boolean, held: boolean, last: number, mock: 'none' | 'wire' | 'deny',
    send?: (wire: string) => void, release?: () => void
}
declare global { interface Window { weftWatch: Probe } }

// Keep only counters. No credentials, notebook IDs or encrypted responses
// leave the disposable browser. All ordinary requests still use the PG relay.
async function observe(page: Page, mock: Probe['mock'] = 'none') {
    await page.addInitScript(mock => {
        const probe: Probe = window.weftWatch = {
            active: 0, opened: 0, aborted: 0, pulls: 0, changed: 0, unsafe: false,
            hold: false, held: false, last: Date.now(), mock,
        }
        const fetch = window.fetch.bind(window)
        window.fetch = (async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href)
            const match = /^\/api\/encrypted\/v3\/([a-f0-9]{32})\/(events|inventory)$/.exec(url.pathname)
            if (!match) return fetch(input, init)
            if (match[2] === 'inventory') {
                probe.last = Date.now()
                probe.pulls++
                const response = await fetch(input, init)
                if (probe.hold && match[1] !== location.hash.slice(1).split('/')[0]) {
                    probe.hold = false
                    probe.held = true
                    await new Promise<void>(resolve => probe.release = resolve)
                    probe.held = false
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
                    probe.send(': connected\n\n')
                },
            }), { headers: { 'Content-Type': 'text/event-stream' } }) : await fetch(input, init)
            if (!response.ok || !response.body || init?.signal?.aborted) return response
            probe.active++
            init?.signal?.addEventListener('abort', () => { probe.active--; probe.aborted++ }, { once: true })
            const decoder = new TextDecoder()
            const body = response.body.pipeThrough(new TransformStream({
                transform(chunk, output) {
                    if (decoder.decode(chunk, { stream: true }).includes('changed')) probe.changed++
                    output.enqueue(chunk)
                },
            }))
            return new Response(body, { status: response.status, headers: response.headers })
        }) as typeof window.fetch
    }, mock)
}

const count = (page: Page, name: keyof Pick<Probe, 'active' | 'opened' | 'aborted' | 'pulls' | 'changed'>) =>
    page.evaluate(name => window.weftWatch[name], name)

async function feeds(page: Page, total: number) {
    await expect.poll(() => count(page, 'active')).toBe(total)
    expect(await page.evaluate(() => window.weftWatch.unsafe)).toBe(false)
}
async function quiet(page: Page) {
    await expect.poll(() => page.evaluate(() => Date.now() - window.weftWatch.last), { timeout: 10_000 }).toBeGreaterThan(1500)
}

async function show(page: Page, visible: boolean) {
    await page.evaluate(visible => {
        if (visible) Reflect.deleteProperty(document, 'hidden')
        else Object.defineProperty(document, 'hidden', { value: true, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
    }, visible)
}

async function label(page: Page, text: string) {
    await button(page, 'Text — T').click()
    const box = (await canvas(page).boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + 260)
    const shape = page.locator('.tl-shape[data-shape-type=text]')
    await expect(shape.locator('[contenteditable=true]')).toBeFocused()
    await page.keyboard.type(text)
    await canvas(page).click({ position: { x: 210, y: 340 } })
    await expect(shape).toHaveText(text)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
}

test('three visible tabs without Web Locks leave connections for edits and poll for updates', async ({ page, context }) => {
    await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }))
    await observe(page)
    await createLibrary(page)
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
    await label(page, 'Staged text')
    await expect.poll(() => count(tabs[2]!, 'pulls'), { timeout: 12_000 }).toBeGreaterThan(before)
    for (const tab of tabs) {
        expect(await count(tab, 'opened')).toBe(0)
        await expect(tab.locator('.tl-shape[data-shape-type=text]')).toHaveText('Staged text', { timeout: 12_000 })
    }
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
        await context.setOffline(true)
        await feeds(peer, 0)
        await context.setOffline(false)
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
        await page.evaluate(() => {
            window.weftWatch.hold = true
            window.dispatchEvent(new Event('focus'))
        })
        await expect.poll(() => page.evaluate(() => window.weftWatch.held)).toBe(true)
        await label(peer, 'Arrived remotely')
        await expect.poll(() => count(page, 'changed'), { timeout: 4000 }).toBeGreaterThan(before)
        const text = page.locator('.tl-shape[data-shape-type=text]')
        await expect(text).toHaveCount(0)
        const title = page.getByTitle('Rename notebook')
        await title.focus()
        await page.evaluate(() => window.weftWatch.release?.())
        await expect(text).toHaveText('Arrived remotely', { timeout: 4200 })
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
            await label(peer, 'Draft only')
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
