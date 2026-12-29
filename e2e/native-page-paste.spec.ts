import { expect, type Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { argb, filename, fixtureBook, fixturePage, png, sample } from '../fixtures/native-paste'
import { ANCHOR_TEXT_START, crdtId, linearizeRootText, lww, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Paste a page' })
const photos = (page: Page) => page.locator('.tl-shape[data-shape-type=image]')
const label = (page: Page) => page.locator('.tl-shape[data-shape-type=text]')
const uploaded = (page: Page) => {
    const id = directoryId(page)
    return page.waitForResponse(r => notebookAppend(r.request(), id) && r.ok())
}

// ClipboardItem.write cannot write Finder file URLs. Keep this event path
// independent of the browser's file drag below, which uses a real path.
async function paste(page: Page, name: string, data: Uint8Array, mixed = false) {
    await page.evaluate(({ name, bytes, extra }) => {
        const files = new DataTransfer()
        const add = (name: string, value: string, type: string) =>
            files.items.add(new File([Uint8Array.from(atob(value), c => c.charCodeAt(0))], name, { type }))
        if (extra) add('photo.png', extra, 'image/png')
        add(name, bytes, 'application/octet-stream')
        files.setData('text/plain', name)
        const event = new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true })
        // Firefox constructs an empty DataTransfer even with clipboardData in the initializer.
        if (!event.clipboardData?.files.length) Object.defineProperty(event, 'clipboardData', { value: files })
        document.dispatchEvent(event)
    }, { name, bytes: Buffer.from(data).toString('base64'), extra: mixed && png.toString('base64') })
}

async function state(page: Page) {
    if (!await page.evaluate(() => 'editor' in window)) {
        await page.keyboard.press('ControlOrMeta+k')
        await page.getByText('Toggle debug mode', { exact: true }).click()
        await page.waitForFunction(() => 'editor' in window)
    }
    return page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const shapes = editor.getCurrentPageShapesSorted()
        const center = editor.getSelectionPageBounds()?.center
        return {
            strokes: shapes.filter(s => s.type === 'draw' && s.meta.rmBrush).length,
            selected: editor.getSelectedShapeIds().length,
            // On reopen the SDK allocates a display asset per placement.
            // Only the native image UUID identifies the file on disk.
            assets: new Set(shapes.flatMap(s => s.type === 'image' ? [s.meta.weftNativeImageUuid] : [])).size,
            point: center && editor.pageToScreen(center).toJson(),
        }
    })
}

async function download(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const file = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return RmDocument.parse(await readFile(await (await file).path()))
}

function checkInk(doc: RmDocument) {
    const block = doc.blocks.find(b => b.type === 'sceneLineItem' && b.line?.startingLength === sample.startingLength)
    if (block?.type !== 'sceneLineItem' || !block.line) throw Error('Expected a pasted native stroke')
    const line = block.line
    expect(Buffer.from(block.extraValueData).readUInt32LE(2)).toBe(argb)
    expect(line).toMatchObject({ tool: sample.tool, color: sample.color, thicknessScale: sample.thicknessScale })
    expect(line.points).toHaveLength(sample.points.length)
    const dx = line.points[0]!.x - sample.points[0]!.x, dy = line.points[0]!.y - sample.points[0]!.y
    for (const [i, { x, y, ...pen }] of sample.points.entries()) {
        expect(line.points[i]).toMatchObject(pen)
        expect(line.points[i]!.x).toBeCloseTo(x + dx, 3)
        expect(line.points[i]!.y).toBeCloseTo(y + dy, 3)
    }
    return { dx, dy }
}

async function open(page: Page) {
    const key = await createLibrary(page)
    await createItem(page, 'Destination')
    await openNotebook(page, 'Destination')
    await canvas(page).click()
    return key
}

test('a real .rm file drag uses the drop point, active layer, native stroke samples and one undo step', async ({ page, browserName }, info) => {
    test.skip(browserName !== 'chromium', 'Chromium file drag input')
    await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const target = RmDocument.empty(authorUuid)
    target.createLayer('Notes', { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Destination.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(target.serialize()),
    })
    await openNotebook(page, 'Destination')
    await page.getByTestId('layers-toggle').click()
    await page.getByTestId('layer-row-Notes').click()
    await state(page)
    const path = info.outputPath('Handwriting.RM')
    await writeFile(path, fixturePage())
    const session = await page.context().newCDPSession(page)
    const box = (await canvas(page).boundingBox())!
    const x = Math.round(box.x + box.width * 0.58), y = Math.round(box.y + box.height * 0.4)
    const saved = uploaded(page)
    try {
        for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
            await session.send('Input.dispatchDragEvent', { type, x, y, data: { items: [], files: [path], dragOperationsMask: 1 } })
        }
    } finally { await session.detach() }
    await expect.poll(() => state(page)).toMatchObject({ strokes: 1, selected: 1 })
    const point = (await state(page)).point!
    expect(point.x).toBeCloseTo(x, 0)
    expect(point.y).toBeCloseTo(y, 0)
    await saved
    const first = await download(page)
    checkInk(first)
    const tree = first.tree()
    expect(first.layers().map(layer =>
        [...tree.walk(tree.get(layer.nodeId)!)].filter(([, item]) => item.kind === 'line').length)).toEqual([0, 1])
    await Promise.all([uploaded(page), page.keyboard.press('ControlOrMeta+z')])
    expect((await state(page)).strokes).toBe(0)
    await Promise.all([uploaded(page), page.keyboard.press('ControlOrMeta+Shift+z')])
    await page.reload()
    await expect(canvas(page)).toBeVisible()
    expect((await state(page)).strokes).toBe(1)
    checkInk(await download(page))
})

async function openWithColumn(page: Page) {
    const key = await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Destination.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(fixturePage({ text: 'My column' })),
    })
    await openNotebook(page, 'Destination')
    await canvas(page).click()
    return key
}

test('choose a notebook page offline, keep repeated photos and strokes, and preserve the destination text', async ({ page, context, browser }) => {
    test.setTimeout(150_000)
    const key = await openWithColumn(page)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await context.setOffline(true)
    await page.reload()
    await expect(canvas(page)).toBeVisible()
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    await canvas(page).click()
    const book = fixtureBook([fixturePage({ blank: true }), fixturePage({ text: 'Deliver', task: true, photos: true })],
        { photoPage: 1, template: 'Lines' })
    const choice = dialog(page)
    const apply = choice.getByRole('button', { name: 'Paste page' })
    const choose = async () => {
        await paste(page, 'Steps.RMDOC', book)
        await expect(choice).toBeVisible()
        await expect(apply).toBeDisabled()
        await choice.getByRole('combobox').selectOption({ index: 1 })
        await expect(choice).toContainText('1 stroke · 2 photos · Typed text')
        await expect(choice).toContainText('editable text box')
        await expect(choice).toContainText('paper template')
    }
    await choose()
    await page.keyboard.press('Escape')
    await expect(choice).toHaveCount(0)
    expect(await state(page)).toMatchObject({ strokes: 1, assets: 0 })
    await choose()
    await apply.click()
    const verify = async (target: Page) => {
        await expect(label(target)).toHaveText('[x] Deliver')
        await expect(photos(target)).toHaveCount(2)
        expect(await state(target)).toMatchObject({ strokes: 2, assets: 1 })
    }
    await verify(page)
    expect((await state(page)).selected).toBe(4)
    const local = page.getByText('Saved in this browser.', { exact: true })
    await expect(local).toBeVisible()
    await page.keyboard.press('ControlOrMeta+z')
    await expect(photos(page)).toHaveCount(0)
    await expect(label(page)).toHaveCount(0)
    expect((await state(page)).strokes).toBe(1)
    await expect(local).toBeVisible()
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await verify(page)
    await expect(local).toBeVisible()
    await page.reload()
    await verify(page)
    const doc = await download(page)
    expect(linearizeRootText(doc.tree().rootText!).map(p => p.spans.map(s => s.text).join(''))).toEqual(['My column'])
    const images = [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item] : [])
    expect(images).toHaveLength(2)
    expect(doc.blocks.flatMap(b => b.type === 'sceneImageInfo' ? b.images : [])).toHaveLength(1)
    expect(images[0]!.filename).not.toBe(filename)
    expect(images[0]!.filename).toBe(images[1]!.filename)
    for (const { vertices: v } of images) {
        expect(v[4]! - v[0]!).toBeCloseTo(0, 3)
        expect(v[5]! - v[1]!).toBeCloseTo(122, 3)
        expect(v[8]! - v[4]!).toBeCloseTo(-80, 3)
        expect(v[2]).toBe(1)
        expect(v[6]).toBe(0)
    }
    const sent = uploaded(page)
    await context.setOffline(false)
    await sent
    await button(page, 'Close').click()
    await expect(page.locator('.wf-library-card-link')).toHaveCount(1)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, key)
        await openNotebook(peer, 'Destination')
        await verify(peer)
        await expect.poll(() => peer.evaluate(() => {
            const editor = (window as unknown as { editor: Editor }).editor
            return editor.getCurrentPageShapes().flatMap(s => s.type === 'image' && s.props.assetId
                ? [editor.getAsset(s.props.assetId)?.props.src] : [])
        })).toEqual(Array(2).fill('data:image/png;base64,' + png.toString('base64')))
    } finally { await peer.close() }
})

test('one visible page pastes text and ink immediately without changing the text column', async ({ page }) => {
    await openWithColumn(page)
    const single = fixtureBook([fixturePage({ text: 'New note' })], { template: 'Lines' })
    await Promise.all([uploaded(page), paste(page, 'Note.rmdoc', single)])
    await expect(label(page)).toHaveText('New note')
    await expect(dialog(page)).toHaveCount(0)
    await expect(page.getByText(/^Pasted text in an editable box.*Kept the current paper template/)).toBeVisible()
    expect((await state(page)).strokes).toBe(2)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(label(page)).toHaveCount(0)
    expect((await state(page)).strokes).toBe(1)
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expect(label(page)).toHaveText('New note')
    const doc = await download(page)
    expect(linearizeRootText(doc.tree().rootText!).map(p => p.spans.map(s => s.text).join(''))).toEqual(['My column'])
})

test('hidden layers need explicit consent and mixed or incomplete files leave undo alone', async ({ page }) => {
    await open(page)
    await paste(page, 'Layered.rm', fixturePage({ hidden: true }))
    const picker = dialog(page)
    const apply = picker.getByRole('button', { name: 'Paste page' })
    await expect(apply).toBeDisabled()
    await expect(picker).toContainText('2 layers')
    await page.setViewportSize({ width: 340, height: 720 })
    await expect(apply).toBeInViewport()
    expect(await picker.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await page.setViewportSize({ width: 1280, height: 720 })
    await picker.getByRole('checkbox').check()
    await Promise.all([uploaded(page), apply.click()])
    expect((await state(page)).strokes).toBe(2)
    for (const [name, bytes, error, mixed] of [
        ['Broken.rm', new Uint8Array([1, 2, 3]), /readable v6/, false],
        ['Mixed.rm', fixturePage(), /one .rm page/, true],
        ['Photos.rm', fixturePage({ photos: true }), /complete .rmdoc/, false],
        ['Incomplete.rmdoc', fixtureBook([fixturePage({ photos: true })]), /photo is missing/, false],
        ['Paper.rmdoc', fixtureBook([fixturePage()], { pdf: true }), /PDF and EPUB/, false],
    ] as const) {
        await paste(page, name, bytes, mixed)
        await expect(page.getByTestId('editor-root').getByText(error)).toBeVisible()
        await expect(photos(page)).toHaveCount(0)
        expect((await state(page)).strokes).toBe(2)
    }
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => state(page)).toMatchObject({ strokes: 0 })
})

test('pasted text stays editable and anchored ink keeps its page position when the text changes', async ({ page }) => {
    await open(page)
    const doc = RmDocument.parse(fixturePage({ text: 'First\nSecond' }))
    const group = doc.blocks.find(b => b.type === 'treeNode' && b.nodeId.part2 === 11)
    if (group?.type !== 'treeNode') throw Error('Missing fixture layer')
    const ts = crdtId(1, 1000)
    group.anchorId = lww(ts, ANCHOR_TEXT_START)
    group.anchorType = lww(ts, 2)
    group.anchorThreshold = lww(ts, 35.74803161621094)
    group.anchorOriginX = lww(ts, -90)
    await paste(page, 'Anchored.rm', doc.serialize())
    await expect(dialog(page)).toContainText('won’t follow edits')
    await Promise.all([uploaded(page), button(page, 'Paste page').click()])
    await state(page)
    const position = await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const shapes = editor.getCurrentPageShapes()
        const box = shapes.find(s => s.type === 'text')!
        const ink = shapes.find(s => s.type === 'draw')!
        return { x: ink.x - box.x, y: ink.y - box.y }
    })
    // For the START anchor on two plain paragraphs the second line begins
    // 69.546875 ink units below the column origin.
    expect(position.x / RM_SCALE).toBeCloseTo(-120.25 - 90 - (-150 + 4), 3)
    expect(position.y / RM_SCALE).toBeCloseTo(215.111 + 69.546875, 3)
    const placed = checkInk(await download(page))
    await page.keyboard.press('Escape')
    await label(page).dblclick({ position: { x: 12, y: 10 } })
    await expect(label(page).locator('.ProseMirror')).toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.insertText('Changed in Weft')
    await page.keyboard.press('Escape')
    await button(page, 'Close').click()
    await openNotebook(page, 'Destination')
    await expect(label(page)).toHaveText('Changed in Weft')
    const saved = await download(page)
    expect(saved.anchoredGroups()).toHaveLength(0)
    expect(checkInk(saved)).toEqual(placed)
})

for (const w of [0.01, 0.001]) test(`a photo that loses precision at the destination cancels the paste and leaves the next save working (width ${w})`, async ({ page }) => {
    await open(page)
    const doc = RmDocument.parse(fixturePage({ photos: true }))
    const first = doc.blocks.find(b => b.type === 'sceneImageItem')!
    const photo = first.image!
    doc.blocks.splice(0, doc.blocks.length, ...doc.blocks.filter(b =>
        b.type !== 'sceneLineItem' && (b.type !== 'sceneImageItem' || b === first)))
    first.leftId = { part1: 0, part2: 0 }
    await state(page)
    await page.evaluate(scale => {
        const { editor } = window as unknown as { editor: Editor }
        const v = editor.getViewportScreenBounds()
        editor.setCamera({ x: v.w / 6 - 200 * scale, y: v.h / 6 - 300 * scale, z: 3 }, { immediate: true })
    }, RM_SCALE)
    // Valid near the origin. After translation, the wider quad still
    // decodes but its reconstructed corners drift. The thinner one
    // loses the right angle outright. Neither can enter the save queue.
    const x = 0.6 * w, y = 0.8 * w
    photo.vertices = [0, 0, 0, 0, x, y, 1, 0, -80 + x, 60 + y, 1, 1, -80, 60, 0, 1]
    const book = fixtureBook([doc.serialize()], { photoPage: 0 })
    await paste(page, 'Narrow.rmdoc', book)
    await expect(page.getByText(/^A photo .*this position/)).toBeVisible({ timeout: 10000 })
    await expect(photos(page)).toHaveCount(0)
    expect((await state(page)).strokes).toBe(0)
    await Promise.all([uploaded(page), paste(page, 'Valid.rm', fixturePage())])
    checkInk(await download(page))
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => state(page)).toMatchObject({ strokes: 0 })
})

test('a cropped photo blocks only its page and switching pages resets hidden-layer consent', async ({ page }) => {
    await open(page)
    const doc = RmDocument.parse(fixturePage({ photos: true }))
    const entry = doc.blocks.find(b => b.type === 'sceneImageInfo')!.images[0]!
    entry.flags = { ...entry.flags, value: Uint8Array.of(17, 1, 36, 0, 0, 0, 0, 52, 0, 0, 0, 0,
        68, 20, 0, 0, 0, 84, 30, 0, 0, 0) }
    const book = fixtureBook([doc.serialize(), fixturePage({ hidden: true })], { photoPage: 0 })
    await paste(page, 'Two pages.rmdoc', book)
    const picker = dialog(page)
    const select = picker.getByRole('combobox')
    const apply = picker.getByRole('button', { name: 'Paste page' })
    await expect(picker).toContainText('cropped or unsupported')
    await expect(picker).not.toContainText('Import')
    await expect(apply).toBeDisabled()
    await select.selectOption('1')
    await picker.getByRole('checkbox').check()
    await select.selectOption('0')
    await expect(apply).toBeDisabled()
    await select.selectOption('1')
    await expect(apply).toBeDisabled()
    await picker.getByRole('checkbox').check()
    await Promise.all([uploaded(page), apply.click()])
    await expect(photos(page)).toHaveCount(0)
    expect((await state(page)).strokes).toBe(2)
})
