import { readFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { button, canvas, createItem, createLibrary, expectPagePhoto, login, openNotebook, test, unlock } from './notebook'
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
    if (photo) await expectPagePhoto(page, 58, 96, 'data:image/png;base64,' + png)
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
    expect(restored).toHaveLength(2)
    expect(restored).toContainEqual({ grouped: true, flip: [true, false], angle: expect.closeTo(0.32, 4), arrows: 0 })
    expect(restored).toContainEqual({ grouped: false, flip: [false, true], angle: expect.closeTo(0, 4), arrows: 1 })
}

test('re-attach restores the exact arrow target when two pasted photos share bytes', async ({ page, baseURL }) => {
    test.setTimeout(120_000)
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await createItem(page, 'Photos')
    await openNotebook(page, 'Photos')
    await canvas(page).click()
    await paste(page, nestedDrawing)
    await expect(shape(page, 'image')).toHaveCount(2)
    await checkImageBindings(page)
    const exchange = async () => {
        const sync = button(page, 'Sync')
        await sync.click()
        await expect(sync).toBeEnabled()
        await expect(page.getByRole('alert')).toHaveCount(0)
    }
    const close = async () => {
        await exchange()
        await button(page, 'Close').click()
        await expect(button(page, 'Photos')).toBeVisible()
    }
    await close()
    const target = await tablet('erase-photo-arrow')
    await page.reload()
    await openNotebook(page, 'Photos')
    await exchange()
    const actions = page.getByTestId('detached-actions')
    await expect(actions).toBeVisible()
    await button(page, 'Re-attach').click()
    await button(page, 'Cancel').click()
    await expect(actions).toBeVisible()
    await button(page, 'Re-attach').click()
    await button(page, 'Apply replacement').click()
    await expect(actions).toHaveCount(0)
    await checkImageBindings(page)
    await close()
    expect(await tablet('photo-arrow-target')).toBe(target)
    await openNotebook(page, 'Photos')
    await checkImageBindings(page)
    const arrowHeight = async () => page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const image = editor.getCurrentPageShapes().find(s => s.type === 'image' && s.props.flipY)!
        const [link] = editor.getBindingsToShape(image, 'arrow')
        return editor.getShapePageBounds(link!.fromId)!.h
    })
    const before = await arrowHeight()
    await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const target = editor.getCurrentPageShapes().find(s => s.type === 'image' && s.props.flipY)!
        editor.updateShape({ id: target.id, type: 'image', y: target.y + 210 })
    })
    expect(Math.abs(await arrowHeight() - before)).toBeGreaterThan(40)
    await close()
    await openNotebook(page, 'Photos')
    await checkImageBindings(page)
    expect(Math.abs(await arrowHeight() - before)).toBeGreaterThan(40)
})

test('undo restores a shared image deleted before the first save, even after reopening', async ({ page }) => {
    await openDiagram(page)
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
    await Promise.all([saved(), page.keyboard.press('ControlOrMeta+z')])
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    await button(page, 'Close').click()
    await openNotebook(page, 'Diagram')
    await expect(shape(page, 'image')).toHaveCount(2)
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    await checkImageBindings(page)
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
    await expect.poll(() => shape(page, 'image').locator('img').evaluateAll((images, urls) =>
        images.length === 2 && urls.every(url => images.some(img => (img as HTMLImageElement).src === url)),
        [original, jpeg])).toBe(true)
})

test('a remote image rejects the whole selection without loading it or falling back to a bitmap', async ({ page }) => {
    await openDiagram(page)
    const url = 'https://remote.invalid/photo.png'
    const requests: string[] = []
    await page.route(url, route => { requests.push(route.request().url()); return route.abort() })
    await paste(page, officeDrawing.replace('data:image/png;base64,' + png, url), true)
    await expect(page.getByText(/^Couldn’t paste this tldraw selection/)).toBeVisible()
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    expect(requests).toEqual([])
})

for (const offline of [false, true]) test('an undecodable embedded file leaves the existing page and its undo history alone' +
    (offline ? ' through an offline save' : ''), async ({ page, context }) => {
    await openDiagram(page)
    // The first paste can still be committing when the second one fails.
    // Its save acknowledgement and the second command's error must coexist.
    if (offline) await context.setOffline(true)
    await paste(page, browserDrawing)
    await checkDrawing(page, false)
    // Keep a genuine PNG header and trailer. Passing the notebook's file
    // check alone does not mean a browser can actually display the picture.
    const input = Buffer.from(png, 'base64')
    const broken = Buffer.concat([input.subarray(0, 40), input.subarray(-12)]).toString('base64')
    await paste(page, officeDrawing.replace(png, broken))
    const warning = page.getByText(/^Couldn’t paste this tldraw selection/)
    await expect(warning).toBeVisible()
    if (offline) {
        await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
        await expect(warning).toBeVisible()
    }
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
    await expect(page.getByText(/^Couldn’t paste this tldraw selection/)).toBeVisible()
    await expect(canvas(page)).toBeVisible()
    await checkDrawing(page, true)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})

test('a broken tldraw envelope does not flatten to the bitmap preview', async ({ page }) => {
    await openDiagram(page)
    await paste(page, '<div data-tldraw>{"type":"application/tldraw","data":"broken"}</div>', true)
    await expect(page.getByText(/^Couldn’t paste this tldraw selection/)).toBeVisible()
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})

test('an undecoded multiline tldraw wrapper never falls back to the preview photo', async ({ page }) => {
    await openDiagram(page)
    await paste(page, browserDrawing)
    await checkDrawing(page, false)
    // This is a real drawing envelope. The SDK reads its payload on one line.
    const multiline = browserDrawing.replace(',"kind"', ',\n"kind"')
    expect(multiline).not.toEqual(browserDrawing)
    await paste(page, multiline, true)
    await expect(page.getByText(/^Couldn’t paste this tldraw selection/)).toBeVisible({ timeout: 5000 })
    await checkDrawing(page, false)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})

for (const [problem, warning] of [
    ['hidden group', /^Couldn’t paste this tldraw selection\. Set the photo and its groups to 100% opacity/],
    ['collapsed edge', /^A photo can’t be saved at this position\. Nothing was pasted\./],
] as const) test(`one invalid placement of a shared photo cancels the entire paste (${problem})`, async ({ page }) => {
    await openDiagram(page)
    await enableDebug(page)
    await paste(page, nestedDrawing)
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    const assets = () => page.evaluate(() => (window as unknown as { editor: Editor }).editor.getAssets().length)
    const invalid = await page.evaluate(problem => {
        const editor = (window as unknown as { editor: Editor }).editor
        const data = structuredClone(editor.getContentFromCurrentPage(editor.getSelectedShapeIds())!)
        const image = data.shapes.find(s => s.type === 'image' && s.parentId.startsWith('shape:'))!
        const group = data.shapes.find(s => s.id === image.parentId)!
        if (problem === 'hidden group') group.opacity = 0
        // This is a positive width in the SDK. Float32 cannot preserve it on the page.
        else Object.assign(image.props, { w: 0.000001 })
        return '<div data-tldraw>' + JSON.stringify({ type: 'application/tldraw', kind: 'content', version: 2, data }) + '</div>'
    }, problem)
    expect(await assets()).toBe(1)
    await paste(page, invalid, true)
    await expect(page.getByText(warning)).toBeVisible({ timeout: 5000 })
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    expect(await assets()).toBe(1)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    await paste(page, nestedDrawing)
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    // The rejection toast can still have its own Close button.
    await page.getByLabel('Close', { exact: true }).click()
    await openNotebook(page, 'Diagram')
    await expect(page.locator('.tl-shape')).toHaveCount(11)
    await checkImageBindings(page)
})
