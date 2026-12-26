import { directoryId, notebookAppend } from './v3'
import { readFile } from 'node:fs/promises'
import { randomFillSync } from 'node:crypto'
import { expect } from '@playwright/test'
import { onePagePdf } from './pdf-fixture'
import { addText, button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'

test('an offline update leaves the open editor and its pending edit in place', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Updating')
    await openNotebook(page, 'Updating')
    await page.evaluate(async () => { await navigator.serviceWorker.ready })
    await context.setOffline(true)
    await addText(page, 'Still editing')
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    await context.route('**/api/**', route => route.abort())
    await context.setOffline(false)
    const opened = await page.evaluate(async () => {
        await navigator.serviceWorker.register('/service-worker.js?next')
        return performance.timeOrigin
    })
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain('?next')
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(opened)
    await context.setOffline(true)
    const next = await context.newPage()
    await next.goto(page.url())
    for (const tab of [page, next]) {
        await expect(tab.locator('.tl-shape[data-shape-type=text]')).toContainText('Still editing')
    }
})

test('a saved edit survives an offline reload and reaches another browser from the library', async ({ browser, context, page }) => {
    await page.addInitScript(() => {
        navigator.storage.persist = async () => { sessionStorage.setItem('requested-storage', 'yes'); return false }
    })
    const key = await createLibrary(page)
    await createItem(page, 'Offline notebook')
    await openNotebook(page, 'Offline notebook')
    const directory = directoryId(page)
    await page.evaluate(async () => { await navigator.serviceWorker.ready })
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)

    await context.setOffline(true)
    await addText(page, 'Written offline')
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    // A page link should reopen the same offline page directly.
    await page.reload()
    await expect(page.locator('.tl-shape[data-shape-type=text]')).toContainText('Written offline')
    await button(page, 'Close').click()
    await expect(button(page, 'Offline notebook')).toBeVisible()
    const upload = page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await context.setOffline(false)
    await upload
    await expect(page.getByText('Edits saved on this device.', { exact: false })).toBeHidden()

    const other = await browser.newPage()
    await login(other)
    await unlock(other, key)
    await openNotebook(other, 'Offline notebook')
    await expect(other.locator('.tl-shape[data-shape-type=text]')).toContainText('Written offline')
    await other.close()
    const cached = await page.evaluate(async () =>
        (await Promise.all((await caches.keys()).map(async id => (await caches.open(id)).keys()))).flat().map(req => new URL(req.url).pathname))
    expect(cached.some(path => path.includes('weft_revisions') && path.endsWith('.wasm'))).toBe(true)
    expect(cached.some(path => path.includes('/read-paper.worker-') && path.endsWith('.js'))).toBe(true)
    expect(await page.evaluate(() => sessionStorage.getItem('requested-storage'))).toBeNull()
    expect(cached.every(path => !path.startsWith('/api/'))).toBe(true)
})

for (const otherBook of ['Open', 'Other']) {
    test(`a second tab saves ${otherBook} offline and closes while the first notebook is open`, async ({ browser, context, page }) => {
        const key = await createLibrary(page)
        await createItem(page, 'Open')
        await openNotebook(page, 'Open')
        const directory = directoryId(page)
        const second = await context.newPage()
        await second.goto('/library')
        await expect(button(second, 'Sort documents')).toBeVisible()
        if (otherBook === 'Other') await createItem(second, otherBook)
        await openNotebook(second, otherBook)
        await context.setOffline(true)
        await addText(second, 'Saved in the closed tab')
        await expect(second.getByText('Saved in this browser.', { exact: true })).toBeVisible()
        await second.close()
        await page.bringToFront()
        const upload = page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
        await context.setOffline(false)
        await upload

        const other = await browser.newPage()
        await login(other)
        await unlock(other, key)
        await openNotebook(other, otherBook)
        await expect(other.locator('.tl-shape[data-shape-type=text]')).toContainText('Saved in the closed tab')
        await other.close()
        if (otherBook === 'Open') {
            await expect(page.locator('.tl-shape[data-shape-type=text]')).toContainText('Saved in the closed tab', { timeout: 12_000 })
        }
    })
}

test.describe('storage', () => {
    // Keep the app bundle out of the test quota.
    test.use({ serviceWorkers: 'block' })

    function source(mib: number) {
        const size = mib * 1024 * 1024
        const pdf = onePagePdf(120, 120, 0, size)
        // Keep the PDF large after compression.
        randomFillSync(pdf, pdf.indexOf(' '.repeat(1024)), size)
        return pdf
    }

    test('a failed paper worker falls back, then a fresh offline read uses the worker again', async ({ page, browser, baseURL }) => {
        const code = await createLibrary(page)
        await page.getByLabel('Import files').setInputFiles({ name: 'Read.pdf', mimeType: 'application/pdf', buffer: source(6) })
        await expect(button(page, 'Read')).toBeEnabled({ timeout: 15_000 })
        const reader = await browser.newPage({ baseURL, serviceWorkers: 'block' })
        await login(reader)
        await unlock(reader, code)
        const reads = await reader.evaluateHandle(() => {
            const counts = { attempts: 0, replies: 0 }
            Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
                apply(send, worker, args) {
                    if (args[0]?.plan && args[0]?.objects instanceof Map) {
                        if (++counts.attempts === 1) {
                            worker.dispatchEvent(new MessageEvent('messageerror'))
                            return
                        }
                        worker.addEventListener('message', (e: MessageEvent) => {
                            if (e.data instanceof Uint8Array) counts.replies++
                        })
                    }
                    return Reflect.apply(send, worker, args)
                },
            })
            return counts
        })
        await openNotebook(reader, 'Read')
        await expect(reader.getByTestId('pdf-underlay')).toBeVisible()
        expect(await reads.jsonValue()).toEqual({ attempts: 1, replies: 0 })
        await button(reader, 'Close').click()
        // The library may already have a sealed thumbnail from the importing
        // browser. Otherwise it reads the local paper once to draw it.
        await expect(reader.locator('.wf-library-cover img')).toBeVisible()
        const cover = await reads.jsonValue()
        expect([{ attempts: 1, replies: 0 }, { attempts: 2, replies: 1 }]).toContainEqual(cover)
        await reader.context().setOffline(true)
        await openNotebook(reader, 'Read')
        await expect(reader.getByTestId('pdf-underlay')).toBeVisible()
        expect(await reads.jsonValue()).toEqual({ attempts: cover.attempts + 1, replies: cover.replies + 1 })
        await reader.close()
    })

    test('a PDF that only partly fits leaves room for the next import', async ({ page, context, baseURL }) => {
        const cdp = await context.newCDPSession(page)
        const origin = new URL(baseURL!).origin
        await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 18 * 1024 * 1024 })
        await createLibrary(page)
        for (const [name, size] of [['Large', 19], ['Small', 3]] as const) {
            await page.getByLabel('Import files').setInputFiles({ name: name + '.pdf', mimeType: 'application/pdf', buffer: source(size) })
            await expect(button(page, name)).toBeEnabled({ timeout: 15_000 })
        }
        await openNotebook(page, 'Small')
        await expect(page.getByTestId('pdf-underlay')).toBeVisible()
    })

    for (const quota of [7, 18]) test(`an oversized import preserves recent books at ${quota} MiB, even after a failed open`, async ({ page, context, baseURL }) => {
        const cdp = await context.newCDPSession(page)
        const origin = new URL(baseURL!).origin
        await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: quota * 1024 * 1024 })
        await createLibrary(page)
        const read = async (name: string) => {
            await openNotebook(page, name)
            await expect(page.getByTestId('pdf-underlay')).toBeVisible()
            await button(page, 'Close').click()
        }
        for (const [name, size] of [['Earlier', 3], ['Recent', 3], ['Too big', quota + 1]] as const) {
            await page.getByLabel('Import files').setInputFiles({ name: name + '.pdf', mimeType: 'application/pdf', buffer: source(size) })
            await expect(button(page, name)).toBeEnabled({ timeout: 15_000 })
            if (name !== 'Too big') await read(name)
        }
        await context.setOffline(true)
        await read('Recent')
        await read('Earlier')
        await context.setOffline(false)
        await button(page, 'Too big').click()
        await expect(page.getByText(/This browser is out of space/)).toBeVisible()
        await context.setOffline(true)
        await read('Recent')
        await read('Earlier')
    })

    test('keeps recently read PDFs offline and downloads an evicted PDF on demand', async ({ page, context, baseURL }) => {
        const cdp = await context.newCDPSession(page)
        const origin = new URL(baseURL!).origin
        await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 7 * 1024 * 1024 })
        await createLibrary(page)
        const pdf = source(3)
        const read = async (name: string) => {
            await openNotebook(page, name)
            await expect(page.getByTestId('pdf-underlay')).toBeVisible()
            await button(page, 'Close').click()
        }
        const importPdf = async (name: string) => {
            await page.getByLabel('Import files').setInputFiles({ name: name + '.pdf', mimeType: 'application/pdf', buffer: pdf })
            await read(name)
        }
        await importPdf('Recent')
        await importPdf('Older')
        // Reading online could silently download a prematurely evicted PDF.
        await context.setOffline(true)
        await read('Recent')
        await context.setOffline(false)
        let verified = 0
        await page.route('**/api/encrypted/v3/*/read', route => {
            if (route.request().postDataJSON()?.headers && ++verified === 1) return route.abort()
            return route.continue()
        })
        await importPdf('Latest')
        expect(verified).toBeGreaterThan(1)
        // Leave the browser cache enabled for offline PDF.js worker loads.
        await page.unroute('**/api/encrypted/v3/*/read')
        await context.setOffline(true)
        await read('Recent')
        await read('Latest')
        await button(page, 'Older').click()
        await expect(page.getByText('Reconnect to open this document.')).toBeVisible()
        await context.setOffline(false)
        await read('Older')
    })
})

test('a cold offline tab can edit on a remembered browser after sign-in expires', async ({ context, page }) => {
    await createLibrary(page)
    await createItem(page, 'Train')
    await openNotebook(page, 'Train')
    const directory = directoryId(page)
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
    await page.close()
    await context.setOffline(true)
    const offline = await context.newPage()
    await offline.clock.install({ time: new Date(Date.now() + 366 * 86400000) })
    const calls: string[] = []
    offline.on('request', request => { if (request.url().includes('/api/')) calls.push(request.url()) })
    // The installed app starts at the site root, even offline.
    await offline.goto('/')
    await offline.waitForURL('**/library')
    await expect(button(offline, 'Use a recovery code')).toHaveCount(0)
    await expect(offline.locator('header.wf-topbar [aria-disabled=true]')).toHaveText(['Settings'])
    await openNotebook(offline, 'Train')
    await addText(offline, 'From the train')
    await expect(offline.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    await button(offline, 'Close').click()
    await context.setOffline(false)
    await expect(button(offline, 'Reconnect')).toBeVisible()
    await expect(button(offline, 'Add tablet')).toHaveCount(0)
    expect(calls).toEqual([])
    await button(offline, 'Reconnect').click()
    await expect(offline.getByTestId('selfhost-login')).toBeVisible()
    await offline.clock.setSystemTime(new Date())
    await offline.close()
    const online = await context.newPage()
    const upload = online.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await login(online)
    await upload
    await openNotebook(online, 'Train')
    await expect(online.locator('.tl-shape[data-shape-type=text]')).toContainText('From the train')
})

test('signing out in another tab saves the last deletion under the original account', async ({ context, page }) => {
    await createLibrary(page)
    await createItem(page, 'Across tabs')
    await openNotebook(page, 'Across tabs')
    await addText(page, 'Remove me')
    await button(page, 'Close').click()
    const settings = await context.newPage()
    await settings.goto('/settings')
    const leave = button(settings, 'Sign out')
    await expect(leave).toBeVisible()
    await page.bringToFront()
    await openNotebook(page, 'Across tabs')
    const shape = page.locator('.tl-shape[data-shape-type=text]')
    await expect(shape).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expect(shape).toHaveCount(0)
    // Sign out before the editor’s debounce expires.
    await leave.evaluate((button: HTMLButtonElement) => button.click())
    await page.waitForURL('**/login')
    await login(page)
    await openNotebook(page, 'Across tabs')
    await expect(shape).toHaveCount(0)
})

test('signing out in another tab keeps rejected text available to its owner', async ({ context, page }) => {
    await createLibrary(page)
    await createItem(page, 'Draft')
    await openNotebook(page, 'Draft')
    await page.getByTestId('tools.device-text').click()
    await expect(page.locator('[data-shape-type=device-text] .ProseMirror')).toBeFocused()
    const draft = 'Draft '.repeat(5500) + 'end'
    await page.keyboard.insertText(draft)
    await page.keyboard.press('Escape')
    await expect(button(page, 'Edit draft')).toBeVisible()
    const settings = await context.newPage()
    await settings.goto('/settings')
    await button(settings, 'Sign out').click()
    await page.waitForURL('**/login')
    await login(page)
    await openNotebook(page, 'Draft')
    const download = page.waitForEvent('download')
    await button(page, 'Download unsaved text').click()
    expect(await readFile(await (await download).path(), 'utf8')).toBe(draft)
})
