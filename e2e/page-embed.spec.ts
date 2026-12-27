import { expect, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { createRootText, insertText, Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { addText, button, canvas, createItem, createLibrary, openNotebook, test } from './notebook'
import { directoryId } from './v3'

// Even disposable invitations must stay out of recordings and diagnostics.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 20_000 })
test.setTimeout(180_000)

async function openShare(page: Page, url: string) {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/share[?#]/.test(url)) throw Error('Expected a local share')
    // A navigation error normally includes the entire URL.
    try { await page.goto(url) }
    catch { throw Error('Could not load the test invitation') }
}

async function dropPhoto(page: Page, color: string, comment: string) {
    const dataTransfer = await page.evaluateHandle(async ({ color, comment }) => {
        const image = document.createElement('canvas')
        image.width = image.height = 200
        const ctx = image.getContext('2d')!
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 200, 200)
        const jpeg = await new Promise<Blob>(resolve => image.toBlob(blob => resolve(blob!), 'image/jpeg'))
        const tag = new Uint8Array([0xff, 0xfe, 0, comment.length + 2])
        const data = new DataTransfer()
        data.items.add(new File([jpeg.slice(0, 2), tag, comment, jpeg.slice(2)], 'photo.jpg', { type: 'image/jpeg' }))
        return data
    }, { color, comment })
    const box = (await canvas(page).boundingBox())!
    await canvas(page).dispatchEvent('drop', { dataTransfer, clientX: box.x + box.width / 2, clientY: box.y + 450 })
    await expect(page.locator('[data-shape-type=image]')).toHaveCount(1)
}

async function pixels(image: Locator) {
    await expect(image).toBeVisible({ timeout: 30_000 })
    return image.evaluate(async (img: HTMLImageElement) => {
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        let red = 0, blue = 0, black = 0
        for (let i = 0; i < data.length; i += 4) {
            if (data[i]! > 200 && data[i + 2]! < 50) red++
            if (data[i + 2]! > 200 && data[i]! < 50) blue++
            if (data[i]! + data[i + 1]! + data[i + 2]! < 150) black++
        }
        return { red, blue, black, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))] }
    })
}

test('a signed-out iframe reads only the printed page, stays fixed across a move and closes on revoke', async ({ page, browser, baseURL }) => {
    const click = (name: string) => button(page, name).click()
    const title = 'Private notebook title', marker = 'Private other page', metadata = 'private camera location'
    await createLibrary(page)
    await createItem(page, 'Archive', 'folder')
    await createItem(page, title)
    await openNotebook(page, title)
    const first = page.url()
    await addText(page, marker)
    await dropPhoto(page, 'red', marker)
    await click('Page 1')
    await click('Create new page')
    await expect(button(page, 'Page 2')).toBeVisible()
    await addText(page, 'Blue sample')
    await dropPhoto(page, 'blue', metadata)
    const original = page.url()
    const library = directoryId(page)
    const privateValues = [title, marker, metadata, ...new URL(original).hash.split('/').slice(-2), first.split('/').pop()!, library]
    await click('Share')
    const modal = page.getByRole('dialog')
    await modal.getByRole('radio', { name: 'Embed this page' }).check()
    await expect(modal).toContainText('fixed picture of page 2 only')
    await click('Create embed')
    const codeField = modal.getByLabel('Embed code')
    const code = await codeField.inputValue()
    const url = await modal.getByLabel('View link', { exact: true }).inputValue()
    expect(privateValues.some(value => code.includes(value))).toBe(false)
    expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    // Select the code on clipboard denial. Keep the follow-up copy inside
    // this test profile instead of putting test credentials on the OS clipboard.
    await page.evaluate(() => {
        let denied = true
        Object.defineProperty(navigator, 'clipboard', { value: {
            async writeText(text: string) {
                if (denied) { denied = false; throw Error('Denied') }
                Object.assign(window, { copiedEmbed: text })
            },
        } })
    })
    await click('Copy embed')
    await expect(modal.getByRole('alert')).toContainText('copy the embed code')
    expect(await codeField.evaluate((el: HTMLInputElement) => el.selectionEnd === el.value.length && el.selectionStart === 0)).toBe(true)
    await click('Copy embed')
    const copied = await page.evaluate(() => (window as Window & { copiedEmbed?: string }).copiedEmbed)
    expect(copied === code).toBe(true)
    const inspected = execFileSync(homedir() + '/.bun/bin/bun', ['--no-env-file', 'e2e/inspect-embed.ts'], {
        input: JSON.stringify({ url, library, privateValues }), encoding: 'utf8',
    })
    expect(JSON.parse(inspected)).toEqual({
        role: 'view', saves: 1, pages: 1, sheets: 1, files: ['content', 'pdf'], privateData: false,
        listGrants: 401, directory: 403, write: 403,
    })

    const [, stream, token, key] = new URL(url).hash.split('.')
    const visitor = await browser.newContext()
    const wiki = await visitor.newPage()
    const leaks: string[] = []
    let checks = 0
    let unreachable = true
    // The braid.org wiki passes raw iframe HTML through Markdown. Exercise
    // the resulting markup on another site, without contacting the wiki.
    // Use a genuine loopback origin. A fulfilled navigation has no peer
    // address and Chromium can block its local subframes before they load.
    const server = createServer((_, res) => {
        res.setHeader('Content-Type', 'text/html')
        res.end('<!doctype html><main style="max-width:750px"></main>')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const host = 'http://localhost:' + (server.address() as AddressInfo).port + '/wiki'
    await visitor.route('**/*', async route => {
        const request = route.request()
        if (request.url() === host) return route.continue()
        const { origin, pathname } = new URL(request.url())
        if (origin !== baseURL) {
            leaks.push('external request')
            return route.abort()
        }
        const headers = await request.allHeaders()
        if (pathname === '/api/shares/access') checks++
        const allowed = pathname === '/api/shares/access' || pathname.startsWith('/api/encrypted/v3/' + stream + '/')
        if (pathname.startsWith('/api/') && (headers.cookie || headers.referer ||
            headers.authorization !== 'Bearer ' + token || !allowed)) leaks.push('unexpected guest request')
        if (request.url().includes(token!) || request.url().includes(key!) ||
            JSON.stringify(headers).includes(key!) || request.postDataBuffer()?.includes(key!)) leaks.push('invitation in request')
        if (unreachable && pathname === '/api/shares/access') return route.abort('internetdisconnected')
        return route.continue()
    })
    const render = () => wiki.locator('main').evaluate((el, html) => { el.innerHTML = html }, copied!)
    const frame = wiki.frameLocator('iframe')
    const image = frame.getByRole('img', { name: 'Shared notebook page' })
    try {
        await wiki.goto(host)
        await render()
        await expect(frame.getByRole('alert')).toContainText('Check your connection')
        await expect(image).toHaveCount(0)
        unreachable = false
        await frame.getByRole('button', { name: 'Try again' }).click()
        const initial = await pixels(image)
        expect(initial.blue).toBeGreaterThan(100)
        expect(initial.black).toBeGreaterThan(100)
        expect(initial.red).toBe(0)
        await expect(frame.getByText('Fixed preview')).toBeVisible()
        await expect(frame.locator('.tl-canvas, [contenteditable], input')).toHaveCount(0)
        expect(await image.evaluate(img => img.clientHeight > img.parentElement!.clientHeight)).toBe(true)
        await frame.getByRole('button', { name: 'Fit page' }).click()
        await expect(frame.getByRole('button', { name: 'Fit width' })).toBeVisible()
        expect(await image.evaluate(img => img.clientHeight === img.parentElement!.clientHeight)).toBe(true)
        await wiki.setViewportSize({ width: 360, height: 740 })
        expect(await image.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        expect(checks).toBe(2)
        const stored = await image.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage]))
        expect(stored.includes(token!) || stored.includes(key!) || privateValues.some(v => stored.includes(v))).toBe(false)
        await page.bringToFront()
        await click('Close branches')
        await click('Text — T')
        await canvas(page).click({ position: { x: 400, y: 180 } })
        await page.keyboard.type('Later private edit')
        await page.keyboard.press('Escape')
        await page.getByTitle('Rename notebook').click()
        await page.getByLabel('Notebook title').fill('Moved')
        await page.getByLabel('Notebook title').press('Enter')
        await click('Close')
        await click('Actions for Moved')
        await page.getByRole('menuitem', { name: 'Move', exact: true }).click()
        await modal.getByRole('button', { name: 'Archive', exact: true }).click()
        await click('Move here')
        await expect(modal).toHaveCount(0)
        await click('Archive')
        await openNotebook(page, 'Moved')
        await expect(page).toHaveURL(original)
        await expect(page.locator('.tl-shape[data-shape-type=text]').filter({ hasText: 'Later private edit' })).toHaveCount(1)
        await click('Share')
        await click('Show view link')
        expect(await codeField.inputValue() === code).toBe(true)
        await wiki.bringToFront()
        await wiki.reload()
        await render()
        expect(await pixels(image)).toEqual(initial)
        await visitor.setOffline(true)
        await expect(frame.getByText('Offline.')).toBeVisible()
        await page.bringToFront()
        await click('Revoke view link')
        await click('Confirm revoke')
        await expect(codeField).toHaveCount(0)
        await expect(image).toBeVisible()
        await visitor.setOffline(false)
        await wiki.bringToFront()
        const denied = frame.getByRole('alert')
        await expect(denied).toContainText('no longer gives access', { timeout: 20_000 })
        await expect(image).toHaveCount(0)
        await wiki.reload()
        await render()
        await expect(denied).toContainText('no longer gives access')
        await expect(image).toHaveCount(0)
        expect(checks).toBe(4)
        expect(leaks).toEqual([])
    } finally {
        server.close()
        await visitor.close()
    }
})

test('a tablet page with native eraser gestures still prints and opens through the standard view link', async ({ page, browser }) => {
    await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    insertText(doc, null, 'Visible ink', { authorUuid })
    // An invisible gesture below the canvas limit must not extend the page.
    for (const tool of [Pen.ERASER, Pen.ERASER_AREA, Pen.FINELINER_1]) doc.appendLine({
        kind: 'line', tool, color: PenColor.BLACK, timestamp: { part1: 0, part2: 0 },
        moveId: null, thicknessScale: 2, startingLength: 0, points: tool === Pen.FINELINER_1 ? [] :
            [{ x: 30, y: 12_000, speed: 0, width: 20, direction: 0, pressure: 128 }],
    }, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Tablet.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Tablet')
    await expect(page.locator('[data-shape-type=device-text]')).toHaveText('Visible ink')
    await page.setViewportSize({ width: 360, height: 740 })
    await button(page, 'Share').click()
    const modal = page.getByRole('dialog')
    await modal.getByRole('radio', { name: 'Embed this page' }).check()
    await button(page, 'Create embed').click()
    await expect(modal.getByRole('button', { name: 'Copy embed' })).toBeEnabled()
    expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    const url = await modal.getByLabel('View link', { exact: true }).inputValue()
    const guest = await browser.newPage({ viewport: { width: 360, height: 740 } })
    try {
        await openShare(guest, url)
        await expect(guest.getByText('View only', { exact: true })).toBeVisible()
        expect((await pixels(guest.getByTestId('pdf-underlay'))).black).toBeGreaterThan(100)
        await expect(guest.locator('.tl-shape[data-shape-type=text]')).toHaveCount(0)
        await expect(button(guest, 'Next page')).toHaveCount(0)
    } finally { await guest.close() }
})

test('the presentation flag cannot upgrade a normal one-page link or open a guest editor', async ({ page, browser }) => {
    await createLibrary(page)
    await createItem(page, 'Ordinary notebook')
    await openNotebook(page, 'Ordinary notebook')
    await addText(page, 'Ordinary text')
    await button(page, 'Share').click()
    const modal = page.getByRole('dialog')
    await expect(modal.getByRole('radio', { name: 'Embed this page' })).not.toBeChecked()
    for (const role of ['view', 'edit'] as const) {
        await button(page, 'Create ' + role + ' link').click()
        const url = new URL(await modal.getByLabel(role === 'view' ? 'View link' : 'Edit link', { exact: true }).inputValue())
        await expect(modal.getByLabel('Embed code')).toHaveCount(0)
        url.search = '?embed'
        const guest = await browser.newPage()
        let accesses = 0, reads = 0
        guest.on('request', req => {
            const path = new URL(req.url()).pathname
            if (path === '/api/shares/access') accesses++
            if (path.startsWith('/api/encrypted/')) reads++
        })
        try {
            await openShare(guest, url.href)
            await expect(guest.getByRole('alert')).toContainText('isn’t a page embed')
            await expect(guest.locator('.tl-canvas, img, [contenteditable]')).toHaveCount(0)
            expect(accesses).toBe(1)
            if (role === 'edit') expect(reads).toBe(0)
        } finally { await guest.close() }
    }
})

test('creating an embed from History prints the selected version even when Main already has new ink', async ({ page, browser }) => {
    await createLibrary(page)
    await createItem(page, 'Earlier sheet')
    await openNotebook(page, 'Earlier sheet')
    await addText(page, 'Later private writing')
    await dropPhoto(page, 'red', 'later photo')
    await button(page, 'Sync').click()
    await button(page, 'History').click()
    await page.getByLabel('Page version', { exact: true }).selectOption({ label: 'Version 1' })
    await expect(button(page, 'Restore')).toBeVisible()
    await button(page, 'Share').click()
    const modal = page.getByRole('dialog')
    await expect(modal).toContainText('Selected version of Main')
    await modal.getByRole('radio', { name: 'Embed this page' }).check()
    await button(page, 'Create embed').click()
    const src = await modal.getByLabel('Embed code').evaluate((el: HTMLInputElement) => {
        const html = new DOMParser().parseFromString(el.value, 'text/html')
        return html.querySelector('iframe')!.src
    })
    const reader = await browser.newPage()
    try {
        await openShare(reader, src)
        const sheet = await pixels(reader.getByRole('img', { name: 'Shared notebook page' }))
        expect(sheet.red + sheet.black).toBe(0)
        await expect(reader.getByText('Fixed preview')).toBeVisible()
    } finally { await reader.close() }
})

test('a failed print discards the pending view grant without falling back to a notebook link', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Print retry')
    await openNotebook(page, 'Print retry')
    await addText(page, 'Only as pixels')
    await button(page, 'Share').click()
    const modal = page.getByRole('dialog')
    await modal.getByRole('radio', { name: 'Embed this page' }).check()
    await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toBlob
        HTMLCanvasElement.prototype.toBlob = function (callback, ...options) {
            if (options[0] !== 'image/jpeg') return encode.call(this, callback, ...options)
            HTMLCanvasElement.prototype.toBlob = encode
            callback(null)
        }
    })
    const discarded = page.waitForResponse(r => r.url().endsWith('/api/shares') && r.request().method() === 'DELETE')
    await button(page, 'Create embed').click()
    expect((await discarded).ok()).toBe(true)
    await expect(modal.getByRole('alert')).toContainText('couldn’t print this page')
    await expect(modal.locator('input[readonly]')).toHaveCount(0)
    await expect(button(page, 'Show view link')).toHaveCount(0)
    await button(page, 'Create embed').click()
    await expect(button(page, 'Copy embed')).toBeEnabled({ timeout: 30_000 })
})
