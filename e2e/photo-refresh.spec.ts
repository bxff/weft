import { expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { zip } from '../fixtures/archive'
import { RmDocument } from '../packages/rm-format/src/index'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { addText, button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId } from './v3'

test('a failed clipboard save keeps the draft visible and the retry saves the original', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Retry')
    await openNotebook(page, 'Retry')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const raw = readFileSync('fixtures/test-photo.png').toString('base64')
    const release = await page.evaluateHandle(({ directory, raw }) => {
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (value, key) {
            if (typeof key === 'string' && /^v3\/[a-f0-9]{32}\/writer$/.test(key) && key.split('/')[1] !== directory)
                throw new DOMException('Full', 'QuotaExceededError')
            return put.call(this, value, key)
        }
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} })
        const items = new DataTransfer()
        items.items.add(new File([Uint8Array.from(atob(raw), c => c.charCodeAt(0))], 'photo.png', { type: 'image/png' }))
        const event = new ClipboardEvent('paste', { clipboardData: items, bubbles: true, cancelable: true })
        if (!event.clipboardData?.files.length) Object.defineProperty(event, 'clipboardData', { value: items })
        document.querySelector('.tl-canvas')!.dispatchEvent(event)
        return () => { IDBObjectStore.prototype.put = put }
    }, { directory: directoryId(page), raw })
    const photo = page.locator('[data-shape-type=image] img')
    const original = () => photo.evaluateAll(async (nodes, raw) => {
        const img = nodes[0] as HTMLImageElement | undefined
        if (nodes.length !== 1 || img?.naturalWidth !== 58 || img.naturalHeight !== 96 ||
            !img.src.startsWith('blob:')) return false
        const bytes = new Uint8Array(await (await fetch(img.src)).arrayBuffer()), expected = atob(raw)
        return bytes.length === expected.length && bytes.every((b, i) => b === expected.charCodeAt(i))
    }, raw)
    try {
        await expect(page.getByText('Couldn’t save edits.', { exact: true })).toBeVisible()
        await expect.poll(original).toBe(true)
    } finally { await release.evaluate(done => done()) }
    await button(page, 'Close').click()
    await expect(button(page, 'Retry')).toBeVisible()
    await openNotebook(page, 'Retry')
    await expect.poll(original).toBe(true)
})

test('a remote label does not decode an unchanged page photo again', async ({ page, browser }) => {
    const key = await createLibrary(page)
    const id = crypto.randomUUID(), sheet = crypto.randomUUID(), assetUuid = crypto.randomUUID()
    const authorUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    const original = RmDocument.empty(authorUuid)
    applyOps(original, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename,
        vertices: [-100, 50, 0, 0, 100, 50, 1, 0, 100, 250, 1, 1, -100, 250, 0, 1],
    }], { authorUuid })
    const png = readFileSync('fixtures/test-photo.png')
    const book = zip([
        [id + '.metadata', JSON.stringify({ type: 'DocumentType' })],
        [id + '.content', JSON.stringify({ formatVersion: 1, pages: [sheet] })],
        [id + '/' + sheet + '.rm', original.serialize()],
        [id + '/' + sheet + '/' + filename, png],
    ])
    await page.getByLabel('Import files').setInputFiles({ name: 'Picture.rmdoc', buffer: book, mimeType: 'application/zip' })
    const conversions = await page.evaluateHandle(size => {
        let count = 0, encoded = 0
        const create = URL.createObjectURL
        URL.createObjectURL = data => {
            if (data instanceof Blob && data.type === 'image/png' && data.size === size) count++
            return create(data)
        }
        const original = FileReader.prototype.readAsDataURL
        FileReader.prototype.readAsDataURL = function (blob) {
            if (blob.type === 'image/png' && blob.size === size) encoded++
            original.call(this, blob)
        }
        return () => ({ count, encoded })
    }, png.byteLength)
    await openNotebook(page, 'Picture')
    const photo = page.locator('[data-shape-type=image] img')
    const ready = () => photo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 1)
    await expect.poll(ready).toBe(true)
    expect(await conversions.evaluate(read => read())).toEqual({ count: 1, encoded: 0 })
    const originalUrl = await photo.getAttribute('src')
    const peer = await browser.newPage()
    await login(peer)
    await unlock(peer, key)
    await openNotebook(peer, 'Picture')
    await expect.poll(() => peer.locator('[data-shape-type=image] img')
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 1)).toBe(true)
    await addText(peer, 'Caption')
    await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await peer.close()
    await page.bringToFront()
    await expect(page.locator('[data-shape-type=text]').filter({ hasText: 'Caption' })).toBeVisible({ timeout: 12000 })
    await expect.poll(ready).toBe(true)
    expect(await conversions.evaluate(read => read())).toEqual({ count: 1, encoded: 0 })
    expect(await photo.getAttribute('src')).toBe(originalUrl)
})

test('offline photo paste and saved reopen display the original without base64 expansion', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Palette')
    await openNotebook(page, 'Palette')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await context.setOffline(true)
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
    // Track just this original. It exceeds the inline threshold and fits in
    // one encrypted object. The cover renderer can also read it after close.
    const probe = await page.evaluateHandle(async () => {
        const digest = async (bytes: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].join('.')
        const c = document.createElement('canvas')
        c.width = 512
        c.height = 384
        const ctx = c.getContext('2d')!
        const raw = ctx.createImageData(c.width, c.height)
        let value = 73
        for (let i = 0; i < raw.data.length; i++) {
            value = (Math.imul(value, 1664525) + 1013904223) >>> 0
            raw.data[i] = i % 4 === 3 ? 255 : value >>> 24
        }
        ctx.putImageData(raw, 0, 0)
        const blob = await new Promise<Blob>(resolve => c.toBlob(b => resolve(b!)))
        const file = new File([blob], 'swatch.png', { type: 'image/png' })
        const original = await digest(await file.arrayBuffer())
        const pixels = await digest(raw.data.buffer)
        let chars = 0, created = 0, released = 0, reads = 0
        const urls = new Set<string>()
        const read = FileReader.prototype.readAsDataURL
        FileReader.prototype.readAsDataURL = function (data) {
            if (data.type === file.type && data.size === file.size) {
                this.addEventListener('load', () => { chars += String(this.result).length }, { once: true })
            }
            read.call(this, data)
        }
        const make = URL.createObjectURL, drop = URL.revokeObjectURL
        URL.createObjectURL = data => {
            const url = make(data)
            if (data instanceof Blob && data.type === file.type && data.size === file.size) {
                urls.add(url)
                created++
            }
            return url
        }
        URL.revokeObjectURL = url => {
            if (urls.delete(url)) released++
            drop(url)
        }
        const get = IDBObjectStore.prototype.get
        IDBObjectStore.prototype.get = function (key) {
            const request = get.call(this, key)
            if (String(key).includes('/object/')) request.addEventListener('success', () => {
                if (request.result?.byteLength === file.size + 41) reads++
            })
            return request
        }
        return {
            send: () => {
                // Exercise the event path without ever consulting the OS clipboard.
                Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} })
                const data = new DataTransfer()
                data.items.add(file)
                const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
                // Firefox constructs an empty transfer for synthetic paste events.
                if (!event.clipboardData?.files.length) Object.defineProperty(event, 'clipboardData', { value: data })
                if (event.clipboardData?.files[0]?.size !== file.size) throw Error('Missing paste fixture')
                document.querySelector('.tl-canvas')!.dispatchEvent(event)
                return event.defaultPrevented
            },
            size: file.size, pixels, original,
            counts: () => ({ reads, chars, created, released, active: urls.size }),
            copy() {
                // Keep synthetic content out of the system clipboard.
                const result = Promise.withResolvers<string>()
                let started = false
                Object.defineProperty(navigator, 'clipboard', { value: {
                    async write(items: ClipboardItem[]) {
                        started = true
                        try {
                            const html = await (await items[0]!.getType('text/html')).text()
                            const payload = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-tldraw]')!
                            const src: string = JSON.parse(payload.textContent!).data.assets[0].props.src
                            const prefix = 'data:image/png;base64,'
                            if (!src.startsWith(prefix)) throw Error('Missing original in clipboard data')
                            const binary = atob(src.slice(prefix.length))
                            result.resolve(await digest(Uint8Array.from(binary, ch => ch.charCodeAt(0)).buffer))
                        } catch (error) { result.reject(error) }
                    },
                } })
                document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }))
                if (!started) throw Error('Missed the clipboard gesture')
                return result.promise
            },
        }
    })
    expect(await probe.evaluate(p => p.send())).toBe(true)
    const image = page.locator('[data-shape-type=image] img')
    const ready = async () => {
        await expect.poll(() => image.evaluateAll(list => list.map(node => (node as HTMLImageElement).naturalWidth))).toEqual([512])
        return image.evaluate(async node => {
            const img = node as HTMLImageElement
            await img.decode()
            const bitmap = document.createElement('canvas')
            bitmap.width = img.naturalWidth
            bitmap.height = img.naturalHeight
            const ctx = bitmap.getContext('2d')!
            ctx.drawImage(img, 0, 0)
            const bytes = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
            const pixels = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].join('.')
            return { pixels, scheme: img.src.split(':')[0] }
        })
    }
    const counts = () => probe.evaluate(p => p.counts())
    const { pixels, original, size } = await probe.evaluate(({ pixels, original, size }) => ({ pixels, original, size }))
    const first = await ready()
    const draftUrl = await image.getAttribute('src')
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    // The initial commit must keep the visible draft alive without reading
    // from the previous revision, where its attachment does not exist.
    const paste = await counts()
    expect(paste).toEqual({ reads: 0, chars: 0, created: 1, released: 0, active: 1 })
    expect(await image.getAttribute('src')).toBe(draftUrl)
    expect(await ready()).toEqual(first)
    await button(page, 'Close').click()
    await expect(button(page, 'Palette')).toBeVisible()
    await expect.poll(async () => (await counts()).active).toBe(0)
    await openNotebook(page, 'Palette')
    const second = await ready()
    const reopen = await counts()
    console.log('Original photo display', { size, paste, reopen })
    expect(first).toEqual({ pixels, scheme: 'blob' })
    expect(second).toEqual(first)
    expect(reopen).toMatchObject({ chars: 0, created: 2, released: 1, active: 1 })
    await page.locator('[data-shape-type=image]').click()
    expect(await probe.evaluate(p => p.copy())).toBe(original)
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('tool.image-download').click(),
    ])
    expect(download.suggestedFilename()).toMatch(/^[0-9a-f-]{36}\.png$/)
    const hash = createHash('sha256').update(readFileSync(await download.path())).digest()
    expect([...hash].join('.')).toBe(original)

    // A duplicate shares the live asset. Deleting one placement must not
    // disturb its sibling. The last deletion should release it before close.
    const shared = await image.getAttribute('src')
    await page.keyboard.press('ControlOrMeta+d')
    await expect.poll(() => image.evaluateAll(nodes => nodes.map(node => node.getAttribute('src'))))
        .toEqual([shared, shared])
    await page.keyboard.press('Delete')
    await expect(image).toHaveCount(1)
    expect(await image.getAttribute('src')).toBe(shared)
    expect(await counts()).toMatchObject({ created: 2, released: 1, active: 1 })
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await expect(image).toHaveCount(0)
    await expect.poll(counts).toMatchObject({ created: 2, released: 2, active: 0 })
    await page.keyboard.press('ControlOrMeta+z')
    expect(await ready()).toEqual(first)
    expect(await image.getAttribute('src')).not.toBe(shared)
    expect(await counts()).toMatchObject({ created: 3, released: 2, active: 1 })
    await page.keyboard.press('ControlOrMeta+a')
    expect(await probe.evaluate(p => p.copy())).toBe(original)
    await button(page, 'Close').click()
    await expect.poll(async () => (await counts()).active).toBe(0)
    await context.setOffline(false)
})
