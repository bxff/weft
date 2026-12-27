import { readFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend, tabletFixture } from './v3'

const png = readFileSync('fixtures/test-photo.png').toString('base64')
const browserDrawing = readFileSync('fixtures/tldraw-browser.html', 'utf8')
const nestedDrawing = readFileSync('fixtures/tldraw-browser-images.html', 'utf8').replace('{{test-photo.png}}', png)
const officeDrawing = readFileSync('fixtures/tldraw-office.html', 'utf8').replace('{{test-photo.png}}', png)

// Use the real keyboard paste and SDK decoder. No mock clipboard, direct
// store insertions, or network dependency on a live tldraw site.
async function paste(page: Page, html: string, bitmap = false) {
    await page.bringToFront()
    await page.evaluate(async ({ html, preview }) => {
        const data: Record<string, Blob> = {
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob(['Source Target to Editable text'], { type: 'text/plain' }),
        }
        if (preview) data['image/png'] = new Blob([Uint8Array.from(atob(preview), c => c.charCodeAt(0))], { type: 'image/png' })
        await navigator.clipboard.write([new ClipboardItem(data)])
    }, { html, preview: bitmap ? png : null })
    await page.keyboard.press('ControlOrMeta+v')
}

const shape = (page: Page, type: string) => page.locator(`.tl-shape[data-shape-type=${type}]`)

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]

async function enableDebug(page: Page) {
    if (await page.evaluate(() => 'editor' in window)) return
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByText('Toggle debug mode', { exact: true }).click()
    await page.waitForFunction(() => 'editor' in window)
}

// Saved images use short-lived object URLs. Compare all the displayed
// bytes and media types, including across a reload or a second browser.
async function checkImages(page: Page, originals: string[]) {
    await expect.poll(() => shape(page, 'image').locator('img').evaluateAll(async (images, urls) => {
        if (images.length !== urls.length) return false
        const remaining = [...urls]
        for (const image of images as HTMLImageElement[]) {
            if (image.naturalWidth !== 58 || image.naturalHeight !== 96 ||
                !/^(blob:|data:image\/)/.test(image.src)) return false
            const response = await fetch(image.src).catch(() => null)
            if (!response?.ok) return false
            const blob = await response.blob()
            const data = new Uint8Array(await blob.arrayBuffer())
            const expected = remaining.findIndex(url => {
                if (!url.startsWith('data:' + blob.type + ';base64,')) return false
                const raw = atob(url.slice(url.indexOf(',') + 1))
                return raw.length === data.length && data.every((b, i) => b === raw.charCodeAt(i))
            })
            if (expected < 0) return false
            remaining.splice(expected, 1)
        }
        return !remaining.length
    }, originals)).toBe(true)
}

async function checkDrawing(page: Page, photo: boolean) {
    await expect(page.locator('.tl-shape')).toHaveCount(photo ? 8 : 7)
    const boxes = shape(page, 'geo')
    await expect(boxes.filter({ hasText: 'Source' })).toHaveCount(1)
    await expect(boxes.filter({ hasText: 'Target' })).toHaveCount(1)
    await expect(shape(page, 'arrow')).toHaveText('to')
    await expect(shape(page, 'text')).toHaveText('Editable text')
    for (const type of ['group', 'line', 'draw']) await expect(shape(page, type)).toHaveCount(1)
    const paper = (await page.getByTestId('editor-page-border').boundingBox())!
    const target = (await boxes.filter({ hasText: 'Target' }).boundingBox())!
    expect(target.x + target.width).toBeLessThanOrEqual(paper.x + paper.width)
    if (photo) await checkImages(page, ['data:image/png;base64,' + png])
}

async function drag(page: Page, type: string, dx: number, dy: number) {
    await page.keyboard.press('Escape')
    await page.keyboard.press('v')
    const item = type === 'geo' ? shape(page, type).filter({ hasText: 'Target' }) : shape(page, type)
    const box = (await item.boundingBox())!
    // The wave begins at the shape's local origin and crosses above and
    // below it. The DOM rectangle's center can land on blank paper.
    const x = type === 'draw' ? box.x : box.x + box.width / 2
    const y = type === 'draw' ? box.y : box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 12 })
    await page.mouse.up()
    await expect.poll(async () => (await item.boundingBox())!.x - box.x).toBeCloseTo(dx, 0)
}

test.beforeEach(async ({ context, browserName }) => {
    test.skip(browserName !== 'chromium', 'Chromium supports clipboard read/write grants in Playwright')
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
})

async function openDiagram(page: Page) {
    const key = await createLibrary(page)
    await createItem(page, 'Diagram')
    await openNotebook(page, 'Diagram')
    await canvas(page).click()
    return key
}

test('tldraw.com paste keeps arrow bindings and moves grouped objects together after reload', async ({ page }) => {
    await openDiagram(page)
    const directory = directoryId(page)
    const saved = () => page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await Promise.all([saved(), paste(page, browserDrawing)])
    await checkDrawing(page, false)
    await page.reload()
    await checkDrawing(page, false)
    const span = async () => (await shape(page, 'arrow').boundingBox())!.width
    const before = await span()
    await Promise.all([saved(), drag(page, 'geo', -70, 25)])
    await expect.poll(span).toBeLessThan(before - 60)
    const top = async () => (await shape(page, 'line').boundingBox())!.y
    const start = await top()
    await Promise.all([saved(), drag(page, 'text', -20, 60)])
    await expect.poll(top).toBeCloseTo(start + 60, 0)
    const text = shape(page, 'text')
    const label = (await text.boundingBox())!
    await page.mouse.dblclick(label.x + label.width / 2, label.y + label.height / 2)
    await expect(text.locator('.ProseMirror')).toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.insertText('Edited in Weft')
    await page.keyboard.press('Escape')
    const inkX = (await shape(page, 'draw').boundingBox())!.x
    await Promise.all([saved(), drag(page, 'draw', 32, 36)])
    await button(page, 'Close').click()
    await openNotebook(page, 'Diagram')
    await expect(text).toHaveText('Edited in Weft')
    expect((await shape(page, 'draw').boundingBox())!.x).toBeCloseTo(inkX + 32, 0)
})

test('Office paste saves an editable drawing and its image offline as one undo step', async ({ page, context, browser }) => {
    test.setTimeout(120_000)
    const key = await openDiagram(page)
    const directory = directoryId(page)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await context.setOffline(true)
    await paste(page, officeDrawing)
    await checkDrawing(page, true)
    const saved = page.getByText('Saved in this browser.', { exact: true })
    await expect(saved).toBeVisible()
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    await expect(saved).toBeVisible()
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await checkDrawing(page, true)
    await expect(saved).toBeVisible()
    await page.reload()
    await checkDrawing(page, true)
    const x = (await shape(page, 'image').boundingBox())!.x
    await drag(page, 'image', -82, 40)
    await button(page, 'Close').click()
    await expect(button(page, 'Diagram')).toBeVisible()
    const uploaded = page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await context.setOffline(false)
    await uploaded
    await expect(page.getByText('Edits saved on this device.', { exact: false })).toBeHidden()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, key)
        await openNotebook(peer, 'Diagram')
        await checkDrawing(peer, true)
        expect((await shape(peer, 'image').boundingBox())!.x).toBeCloseTo(x - 82, 0)
    } finally {
        await peer.close()
    }
})

test('an editable drawing takes precedence over a bitmap, and an ordinary bitmap still pastes', async ({ page }) => {
    await openDiagram(page)
    await paste(page, browserDrawing, true)
    await checkDrawing(page, false)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    await paste(page, '<span>Image preview</span>', true)
    await expect(shape(page, 'image')).toHaveCount(1)
    await expect(page.locator('.tl-shape')).toHaveCount(1)
})

test('a nested group and an arrow retain different placements of one PNG', async ({ page }) => {
    await openDiagram(page)
    await page.getByTestId('layers-toggle').click()
    await page.getByTestId('layer-add').click()
    await page.getByTestId('layer-row-Layer 2').click()
    await paste(page, nestedDrawing)
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    // The two placements share bytes. Only the rotated one moves with the group.
    const images = async () => shape(page, 'image').evaluateAll(nodes => nodes.map(node =>
        node.getBoundingClientRect().toJSON() as DOMRect).sort((a, b) => a.x - b.x))
    const [left, right] = await images()
    await drag(page, 'text', -34, 43)
    await button(page, 'Close').click()
    await openNotebook(page, 'Diagram')
    await expect(shape(page, 'image')).toHaveCount(2)
    await page.getByTestId('layers-toggle').click()
    await page.getByTestId('layer-eye-Layer 2').click()
    // Groups are containers without painted marks of their own.
    await expect(page.locator('.tl-shape:not([data-shape-type=group])')).toHaveCount(0)
    await page.getByTestId('layer-eye-Layer 2').click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    const [grouped, separate] = await images()
    expect(grouped!.x).toBeCloseTo(left!.x - 34, 0)
    expect(grouped!.y).toBeCloseTo(left!.y + 43, 0)
    expect(separate!.x).toBeCloseTo(right!.x, 0)
    expect(separate!.y).toBeCloseTo(right!.y, 0)

    await checkImageBindings(page)
})

// Inspect the SDK's restored transforms and actual binding endpoints.
async function checkImageBindings(page: Page) {
    await enableDebug(page)
    const restored = await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        return editor.getCurrentPageShapes().flatMap(s => s.type === 'image' ? [{
            grouped: editor.getShapeAncestors(s).some(parent => parent.type === 'group'),
            flip: [s.props.flipX, s.props.flipY],
            angle: editor.getShapePageTransform(s).decompose().rotation,
            arrows: editor.getBindingsToShape(s, 'arrow').length,
        }] : [])
    })
    expect(restored).toContainEqual({ grouped: true, flip: [true, false], angle: expect.closeTo(0.32, 4), arrows: 0 })
    expect(restored).toContainEqual({ grouped: false, flip: [false, true], angle: expect.closeTo(0, 4), arrows: 1 })
}

test('undo restores a shared image deleted before the first save, even after a peer refresh and reopening', async ({ page, browser }) => {
    test.setTimeout(120_000)
    const key = await openDiagram(page)
    await enableDebug(page)
    const directory = directoryId(page)
    const saved = () => page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    // Delete in the first frame, before the journal debounce, without
    // depending on the round-trip time of a second Playwright command.
    await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const stop = editor.sideEffects.registerAfterCreateHandler('shape', s => {
            if (s.type !== 'image' || s.parentId !== editor.getCurrentPageId()) return
            stop()
            requestAnimationFrame(() => {
                editor.markHistoryStoppingPoint('delete')
                editor.deleteShape(s.id)
            })
        })
    })
    await Promise.all([saved(), paste(page, nestedDrawing)])
    await expect(page.locator('.tl-shape')).toHaveCount(10)
    await expect(shape(page, 'image')).toHaveCount(1)
    // A remote edit reconciles the surviving placement without adding
    // an entry to the local Undo stack.
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, key)
        await openNotebook(peer, 'Diagram')
        await addText(peer, 'Caption')
        await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    } finally { await peer.close() }
    await page.bringToFront()
    await expect(shape(page, 'text').filter({ hasText: 'Caption' })).toBeVisible()
    const original = 'data:image/png;base64,' + png
    await checkImages(page, [original])
    await Promise.all([saved(), page.keyboard.press('ControlOrMeta+z')])
    await expect(page.locator('.tl-shape')).toHaveCount(12)
    await button(page, 'Close').click()
    await openNotebook(page, 'Diagram')
    await checkImages(page, [original, original])
    await expect(page.locator('.tl-shape')).toHaveCount(12)
    await checkImageBindings(page)
})

test('redoing a saved PNG paste and duplicating in one batch persists both placements', async ({ page }) => {
    await openDiagram(page)
    await enableDebug(page)
    const directory = directoryId(page)
    const saved = () => page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await Promise.all([saved(), page.evaluate(raw => {
        const items = new DataTransfer()
        items.items.add(new File([Uint8Array.from(atob(raw), c => c.charCodeAt(0))], 'photo.png', { type: 'image/png' }))
        document.querySelector('.tl-canvas')!.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: items, bubbles: true, cancelable: true,
        }))
    }, png)])
    const original = 'data:image/png;base64,' + png
    await checkImages(page, [original])
    await Promise.all([saved(), page.keyboard.press('ControlOrMeta+z')])
    await expect(shape(page, 'image')).toHaveCount(0)
    // Keep both commands in one turn, before the editor projects the Redo.
    await Promise.all([saved(), page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        editor.redo()
        const photo = editor.getCurrentPageShapes().find(s => s.type === 'image')!
        editor.duplicateShapes([photo.id], { x: 96, y: 0 })
    })])
    await checkImages(page, [original, original])
    await page.reload()
    await checkImages(page, [original, original])
})

test('an embedded photo survives a failed Keep as ink and a later layer save', async ({ page, baseURL }) => {
    test.setTimeout(120_000)
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await createItem(page, 'Diagram')
    await openNotebook(page, 'Diagram')
    const directory = directoryId(page)
    const saved = () => page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await Promise.all([saved(), addText(page, 'PLAN')])
    await button(page, 'Close').click()
    await expect(button(page, 'Diagram')).toBeVisible()
    await tablet('pierce-label')
    await openNotebook(page, 'Diagram')
    await button(page, 'Sync').click()
    await expect(button(page, 'Sync')).toBeEnabled()
    const release = button(page, 'Keep as ink')
    await expect(release).toBeVisible()
    await canvas(page).click()
    const restore = await page.evaluateHandle(directory => {
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (value, key) {
            if (typeof key === 'string' && /^v3\/[a-f0-9]{32}\/writer$/.test(key) && key.split('/')[1] !== directory)
                throw new DOMException('Full', 'QuotaExceededError')
            return put.call(this, value, key)
        }
        return () => { IDBObjectStore.prototype.put = put }
    }, directory)
    const original = ['data:image/png;base64,' + png]
    const image = shape(page, 'image').locator('img')
    let draft: string | null
    try {
        await paste(page, officeDrawing)
        await expect(page.getByText('Couldn’t save edits.', { exact: true })).toBeVisible()
        await checkImages(page, original)
        draft = await image.getAttribute('src')
        expect(draft).toMatch(/^blob:/)
        // This second failed commit still reconciles the provisional page.
        await release.click()
        await expect(release).toHaveCount(0)
        expect(await image.evaluateAll(nodes => nodes.map(n => n.getAttribute('src')))).toEqual([draft])
        await checkImages(page, original)
    } finally { await restore.evaluate(done => done()) }
    await page.getByTestId('layers-toggle').click()
    await Promise.all([saved(), page.getByTestId('layer-add').click()])
    await checkImages(page, original)
    expect(await image.getAttribute('src')).toBe(draft)
    await page.reload()
    await checkImages(page, original)
    await expect(release).toHaveCount(0)
})

test('two pastes with the same source IDs keep independent PNG and JPEG assets', async ({ page }) => {
    await openDiagram(page)
    const jpeg = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 58
        canvas.height = 96
        canvas.getContext('2d')!.fillRect(0, 0, 58, 96)
        return canvas.toDataURL('image/jpeg')
    })
    const original = 'data:image/png;base64,' + png
    const changed = officeDrawing.replace(original, jpeg).replace('"mimeType":"image/png"', '"mimeType":"image/jpeg"')
    const directory = directoryId(page)
    const saved = () => page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
    await Promise.all([saved(), paste(page, officeDrawing)])
    // Cutting an image selection must still leave the original intact.
    await page.keyboard.press('ControlOrMeta+x')
    await Promise.all([saved(), paste(page, changed)])
    await expect(page.locator('.tl-shape')).toHaveCount(16)
    await page.reload()
    await expect(shape(page, 'arrow')).toHaveCount(2)
    await expect(shape(page, 'group')).toHaveCount(2)
    await checkImages(page, [original, jpeg])
})

test('a remote image rejects the whole selection without loading it or falling back to a bitmap', async ({ page }) => {
    await openDiagram(page)
    const url = 'https://remote.invalid/photo.png'
    const requests: string[] = []
    await page.route(url, route => { requests.push(route.request().url()); return route.abort() })
    await paste(page, officeDrawing.replace('data:image/png;base64,' + png, url), true)
    await expect(page.getByText(/Couldn’t paste this tldraw selection/)).toBeVisible()
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    expect(requests).toEqual([])
})

test('an undecodable embedded file leaves the existing page and its undo history alone', async ({ page }) => {
    await openDiagram(page)
    await paste(page, browserDrawing)
    await checkDrawing(page, false)
    // Keep a genuine PNG header and trailer. Passing the notebook's file
    // check alone does not mean a browser can actually display the picture.
    const input = Buffer.from(png, 'base64')
    const broken = Buffer.concat([input.subarray(0, 40), input.subarray(-12)]).toString('base64')
    await paste(page, officeDrawing.replace(png, broken))
    await expect(page.getByText(/Couldn’t paste this tldraw selection/)).toBeVisible()
    await checkDrawing(page, false)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})

test('a malformed image record cannot crash the canvas or partially paste', async ({ page }) => {
    await openDiagram(page)
    await enableDebug(page)
    await paste(page, officeDrawing)
    await checkDrawing(page, true)
    const bad = await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const data = structuredClone(editor.getContentFromCurrentPage(editor.getSelectedShapeIds())!)
        const record = data.shapes.find(s => s.type === 'image')!
        Object.assign(record.props, { w: 'broken' })
        return '<div data-tldraw>' + JSON.stringify({ type: 'application/tldraw', kind: 'content', version: 2, data }) + '</div>'
    })
    await paste(page, bad)
    await expect(page.getByText(/Couldn’t paste this tldraw selection/)).toBeVisible()
    await expect(canvas(page)).toBeVisible()
    await checkDrawing(page, true)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})

test('a broken tldraw envelope does not flatten to the bitmap preview', async ({ page }) => {
    await openDiagram(page)
    await paste(page, '<div data-tldraw>{"type":"application/tldraw","data":"broken"}</div>', true)
    await expect(page.getByText(/Couldn’t paste this tldraw selection/)).toBeVisible()
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})
