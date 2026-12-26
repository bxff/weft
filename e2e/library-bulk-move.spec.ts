import { writeFile } from 'node:fs/promises'
import { commit } from './v3'
import { expect, type Browser, type Page, type Route } from '@playwright/test'
import { addText, button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { colorPagesPdf, onePagePdf } from './pdf-fixture'

const tools = (page: Page) => page.getByRole('group', { name: 'Selection tools' })
const menu = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })


async function peer(browser: Browser, code: string) {
    const other = await browser.newPage()
    await login(other)
    await unlock(other, code)
    return other
}

function trackWrites(page: Page) {
    const writes: string[] = []
    page.on('request', req => {
        const path = new URL(req.url()).pathname
        if (req.method() === 'PUT' || path.endsWith('/append') || ['/api/documents', '/api/library/move', '/api/encrypted/v3/commit'].includes(path))
            writes.push(path)
    })
    return writes
}

async function begin(page: Page, name: string) {
    const trigger = button(page, 'Actions for ' + name)
    await trigger.press('Enter')
    await menu(page, 'Select items').click()
    await expect(tools(page).getByRole('status')).toHaveText('1 selected')
    return trigger
}

async function choose(page: Page, count: number, ...folders: string[]) {
    await tools(page).getByRole('button', { name: 'Move', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Move ' + count + ' items' })
    for (const name of folders) await dialog.getByRole('button', { name, exact: true }).click()
    return dialog
}

const geometry = (page: Page) => page.locator([
    '.wf-library-folder', '.bulk-folder', '.wf-library-folder-name', '.wf-library-card', '.wf-library-card-title',
    '.wf-library-card-meta', '.wf-library-card-meta > span',
].join(',')).evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    // Firefox can round the same page position differently on scroll
    // (e.g. 582.099975 vs 582.100006). Keep subpixel layout changes visible.
    return [x + scrollX, y + scrollY, width, height].map(value => Math.round(value * 1000) / 1000)
}))

test('notebook links open the scoped book in a new tab unless selecting', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Field notebook')
    const link = page.getByRole('link', { name: 'Field notebook', exact: true })
    await expect(link).toHaveAttribute('href', /^\/library#[a-f0-9]{32}\/app\/[a-f0-9-]{36}$/)
    const destination = await link.getAttribute('href')
    const [other] = await Promise.all([context.waitForEvent('page'), link.click({ button: 'middle' })])
    await expect(other.locator('.tl-canvas')).toBeVisible()
    await expect.poll(() => other.url()).toContain(destination + '/')
    await other.close()
    await begin(page, 'Field notebook')
    await expect(link).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Field notebook', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await button(page, 'Done').click()
    await link.click()
    await expect(page.locator('.tl-canvas')).toBeVisible()
    await expect.poll(() => page.url()).toContain(destination + '/')
})

test('another tab refreshes last opened, modified order and synced size without changing membership', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Earlier')
    await createItem(page, 'Later')
    const titles = page.locator('.wf-library-card-title')
    await expect(titles).toHaveText(['Later', 'Earlier'])
    const sort = async (name: string) => {
        await button(page, 'Sort documents').click()
        await page.getByRole('menuitemradio', { name }).click()
    }
    await sort('Last opened')
    const caption = page.locator('.wf-library-card').filter({ hasText: 'Earlier' }).locator('.wf-library-card-caption')
    await expect(titles).toHaveText(['Later', 'Earlier'])
    const other = await context.newPage()
    await other.goto('/library')
    await openNotebook(other, 'Earlier')
    await expect(titles).toHaveText(['Earlier', 'Later'])
    await sort('Last modified')
    await expect(titles).toHaveText(['Later', 'Earlier'])
    await addText(other, 'First edit')
    await expect(titles).toHaveText(['Earlier', 'Later'])
    await expect(other.getByText('Synced with Weft.')).toBeVisible()
    await sort('Synced size')
    await expect(caption).toBeVisible()
    const before = await caption.innerText()
    await addText(other, 'More writing')
    await expect(caption).not.toHaveText(before)
    await other.close()
})

test('a second browser can file an imported PDF before downloading any of its paper', async ({ page, browser }, info) => {
    const key = await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    const file = info.outputPath('Manual.pdf')
    await writeFile(file, onePagePdf(306, 396, 0, 9 << 20))
    const published = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.request().method() === 'POST')
    await page.getByLabel('Import files').setInputFiles(file)
    await expect(button(page, 'Manual')).toBeVisible()
    expect((await published).ok()).toBe(true)
    const guest = await browser.newPage()
    const sizes: number[] = []
    guest.on('response', r => {
        if (r.url().includes('/objects/') && r.request().method() === 'GET' && r.ok())
            sizes.push(Number(r.headers()['content-length']))
    })
    try {
        await login(guest)
        await unlock(guest, key)
        await button(guest, 'Actions for Manual').click()
        await menu(guest, 'Move').click()
        await guest.getByRole('dialog').getByRole('button', { name: 'Archive', exact: true }).click()
        await button(guest, 'Move here').click()
        await expect(guest.getByRole('dialog')).toHaveCount(0)
        await expect(button(guest, 'Manual')).toHaveCount(0)
        expect(sizes.length).toBeGreaterThan(0)
        expect(sizes.every(size => size > 0 && size < 256 << 10)).toBe(true)
        await button(guest, 'Archive').click()
        await openNotebook(guest, 'Manual')
        await expect(guest.getByTestId('pdf-underlay')).toBeVisible()
        expect(sizes.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(9 << 20)
    } finally { await guest.close() }
})

test('large PDF imports finish in the worker without downloading a second revisions module', async ({ page, context }) => {
    const modules: string[] = []
    context.on('request', request => {
        const path = new URL(request.url()).pathname
        if (!request.serviceWorker() && /\/weft_revisions_bg.*\.wasm$/.test(path)) modules.push(path)
    })
    await createLibrary(page)
    // A successful import alone could just be the main-thread fallback.
    await page.evaluate(() => {
        window.Worker = new Proxy(window.Worker, {
            construct(target, args) {
                const worker = Reflect.construct(target, args) as Worker
                if (String(args[0]).includes('import-source.worker')) {
                    worker.addEventListener('message', ({ data }) => {
                        if (data?.sealed?.save) document.body.dataset.workerSealed = 'true'
                    })
                }
                return worker
            },
        })
    })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Large.pdf', mimeType: 'application/pdf', buffer: onePagePdf(306, 396, 0, 2 << 20),
    })
    await expect(button(page, 'Large')).toBeVisible()
    await expect(page.locator('body')).toHaveAttribute('data-worker-sealed', 'true')
    expect(modules).toHaveLength(1)
})

test('a blocked PDF worker and refused checkpoint never undo a confirmed import', async ({ page }, info) => {
    await createLibrary(page)
    const file = info.outputPath('Keep.pdf')
    await writeFile(file, onePagePdf(306, 396, 0, 2 << 20))
    await page.evaluate(() => {
        window.Worker = new Proxy(window.Worker, {
            construct(target, args) {
                if (String(args[0]).includes('import-source.worker')) {
                    document.body.dataset.blockedImport = 'true'
                    throw Error('Worker unavailable')
                }
                return Reflect.construct(target, args)
            },
        })
    })
    await page.route('**/checkpoints', route => route.fulfill({ status: 507, json: { reason: 'quota' } }))
    const refused = page.waitForResponse(r => r.url().endsWith('/checkpoints') && r.status() === 507)
    await page.getByLabel('Import files').setInputFiles(file)
    await expect(button(page, 'Keep')).toBeVisible()
    await refused
    await expect(page.locator('body')).toHaveAttribute('data-blocked-import', 'true')
    await page.unroute('**/checkpoints')
    await page.context().setOffline(true)
    await openNotebook(page, 'Keep')
    await expect(page.getByTestId('pdf-underlay')).toBeVisible()
})

test('selection keeps card images and a moved PDF reopens from the same browser offline', async ({ page }, info) => {
    await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    await createItem(page, 'Spare')
    const file = info.outputPath('Manual.pdf')
    await writeFile(file, onePagePdf(306, 396, 0, 9 << 20))
    await page.getByLabel('Import files').setInputFiles(file)
    const image = button(page, 'Manual').locator('img')
    const width = () => image.evaluate((img: HTMLImageElement) => img.naturalWidth)
    await expect.poll(width, { timeout: 30_000 }).toBe(384)
    const url = await image.getAttribute('src')
    const downloads: string[] = []
    let renders = 0
    page.on('worker', worker => { if (worker.url().includes('pdf.worker')) renders++ })
    page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path.includes('/objects/') || path.endsWith('/cover')) downloads.push(path)
    })
    await begin(page, 'Spare')
    await expect(image).toHaveAttribute('src', url!)
    await button(page, 'Manual').press('Space')
    await expect(button(page, 'Manual')).toHaveAttribute('aria-pressed', 'true')
    await button(page, 'Manual').press('Enter')
    await expect(button(page, 'Manual')).toHaveAttribute('aria-pressed', 'false')
    await button(page, 'Done').click()
    await expect(image).toHaveAttribute('src', url!)
    await begin(page, 'Spare')
    await button(page, 'Manual').click()
    await choose(page, 2, 'Archive')
    await button(page, 'Move here').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(button(page, 'Manual')).toHaveCount(0)
    await page.context().setOffline(true)
    await button(page, 'Archive').click()
    await expect.poll(width).toBe(384)
    expect(renders).toBe(0)
    expect(downloads).toEqual([])
    await openNotebook(page, 'Manual')
    await expect(page.locator('.tl-canvas')).toBeVisible()
})

test('moves a folder, notebook and PDF in one encrypted batch and keeps descendants in place', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Fieldwork', 'folder')
    await button(page, 'Fieldwork').click()
    await createItem(page, 'Survey sheets', 'folder')
    await button(page, 'Survey sheets').click()
    await createItem(page, 'Measurements')
    await button(page, 'Back to Library').click()
    await createItem(page, 'Archive', 'folder')
    await button(page, 'Archive').click()
    await createItem(page, '2026', 'folder')
    await button(page, 'Back to Library').click()
    await createItem(page, 'Daily notes')
    await createItem(page, 'Field notebook')
    await page.getByLabel('Import files').setInputFiles({
        name: 'Site plan.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['0 0 1']),
    })
    await expect(button(page, 'Site plan')).toBeEnabled()
    const normal = page.getByRole('group', { name: 'Library tools' })
    await expect(normal).toBeVisible()
    const before = await normal.boundingBox()
    const trigger = await begin(page, 'Daily notes')
    expect(await normal.boundingBox()).toEqual(before)
    await button(page, 'Select all').click()
    await expect(tools(page).getByRole('status')).toHaveText('5 selected')
    await button(page, 'Deselect all').click()
    await expect(tools(page)).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await begin(page, 'Daily notes')
    await button(page, 'Fieldwork').press('Space')
    await button(page, 'Daily notes').click()
    await button(page, 'Field notebook').click()
    await button(page, 'Site plan').click()
    const moved = ['Fieldwork', 'Site plan', 'Field notebook']
    for (const name of moved) await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true')
    const dialog = await choose(page, 3)
    await expect(dialog.getByRole('button', { name: 'Fieldwork' })).toBeDisabled()
    await expect(button(page, 'Move here')).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(button(page, 'Move')).toBeFocused()
    await expect(tools(page).getByRole('status')).toHaveText('3 selected')
    await choose(page, 3)
    await button(page, 'Cancel').click()
    await expect(dialog).toBeHidden()
    await choose(page, 3, 'Archive', '2026')
    const writes = trackWrites(page)
    const response = page.waitForResponse(commit)
    await button(page, 'Move here').click()
    const batch = await response
    expect(batch.ok()).toBe(true)
    const { items: rows } = batch.request().postDataJSON()
    expect(JSON.stringify(rows)).not.toMatch(/Fieldwork|Site plan|Field notebook|Archive/)
    expect(rows).toHaveLength(3) // Two notebook histories and their shared directory.
    expect(new Set(rows.map(({ stream }: { stream: string }) => stream)).size).toBe(3)
    for (const row of rows) expect(row.tag).toMatch(/^[0-9a-f]{64}$/)
    const feedback = page.getByRole('status').filter({ hasText: 'Moved 3 items to 2026.' })
    await expect(feedback).toBeVisible()
    await expect(trigger).toBeFocused()
    expect(writes).toEqual(['/api/encrypted/v3/commit'])

    const grid = await geometry(page)
    await button(page, 'Archive').hover()
    await button(page, 'Select Archive').click()
    expect(await geometry(page)).toEqual(grid)
    await button(page, 'Done').click()
    expect(await geometry(page)).toEqual(grid)
    await button(page, 'Archive').click()
    await expect(feedback).toHaveCount(0)

    // Read back from an independent browser that has no local revisions.
    const other = await peer(browser, code)
    await expect(button(other, 'Daily notes')).toBeVisible()
    for (const name of moved) await expect(button(other, name)).toHaveCount(0)
    await button(other, 'Archive').click()
    await button(other, '2026').click()
    for (const name of moved) await expect(button(other, name)).toBeVisible()
    await button(other, 'Fieldwork').click()
    await button(other, 'Survey sheets').click()
    await expect(button(other, 'Measurements')).toBeVisible()
    await other.close()
})

async function pair(page: Page) {
    const code = await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    await createItem(page, 'Alpha')
    await createItem(page, 'Beta')
    await begin(page, 'Alpha')
    await button(page, 'Beta').click()
    await choose(page, 2, 'Archive')
    return code
}

test('a drop reports progress and a failed commit preserves cards and in-flight covers', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    await createItem(page, 'Field notebook')
    const cover = await page.evaluateHandle(() => {
        const encode = HTMLCanvasElement.prototype.toBlob
        let calls = 0, release: () => void
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
            if (this.width === 384 && this.height === 512 && ++calls === 1) {
                release = () => encode.call(this, callback, ...args)
                return
            }
            return encode.call(this, callback, ...args)
        }
        return { count: () => calls, finish: () => release() }
    })
    await page.getByLabel('Import files').setInputFiles({ name: 'Unrelated.pdf', mimeType: 'application/pdf', buffer: onePagePdf() })
    await expect.poll(() => cover.evaluate(state => state.count())).toBe(1)
    const card = button(page, 'Field notebook')
    const original = await card.locator('img').elementHandle()
    const writes = trackWrites(page)
    const held = Promise.withResolvers<Route>()
    await page.route(commit, route => held.resolve(route), { times: 1 })
    await card.dragTo(button(page, 'Archive'))
    const request = await held.promise
    try {
        await expect(page.getByRole('status').filter({ hasText: /Moving .* to Archive/ })).toBeVisible()
        await expect(page.getByText('Moved 1 item to Archive.')).toHaveCount(0)
        expect(await original.evaluate(node => node.isConnected)).toBe(true)
    } finally { await request.fulfill({ status: 404 }) }
    await expect(page.getByRole('alert')).toContainText('confirm the move')
    await expect(page.getByText(/Moving .* to Archive/)).toHaveCount(0)
    await expect(card).toBeVisible()
    expect(await original.evaluate(node => node.isConnected)).toBe(true)
    await cover.evaluate(state => state.finish())
    const image = button(page, 'Unrelated').locator('img')
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(384)
    expect(await cover.evaluate(state => state.count())).toBe(1)
    await cover.dispose()
    await original.dispose()
    expect(writes).toEqual(['/api/encrypted/v3/commit'])
})

test('failed encrypted batch cannot fall back to separate writes', async ({ page, browser }) => {
    const code = await pair(page)
    const writes = trackWrites(page)
    await page.route(commit, route => route.fulfill({ status: 404 }))
    await button(page, 'Move here').click()
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('confirm the move')
    expect(writes).toEqual(['/api/encrypted/v3/commit'])
    const other = await peer(browser, code)
    for (const name of ['Alpha', 'Beta']) await expect(button(other, name)).toBeVisible()
    await button(other, 'Archive').click()
    await expect(other.locator('.wf-library-card')).toHaveCount(0)
    await other.close()
})

for (const after of [false, true]) {
    test(after ? 'reports an item moved again before the receipt arrives' : 'rejects the whole batch on a stale source',
        async ({ page, browser }) => {
            const code = await pair(page)
            let intercept!: (route: Route) => void
            const pending = new Promise<Route>(resolve => intercept = resolve)
            await page.route(commit, intercept, { times: 1 })
            await button(page, 'Move here').click()
            const route = await pending
            const response = after ? await route.fetch() : undefined
            await expect(button(page, 'Cancel')).toBeDisabled()
            await page.keyboard.press('Escape')
            await expect(page.getByRole('dialog')).toBeVisible()

            const other = await peer(browser, code)
            if (after) await button(other, 'Archive').click()
            await button(other, 'Actions for Beta').click()
            await menu(other, 'Move').click()
            await other.getByRole('dialog').getByRole('button', { name: after ? 'Library' : 'Archive' }).click()
            await button(other, 'Move here').click()
            await expect(other.getByRole('dialog')).toBeHidden()
            await expect(button(other, 'Beta')).toHaveCount(0)
            if (response) {
                expect(response.ok()).toBe(true)
                await route.fulfill({ response })
                await expect(page.getByRole('alert')).toContainText('Only 1 of 2 items are in Archive.')
            } else {
                await route.continue()
                await expect(page.getByRole('dialog').getByRole('alert')).toContainText('selection changed')
            }
            await other.reload()
            if (after) await button(other, 'Back to Library').click()
            await expect(button(other, after ? 'Beta' : 'Alpha')).toBeVisible()
            await button(other, 'Archive').click()
            await expect(button(other, after ? 'Alpha' : 'Beta')).toBeVisible()
            await other.close()
        })
}

test('clearing selection keeps checks, rows, captions and scroll position stable', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 480 })
    await createLibrary(page)
    const wrapped = 'Weft paired sync check'
    for (const name of ['Fieldwork', wrapped]) await createItem(page, name, 'folder')
    for (const name of ['Daily notes', 'Field notebook', 'Measurements']) await createItem(page, name)
    await page.evaluate(() => document.fonts.ready)
    const normal = await geometry(page)
    for (const name of ['Fieldwork', wrapped]) {
        const folder = button(page, name)
        const entry = button(page, 'Select ' + name)
        await folder.hover()
        await expect(entry).toHaveCSS('opacity', '1')
        const label = (await folder.locator('.wf-library-folder-name').boundingBox())!
        const box = (await entry.boundingBox())!
        expect(label.x + label.width <= box.x || box.x + box.width <= label.x).toBe(true)
    }
    const folder = button(page, wrapped)
    const entry = button(page, 'Select ' + wrapped)
    const icon = await entry.locator('.bulk-check').boundingBox()
    const folderIcon = folder.locator('svg').first()
    const start = await folderIcon.boundingBox()
    expect(icon!.x).toBeGreaterThan(start!.x + start!.width)
    await entry.click()
    await expect(folder).toHaveAttribute('aria-pressed', 'true')
    expect(await folder.locator('.bulk-check').boundingBox()).toEqual(icon)
    expect(await folderIcon.boundingBox()).toEqual(start)
    expect(await geometry(page)).toEqual(normal)
    await page.mouse.move(0, 0)
    const scrolled = await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return scrollY })
    expect(scrolled).toBeGreaterThan(0)
    await button(page, 'Done').click()
    await expect(folder).toBeFocused()
    await expect(entry).toHaveCSS('opacity', '0')
    await expect(page.locator('[data-bulk-selected="true"]')).toHaveCount(0)
    expect(await page.evaluate(() => scrollY)).toBe(scrolled)
    expect(await geometry(page)).toEqual(normal)

    const last = page.locator('.wf-library-card').last()
    await last.getByRole('button', { name: /^Actions for / }).click()
    await menu(page, 'Select items').click()
    await expect(tools(page)).toBeVisible()
    expect(await page.evaluate(() => scrollY)).toBe(scrolled)
    await last.getByRole('button', { pressed: true }).click()
    await expect(tools(page)).toHaveCount(0)
    await folder.hover()
    await entry.click()
    await folder.click()
    await expect(tools(page)).toHaveCount(0)
    expect(await geometry(page)).toEqual(normal)
})

test('losing the last selected card on refresh keeps keyboard focus in the visible grid', async ({ page, browser }) => {
    await page.setViewportSize({ width: 768, height: 540 })
    const code = await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    for (let i = 0; i < 12; i++) await createItem(page, 'Extra ' + i)
    await createItem(page, 'Field notebook')
    const other = await peer(browser, code)
    await begin(page, 'Field notebook')
    await expect(button(page, 'Done')).toBeFocused()
    // Leave only the first row’s captions in the viewport.
    const scrolled = await page.locator('.wf-library-card-link').first().evaluate(link => {
        window.scrollBy(0, link.getBoundingClientRect().bottom + 16)
        return scrollY
    })
    expect(scrolled).toBeGreaterThan(0)
    await button(other, 'Field notebook').dragTo(button(other, 'Archive'))
    await expect(button(other, 'Field notebook')).toHaveCount(0)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(tools(page)).toHaveCount(0)
    await expect(page.locator('.wf-library-card-link:focus')).toBeInViewport()
    expect(await page.evaluate(() => scrollY)).toBe(scrolled)
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => scrollY)).toBe(scrolled)
    await other.close()
})

test.describe('folder selection on touch', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

    test('touch and hold selects a folder, releasing keeps it selected and a later tap opens it', async ({ page, context }) => {
        await createLibrary(page)
        await createItem(page, 'Fieldwork', 'folder')
        const folder = button(page, 'Fieldwork')
        const { x, y, width, height } = (await folder.boundingBox())!
        const cdp = await context.newCDPSession(page)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] })
        await expect(tools(page).getByRole('status')).toHaveText('1 selected')
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await expect(folder).toHaveAttribute('aria-pressed', 'true')
        await button(page, 'Done').tap()
        await folder.tap()
        await expect(button(page, 'Back to Library')).toBeVisible()
    })
})

test('Select all skips notebooks that are still on the tablet', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    await createItem(page, 'Field notebook')
    await createItem(page, 'Daily notes')
    // Keep the real encrypted relay. Only the tablet availability changes.
    await page.route('**/api/encrypted/**', async route => {
        const req = route.request()
        if (new URL(req.url()).pathname.endsWith('/events')) return route.continue()
        if (new URL(req.url()).pathname.endsWith('/window')) {
            const { scopes } = req.postDataJSON()
            return route.fulfill({ json: { free: true, limit: 1024 ** 3, paused: false, capacity: false,
                status: scopes.length ? [[scopes[0], 'tablet']] : [] }, headers: { 'x-weft-window': '1' } })
        }
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'x-weft-window': '1' } })
    })
    await page.reload()
    const held = page.locator('.wf-library-card').filter({ hasText: 'Not syncing' })
    await expect(held).toHaveCount(1)
    await page.locator('[data-tablet-sync] button').hover()
    await expect(page.getByRole('group', { name: 'Tablet sync details' })).toContainText(/Tablet only · Device unknown\s*1/)
    await expect(page.getByText(/50 days/).filter({ visible: true })).toBeVisible()
    await expect(held.getByRole('button', { name: 'Not syncing', exact: true })).toHaveCSS('color', 'rgb(180, 35, 24)')
    await button(page, 'Archive').hover()
    await button(page, 'Select Archive').click()
    await button(page, 'Select all').click()
    await expect(tools(page).getByRole('status')).toHaveText('2 selected')
    await expect(held.locator('.wf-library-card-link')).toBeDisabled()
    await page.goto('/settings')
    await button(page, 'Advanced recovery').click()
    await button(page, 'Save recovery key').click()
    const partial = button(page, 'Save key for hosted files')
    await expect(partial).toBeVisible()
    const download = page.waitForEvent('download')
    await partial.click()
    expect((await download).suggestedFilename()).toBe('hosted-library.weft-key')
})

test('a pending local edit names the paused notebook before a verified key export', async ({ page, browser, context }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Local journal')
    await openNotebook(page, 'Local journal')
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    await context.setOffline(true)
    await addText(page, 'Not sent yet')
    await button(page, 'Close').click()
    await expect(button(page, 'Local journal')).toBeVisible()
    const other = await peer(browser, code)
    await other.goto('/settings')
    await button(other, 'Storage & sync').click()
    const sync = other.getByRole('checkbox', { name: 'Sync Local journal' })
    await sync.click()
    await expect(sync).not.toBeChecked()
    await other.close()

    const writes = trackWrites(page)
    await context.setOffline(false)
    await expect(page.getByText('Edits to “Local journal”', { exact: false })).toBeVisible()
    await page.goto('/settings')
    await button(page, 'Advanced recovery').click()
    await button(page, 'Save recovery key').click()
    await expect(page.getByRole('alert')).toContainText('Resume sync for “Local journal”')
    expect(writes).toEqual([])
})

test('Settings distinguishes active sync from the total with retained copies', async ({ page }) => {
    await createLibrary(page)
    await page.route('**/api/account/library', async route => {
        const response = await route.fetch()
        const account = await response.json()
        // An older archive can be larger than the active signed history.
        account.usage = { bytes: 3 * 1024 ** 3, limit: 1024 ** 3,
            combined: { active: 1024 ** 2, bytes: 2 * 1024 ** 3, limit: 2 * 1024 ** 3 } }
        return route.fulfill({ response, json: account })
    })
    await page.goto('/settings')
    await button(page, 'Storage & sync').click()
    const sync = page.getByRole('dialog', { name: 'Storage & sync' })
    await expect(sync.getByText('Active sync · 1 MiB of 1 GiB')).toBeVisible()
    await expect(sync.getByText('Including recovery copies and uploads · 2 GiB of 2 GiB')).toBeVisible()
    await expect(sync.getByText(/You can still export your notes/)).toBeVisible()
})

test('Settings keeps a paused notebook in the same folder when sync resumes', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Work', 'folder')
    await button(page, 'Work').click()
    await createItem(page, 'Journal')
    await page.goto('/settings')
    await button(page, 'Storage & sync').click()
    const sync = page.getByRole('dialog', { name: 'Storage & sync' })
    await expect(sync.getByText(/used$/)).toBeVisible()
    await sync.getByRole('button', { name: 'Work' }).click()
    const choice = sync.getByRole('checkbox', { name: 'Sync Journal' })
    await choice.click()
    await expect(choice).not.toBeChecked()
    await page.reload()
    await button(page, 'Storage & sync').click()
    await sync.getByRole('button', { name: 'Work' }).click()
    await expect(choice).not.toBeChecked()
    await choice.click()
    await expect(choice).toBeChecked()
    await page.goto('/library')
    await button(page, 'Work').click()
    await expect(button(page, 'Journal')).toBeVisible()
})

test('folder Trash preserves the subtree and restores it after a reload', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Research', 'folder')
    await button(page, 'Research').click()
    await createItem(page, 'Drafts', 'folder')
    await button(page, 'Drafts').click()
    await createItem(page, 'Field notes')
    await button(page, 'Back to Library').click()
    const remove = async (accept: boolean) => {
        await button(page, 'Actions for Research').click()
        page.once('dialog', dialog => accept ? dialog.accept() : dialog.dismiss())
        await menu(page, 'Move to Trash').click()
    }
    await remove(false)
    await expect(button(page, 'Research')).toBeVisible()
    await remove(true)
    await expect(button(page, 'Trash')).toBeEnabled()
    await expect(button(page, 'Research')).toHaveCount(0)
    await page.reload()
    await button(page, 'Trash').click()
    await expect(page.getByText(/use Trash on your tablet/)).toBeVisible()
    await expect(page.getByRole('button', { name: /permanently delete|empty trash/i })).toHaveCount(0)
    await button(page, 'Research').click()
    await expect(button(page, 'Restore Drafts')).toHaveCount(0)
    await button(page, 'Drafts').click()
    await expect(button(page, 'Field notes')).toBeVisible()
    await button(page, 'Trash').click()
    await button(page, 'Restore Research').click()
    await expect(button(page, 'Restore Research')).toHaveCount(0)
    await button(page, 'Back to Library').click()
    await button(page, 'Research').click()
    await button(page, 'Drafts').click()
    await openNotebook(page, 'Field notes')
})

test('the entire Sort tooltip fits at the right edge and closes when the menu opens', async ({ page }) => {
    await createLibrary(page)
    const sort = button(page, 'Sort documents')
    for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 680 })
        await sort.hover()
        const tip = await sort.evaluate(node => {
            const s = getComputedStyle(node, '::after')
            return [s.content, s.right, s.transform, parseFloat(s.width)]
        })
        expect(tip.slice(0, 3)).toEqual(['"Sort documents"', '0px', 'none'])
        expect(tip[3]).toBeGreaterThan(65)
        await sort.click()
        await expect(page.getByRole('menuitemradio').first()).toBeVisible()
        expect(await sort.evaluate(node => getComputedStyle(node, '::after').content)).toBe('none')
        await page.keyboard.press('Escape')
    }
})

test('folder Trash responds before the commit and restores the card on rejection', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Field trip', 'folder')
    await button(page, 'Field trip').click()
    await createItem(page, 'Itinerary')
    await button(page, 'Back to Library').click()
    await createItem(page, 'Neighbour', 'folder')
    const pending = page.getByRole('status').filter({ hasText: 'Moving “Field trip” to Trash' })
    const folder = button(page, 'Field trip')
    const writes = trackWrites(page)
    for (const reject of [true, false]) {
        let hold!: (route: Route) => void
        const held = new Promise<Route>(resolve => hold = resolve)
        await page.route(commit, hold, { times: 1 })
        await button(page, 'Actions for Field trip').click()
        page.once('dialog', dialog => dialog.accept())
        await menu(page, 'Move to Trash').click()
        const route = await held
        try {
            await expect(pending).toBeVisible({ timeout: 1000 })
            await expect(folder).toHaveCount(0)
            await expect(button(page, 'Neighbour')).toBeVisible()
            await expect(button(page, 'Trash')).toHaveCount(0)
        } finally {
            if (reject) await route.fulfill({ status: 409 })
            else {
                // Commit for real, then lose the response. Only readback
                // can establish that the folder is now in Trash.
                expect((await route.fetch()).ok()).toBe(true)
                await route.abort()
            }
        }
        await expect(pending).toHaveCount(0)
        if (reject) {
            await expect(page.getByRole('alert')).toContainText('folder changed')
            await expect(folder).toBeEnabled()
            await folder.click()
            await expect(button(page, 'Itinerary')).toBeVisible()
            await button(page, 'Back to Library').click()
        }
    }
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.getByRole('status').filter({ hasText: '“Field trip” is in Trash.' })).toBeVisible()
    expect(writes).toEqual(['/api/encrypted/v3/commit', '/api/encrypted/v3/commit'])
    await expect(folder).toHaveCount(0)
    await button(page, 'Trash').click()
    await folder.click()
    await expect(button(page, 'Itinerary')).toBeVisible()
})
