import { directoryId, notebookAppend } from './v3'
import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { Pen, PenColor, RmDocument, createRootText, insertText } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { colorPagesPdf } from './pdf-fixture'
import { ebook } from '../fixtures/epub'
import { zip } from '../fixtures/archive'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'

// WebKit can route requests through the worker before Playwright's
// page routes. Only these network fault tests must bypass it.
const networkTest = test.extend({ serviceWorkers: 'block' })

test('import pages in a folder and recover the original PDF', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Inbox', 'folder')
    await button(page, 'Inbox').click()
    const pdf = colorPagesPdf(['1 0 0', '0 0 1'])
    await context.setOffline(true)
    await page.getByLabel('Import files').setInputFiles([
        { name: 'Colors.PDF', mimeType: 'application/pdf', buffer: pdf },
        { name: 'Loose.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(RmDocument.empty(crypto.randomUUID()).serialize()) },
    ])
    await expect(button(page, 'Retry import')).toBeVisible()
    await context.setOffline(false)
    await button(page, 'Retry import').click()
    await expect(button(page, 'Loose')).toBeEnabled()
    await expect(page.locator('.wf-library-card')).toHaveCount(2)
    await button(page, 'Back to Library').click()
    await expect(button(page, 'Colors')).toHaveCount(0)
    await expect(page.locator('.wf-library-folder')).toHaveCount(1)
    await expect(page.locator('.wf-library-card')).toHaveCount(0)
    await button(page, 'Inbox').click()
    await openNotebook(page, 'Colors')
    const paper = page.getByTestId('pdf-underlay')
    await expect(paper).toBeVisible()
    const first = await paper.getAttribute('src')
    await button(page, 'Next page').click()
    await expect(paper).not.toHaveAttribute('src', first!)
    await expect(paper).toBeVisible()
    await button(page, 'Close').click()
    await button(page, 'Actions for Colors').click()
    const saved = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Download original PDF' }).click()
    expect(await readFile(await (await saved).path())).toEqual(pdf)
})

test('revise a PDF and carry annotated pages onto unique and manually chosen backgrounds', async ({ page }) => {
    await createLibrary(page)
    // The first sheet is unique. Blue repeats, even in the revised file.
    const pdf = (name: string, colors: string[]) => ({
        name, mimeType: 'application/pdf', buffer: colorPagesPdf([...colors, ...Array<string>(31).fill('0 0 1')]),
    })
    await page.getByLabel('Import files').setInputFiles(pdf('Old.pdf', ['1 0 0', '0 0 1']))
    await openNotebook(page, 'Old')
    await addText(page, 'Move this')
    await button(page, 'Next page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    await addText(page, 'Review this')
    await button(page, 'Close').click()
    await button(page, 'Old').drop({ files: pdf('Revised.pdf', ['0 1 0', '1 0 0']) })
    const review = page.getByRole('dialog', { name: 'Revise PDF' })
    await expect(review).toBeVisible()
    await review.getByRole('status').filter({ hasText: /Checking PDF pages|Comparing page/ }).waitFor({ state: 'hidden' })
    const destination = review.getByRole('combobox', { name: 'New page', exact: true })
    await expect(destination).toHaveValue('1')
    await expect(page.locator('[data-shape-type=text]')).toContainText('Move this')
    const original = page.getByRole('combobox', { name: 'Original page', exact: true })
    // Rapid selection changes must leave the annotations and background
    // belonging to the final choices, even when PDF.js finishes later.
    for (const index of [1, 0, 1]) await original.selectOption({ index })
    await expect(page.locator('[data-shape-type=text]')).toContainText('Review this')
    await expect(button(page, 'Save new PDF')).toBeDisabled()
    await destination.selectOption({ label: '2' })
    await expect(page.getByRole('alert')).toContainText('different destination')
    const originalCanvas = await review.locator('.tl-canvas').elementHandle()
    const image = review.getByRole('img', { name: 'New background' })
    await destination.selectOption({ label: '3' })
    await expect(image).toBeVisible()
    await destination.selectOption({ label: 'Skip' })
    await expect(image).toHaveCount(0)
    for (const label of ['2', '1']) await destination.selectOption({ label })
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate(node => {
        const picture = node as HTMLImageElement
        if (!picture.complete || !picture.naturalWidth) return []
        const ctx = document.createElement('canvas').getContext('2d')!
        // The fixture has white margins. Sample a real interior pixel.
        // Downscaling the whole sheet blends the margins in headless-shell.
        const x = Math.floor(picture.naturalWidth / 2), y = Math.floor(picture.naturalHeight / 2)
        ctx.drawImage(picture, x, y, 1, 1, 0, 0, 1, 1)
        return [...ctx.getImageData(0, 0, 1, 1).data]
    })).toEqual([0, 255, 0, 255])
    expect(await originalCanvas.evaluate(node => node.isConnected)).toBe(true)
    await originalCanvas.dispose()
    await expect(page.locator('[data-shape-type=text]')).toContainText('Review this')
    await button(page, 'Save new PDF').click()
    await openNotebook(page, 'Revised')
    await expect(page.locator('[data-shape-type=text]')).toContainText('Review this')
    await button(page, 'Next page').click()
    await expect(page.locator('[data-shape-type=text]')).toContainText('Move this')
    await button(page, 'Close').click()
    await openNotebook(page, 'Old')
    await expect(page.locator('[data-shape-type=text]')).toContainText('Review this')
})

async function replay(page: Page, action: 'Undo' | 'Redo') {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).hover()
    await page.getByRole('menuitem', { name: new RegExp('^' + action + '\\b') }).click()
}

async function publish(page: Page, edit: () => Promise<unknown>) {
    // The local save notice can disappear before the next frame.
    const directory = directoryId(page)
    await Promise.all([
        page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()),
        edit(),
    ])
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
}

for (const absent of [false, true]) test(`restore an attached arrow after its target disappears · ${absent ? 'removed' : 'visible'}`, async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Diagram')
    await openNotebook(page, 'Diagram')
    async function draw(tool: string, x: number, y: number, dx: number, dy: number) {
        await page.keyboard.press(tool)
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + dx, y + dy, { steps: 12 })
        await page.mouse.up()
    }
    await draw('r', 320, 250, 120, 100)
    await draw('r', 780, 250, 120, 100)
    await publish(page, () => draw('a', 380, 300, 460, 0))
    const arrow = page.locator('.tl-shape[data-shape-type=arrow]')
    const span = async () => (await arrow.boundingBox())!.width
    const width = await span()
    expect(width).toBeGreaterThan(250)
    await replay(page, 'Undo')
    await expect(arrow).toHaveCount(0)
    await publish(page, () => replay(page, 'Redo'))
    expect(await span()).toBeCloseTo(width, 0)
    if (absent) {
        await publish(page, () => replay(page, 'Undo'))
        await expect(arrow).toHaveCount(0)
    }

    const peer = await browser.newPage()
    await login(peer)
    await unlock(peer, key)
    await openNotebook(peer, 'Diagram')
    const boxes = peer.locator('.tl-shape[data-shape-type=geo]')
    await expect(boxes).toHaveCount(2)
    const target = (await boxes.nth(1).boundingBox())!
    await peer.mouse.click(target.x + target.width / 2, target.y + 1)
    await publish(peer, () => peer.keyboard.press('Delete'))
    await peer.close()
    await page.bringToFront()
    await expect(page.locator('.tl-shape[data-shape-type=geo]')).toHaveCount(1, { timeout: 12000 })
    if (absent) {
        await replay(page, 'Redo')
        expect(await span()).toBeCloseTo(width, 0)
    }
    await replay(page, 'Undo')
    if (absent) await expect(arrow).toHaveCount(0)
    await replay(page, 'Redo')
    expect(await span()).toBeCloseTo(width, 0)
    await button(page, 'Close').click()
    await openNotebook(page, 'Diagram')
    expect(await span()).toBeCloseTo(width, 0)
})

for (const change of ['text', 'delete', 'move and return'] as const) test('undo and redo a move after a peer edit · ' + change,
    async ({ page, browser }) => {
        const key = await createLibrary(page)
        await createItem(page, 'Labels')
        await openNotebook(page, 'Labels')
        await addText(page, 'Original')
        await button(page, 'Close').click()
        await openNotebook(page, 'Labels')
        const label = page.locator('.tl-shape[data-shape-type=text]')
        const box = (await label.boundingBox())!
        const x = box.x + box.width / 2, y = box.y + box.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x - 100, y + 70, { steps: 8 })
        await publish(page, () => page.mouse.up())

        const other = await browser.newPage()
        await login(other)
        await unlock(other, key)
        await openNotebook(other, 'Labels')
        const peer = other.locator('.tl-shape[data-shape-type=text]')
        if (change === 'move and return') {
            // Same final text and position as the text-only case. The peer
            // now owns both. Download all three saves in one exchange.
            await page.context().setOffline(true)
            await peer.click()
            const start = (await peer.boundingBox())!.x
            await publish(other, () => other.keyboard.press('Shift+ArrowLeft'))
            expect((await peer.boundingBox())!.x).toBeLessThan(start)
            await publish(other, () => other.keyboard.press('Shift+ArrowRight'))
            expect((await peer.boundingBox())!.x).toBeCloseTo(start, 0)
        }
        if (change === 'delete') {
            await peer.click()
            await other.keyboard.press('Delete')
            await expect(peer).toHaveCount(0)
        } else {
            await peer.dblclick()
            await other.keyboard.type('Peer')
            await publish(other, () => other.keyboard.press('Escape'))
            await expect(peer).toContainText('Peer')
        }
        if (change === 'move and return') await page.context().setOffline(false)
        await page.bringToFront()
        const check = () => change === 'delete' ? expect(label).toHaveCount(0, { timeout: 12000 })
            : expect(label).toContainText('Peer', { timeout: 12000 })
        await check()
        await other.close()
        for (const action of ['Undo', 'Redo'] as const) {
            if (change === 'text') await publish(page, () => replay(page, action))
            else await replay(page, action)
            if (change !== 'delete') {
                const moved = change !== 'text' || action === 'Redo'
                expect((await label.boundingBox())!.x).toBeCloseTo(box.x - (moved ? 100 : 0), 0)
            }
            await check()
        }
        await button(page, 'Close').click()
        await openNotebook(page, 'Labels')
        await check()
    })

async function typeColumn(page: Page, text: string, at = 'End') {
    await page.getByTestId('tools.device-text').click()
    await expect(page.locator('[data-shape-type=device-text] .ProseMirror')).toBeFocused()
    await page.keyboard.press(at)
    await page.keyboard.type(text)
    // A local relay can replace “Saved” with “Synced” between Playwright
    // polls. Observe the live status before finishing this particular edit.
    const status = page.getByText('Finish editing to save text.', { exact: true })
    const saved = await status.evaluateHandle(node => {
        let seen = false
        const observer = new MutationObserver(() => {
            if (node.textContent?.trim() === 'Saved in this browser.' && node.checkVisibility()) seen = true
        })
        observer.observe(node, { childList: true, characterData: true, subtree: true })
        return { seen: () => seen, stop: () => observer.disconnect() }
    })
    try {
        await page.keyboard.press('Escape')
        await expect.poll(() => saved.evaluate(s => s.seen())).toBe(true)
    } finally {
        await saved.evaluate(s => s.stop())
        await saved.dispose()
    }
}

test('draw on imported text, then edit the same column after the ink renumbers its author', async ({ page, browser }) => {
    const key = await createLibrary(page)
    // A browser adding its first mark sorts before this writer on the next save.
    const authorUuid = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    insertText(doc, null, 'Sketch', { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Imported.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Imported')
    const column = page.locator('[data-shape-type=device-text]')
    await expect(column).toHaveText('Sketch')
    await publish(page, async () => {
        await page.keyboard.press('d')
        await page.mouse.move(520, 300)
        await page.mouse.down()
        await page.mouse.move(640, 350, { steps: 10 })
        await page.mouse.up()
    })
    const written = RmDocument.parse(await downloadPage(page))
    const slot = written.rootTextBlock!.textItems[0]!.itemId.part1
    expect(written.authorTable().get(slot)).toBe(authorUuid)
    expect(slot).not.toBe(doc.rootTextBlock!.textItems[0]!.itemId.part1)
    await page.getByTestId('tools.device-text').click()
    await expect(column.locator('.ProseMirror')).toBeFocused()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' notes')
    await publish(page, async () => {
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('device-text-conflict')).toHaveCount(0)
    })
    await publish(page, () => replay(page, 'Undo'))
    await expect(column).toHaveText('Sketch')
    await publish(page, () => replay(page, 'Redo'))
    const peer = await browser.newPage()
    await login(peer)
    await unlock(peer, key)
    await openNotebook(peer, 'Imported')
    await expect(peer.locator('[data-shape-type=device-text]')).toHaveText('Sketch notes')
    await expect(peer.locator('[data-shape-type=draw]')).toHaveCount(1)
    await peer.close()
})

test('Undo in the typed column edits just the local characters', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Column')
    await openNotebook(page, 'Column')
    await typeColumn(page, 'Start')
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    await typeColumn(page, ' here')
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    const peer = await browser.newPage()
    await login(peer)
    await unlock(peer, key)
    await openNotebook(peer, 'Column')
    await typeColumn(peer, ' today')
    await expect(peer.getByText('Synced with Weft.')).toBeVisible()
    await peer.close()
    await page.bringToFront()
    const column = page.locator('[data-shape-type=device-text]')
    await expect(column).toContainText('Start here today', { timeout: 12000 })
    for (const action of ['Undo', 'Redo', 'Undo'] as const) {
        await replay(page, action)
        await expect(column).toContainText(action === 'Undo' ? 'Start today' : 'Start here today')
    }
    await typeColumn(page, '!')
    await button(page, 'Close').click()
    await openNotebook(page, 'Column')
    await expect(column).toContainText('Start today!')
})

async function sharedColumn(page: Page) {
    const key = await createLibrary(page)
    await createItem(page, 'Shared')
    await openNotebook(page, 'Shared')
    await typeColumn(page, 'Start')
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    const peer = await page.context().newPage()
    await peer.goto('/library')
    await openNotebook(peer, 'Shared')
    await expect(peer.locator('[data-shape-type=device-text]')).toHaveText('Start')
    await expect(peer.getByText('Synced with Weft.')).toBeVisible()
    return { key, peer }
}

// On macOS Home scrolls the document in Firefox and WebKit.
const columnStart = process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home'

test('Undo follows a restored character even after an offline tab changes writers', async ({ page, context }) => {
    const { peer } = await sharedColumn(page)
    // Delay the reader's visibility wakeup until both writers have saved
    // against Start. Leave their shared journal and writer allocation live.
    await peer.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }))
    await context.setOffline(true)
    await page.bringToFront()
    await typeColumn(page, 'ABC')
    await peer.bringToFront()
    await typeColumn(peer, 'AB', columnStart)
    const column = peer.locator('[data-shape-type=device-text]')
    await expect(column).toHaveText('ABStart')
    await typeColumn(peer, 'BStart', 'ControlOrMeta+a')
    await expect(column).toHaveText('BStart')
    await page.bringToFront()
    await expect(page.locator('[data-shape-type=device-text]')).toHaveText('BStartABC')
    await peer.bringToFront()
    await expect(column).toHaveText('BStart')
    await context.setOffline(false)
    await peer.evaluate(() => {
        Reflect.deleteProperty(document, 'hidden')
        document.dispatchEvent(new Event('visibilitychange'))
    })
    await button(peer, 'Sync').click()
    await expect(column).toHaveText('BStartABC', { timeout: 12000 })
    // The automatic pull can paint the text before manual Sync restores focus.
    await expect(button(peer, 'Sync')).toBeEnabled()
    // The second command can arrive before the first IndexedDB write resolves.
    await peer.keyboard.press('ControlOrMeta+z')
    await peer.keyboard.press('ControlOrMeta+z')
    await expect(column).toHaveText('StartABC')
    await button(peer, 'Close').click()
    await openNotebook(peer, 'Shared')
    await expect(column).toHaveText('StartABC')
})

test('native Undo and Redo keep sibling edits through live offline handoff and reconnect', async ({ page, context, browser }) => {
    const { key, peer } = await sharedColumn(page)
    const both = async (text: string) => {
        for (const tab of [page, peer])
            await expect(tab.locator('[data-shape-type=device-text]')).toHaveText(text)
    }
    await context.setOffline(true)
    await typeColumn(page, 'ABC')
    await both('StartABC')
    await typeColumn(peer, 'AB', columnStart)
    await both('ABStartABC')
    await typeColumn(peer, 'BStartABC', 'ControlOrMeta+a')
    await both('BStartABC')
    await typeColumn(page, '!')
    await both('BStartABC!')
    for (const [action, text] of [
        ['Undo', 'ABStartABC!'], ['Undo', 'StartABC!'],
        ['Redo', 'ABStartABC!'], ['Redo', 'BStartABC!'],
        // Reconnect with a different result than the pre-Undo page.
        ['Undo', 'ABStartABC!'],
    ] as const) {
        await replay(peer, action)
        await both(text)
    }
    await context.setOffline(false)
    for (const tab of [page, peer]) await expect(tab.getByText('Synced with Weft.')).toBeVisible({ timeout: 12000 })
    await both('ABStartABC!')
    const fresh = await browser.newPage()
    try {
        await login(fresh)
        await unlock(fresh, key)
        await openNotebook(fresh, 'Shared')
        await expect(fresh.locator('[data-shape-type=device-text]')).toHaveText('ABStartABC!')
    } finally { await fresh.close() }
})

test('a second offline tab formats the characters created on its branch', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Tabs')
    await openNotebook(page, 'Tabs')
    await typeColumn(page, 'Start')
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    const other = await context.newPage()
    await other.goto('/library')
    await openNotebook(other, 'Tabs')
    await context.setOffline(true)
    await page.bringToFront()
    await typeColumn(page, ' A')
    await other.bringToFront()
    await typeColumn(other, ' B')
    await other.getByTestId('tools.device-text').click()
    await other.keyboard.press('End')
    await other.keyboard.press('Enter')
    await other.keyboard.type('# Heading')
    await other.keyboard.press('Escape')
    await expect(other.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    await other.getByTestId('tools.device-text').click()
    await expect(other.locator('[data-shape-type=device-text] .ProseMirror h1')).toHaveText('Heading')
})

async function downloadPage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    const file = await downloading
    expect(file.suggestedFilename()).toMatch(/^[a-f0-9-]{36}\.rm$/)
    return readFile(await file.path())
}

test('a sketch rectangle keeps interior ink in the native download after reopening', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Filled')
    await openNotebook(page, 'Filled')
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2
    await page.keyboard.press('r')
    await page.getByTestId('style.fill.solid').click()
    await page.getByTestId('style.dash.draw').click()
    await page.mouse.move(x - 100, box.y + 200)
    await page.mouse.down()
    await page.mouse.move(x + 100, box.y + 350, { steps: 8 })
    await page.mouse.up()
    await expect(page.locator('.tl-shape[data-shape-type=geo]')).toHaveCount(1)
    await button(page, 'Close').click()
    await openNotebook(page, 'Filled')
    const scene = RmDocument.parse(await downloadPage(page)).tree()
    const lines = [...scene.walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points] : [])
    const xs = lines.flat().map(p => p.x), ys = lines.flat().map(p => p.y)
    const center = (Math.min(...xs) + Math.max(...xs)) / 2
    const top = Math.min(...ys), height = Math.max(...ys) - top
    const crossings = lines.flatMap(line => line.filter((p, i) => {
        const q = line[i + 1]
        return q && p.y === q.y && p.y > top + height / 3 && p.y < top + height * 2 / 3 &&
            Math.min(p.x, q.x) < center && center < Math.max(p.x, q.x)
    }))
    expect(crossings.length).toBeGreaterThan(2)
})

test('draw, undo, redo and download the current native page', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Drawing')
    await openNotebook(page, 'Drawing')
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2
    await page.keyboard.press('d')
    await page.mouse.move(x, box.y + 220)
    await page.mouse.down()
    await page.mouse.move(x + 90, box.y + 280, { steps: 15 })
    await page.mouse.up()
    const stroke = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(stroke).toHaveCount(1)
    await button(page, 'Sync').click()
    await expect(button(page, 'Sync')).toBeEnabled()
    for (const [label, count] of [['Undo', 0], ['Redo', 1]] as const) {
        await replay(page, label)
        await expect(stroke).toHaveCount(count)
    }

    const bytes = await downloadPage(page)
    expect(bytes.subarray(0, 43).toString('latin1')).toContain('reMarkable .lines file, version=6')
    const lines = RmDocument.parse(bytes).blocks.filter(b => b.type === 'sceneLineItem' && b.line && !b.deletedLength)
    expect(lines).toHaveLength(1)
    // In a standalone .rm file this is a native stroke with no browser overlay.
    await button(page, 'Close').click()
    await expect(page.getByLabel('Import files')).toBeEnabled()
    await page.getByLabel('Import files').setInputFiles({ name: 'Native.rm', mimeType: 'application/octet-stream', buffer: bytes })
    await openNotebook(page, 'Native')
    await eraseAndRestore(page, 'draw')
    await button(page, 'Close').click()
    await openNotebook(page, 'Native')
    await expect(stroke).toHaveCount(3)
})

test('one sparse eraser move crosses projected native strokes but skips the hidden layer', async ({ page }, info) => {
    await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    doc.createLayer('Hidden', { authorUuid })
    for (const [i, layer] of doc.layers().entries()) {
        for (const y of i ? [610] : [520, 700]) {
            doc.appendLine({
                kind: 'line', tool: Pen.FINELINER_2, color: i ? PenColor.RED : PenColor.BLUE,
                thicknessScale: 1, startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
                points: [-120, 0, 120].map(x => ({ x, y, speed: 1, direction: 2, width: 24, pressure: 128 })),
            }, { authorUuid, parentId: layer.nodeId })
        }
    }
    await page.getByLabel('Import files').setInputFiles({
        name: 'Swipe.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Swipe')
    const marks = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(marks).toHaveCount(3)
    await page.getByTestId('layers-toggle').click()
    await publish(page, () => page.getByTestId('layer-eye-Hidden').click())
    await page.keyboard.press('Escape')
    await expect(marks).toHaveCount(2)
    const [top, bottom] = await marks.evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect()
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    }).sort((a, b) => a.y - b.y))
    expect(bottom!.y - top!.y).toBeGreaterThan(30)
    const check = async (name: string, expected: number[]) => {
        const bytes = await downloadPage(page)
        await info.attach(name + '.rm', { body: bytes, contentType: 'application/octet-stream' })
        const colors = [...RmDocument.parse(bytes).tree().walk()].flatMap(([, item]) =>
            item.kind === 'line' ? [item.color] : [])
        expect(colors.sort()).toEqual([...expected].sort())
    }
    const all = [PenColor.BLUE, PenColor.BLUE, PenColor.RED]
    await check('before', all)
    await page.keyboard.press('e')
    await page.mouse.move(top!.x, top!.y - 68)
    await page.mouse.down()
    await page.mouse.move(top!.x, top!.y - 44)
    // One input sample, with neither endpoint near a stroke.
    await publish(page, async () => {
        await page.mouse.move(top!.x, bottom!.y + 44, { steps: 1 })
        await page.mouse.up()
    })
    await expect(marks).toHaveCount(0)
    await check('erased', [PenColor.RED])
    await publish(page, () => page.keyboard.press('ControlOrMeta+z'))
    await expect(marks).toHaveCount(2)
    await page.reload()
    await expect(marks).toHaveCount(2)
    await check('restored', all)
})

test('hidden layer survives erasing, Select All and Delete across reopen', async ({ page }) => {
    await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    doc.createLayer('Bottom', { authorUuid })
    for (const [i, layer] of doc.layers().entries()) {
        doc.appendLine({
            kind: 'line', color: i ? PenColor.RED : PenColor.BLUE, tool: Pen.FINELINER_2, thicknessScale: 1,
            startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
            points: [0, 30, 60].map(dx => ({ x: 300 + i * 300 + dx, y: 360, speed: 1, direction: 2, width: 24, pressure: 128 })),
        }, { authorUuid, parentId: layer.nodeId })
    }
    await page.getByLabel('Import files').setInputFiles({
        name: 'Layers.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Layers')
    const strokes = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(strokes).toHaveCount(2)
    const right = await strokes.evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect()
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    }).sort((a, b) => b.x - a.x)[0]!)
    const toggle = async () => {
        await page.getByTestId('layers-toggle').click()
        await page.getByTestId('layer-eye-Bottom').click()
        await page.keyboard.press('Escape')
    }
    await toggle()
    await expect(strokes).toHaveCount(1)
    await page.keyboard.press('e')
    await page.mouse.click(right.x, right.y)
    await page.keyboard.press('v')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await expect(strokes).toHaveCount(0)
    await button(page, 'Close').click()
    await openNotebook(page, 'Layers')
    await expect(strokes).toHaveCount(0)
    await toggle()
    await expect(strokes).toHaveCount(1)
    const saved = RmDocument.parse(await downloadPage(page))
    expect([...saved.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.color] : [])).toEqual([PenColor.RED])

    // Duplicate into the active first layer, then switch layers before
    // the journal flushes. Later edits should retain their own layers too.
    await page.keyboard.press('ControlOrMeta+a')
    await publish(page, async () => {
        await page.keyboard.press('ControlOrMeta+d')
        await page.getByTestId('layers-toggle').click()
        await page.getByTestId('layer-row-Bottom').click()
    })
    await expect(strokes).toHaveCount(2)
    await addText(page, 'Bottom label')
    await button(page, 'Close').click()
    await openNotebook(page, 'Layers')
    const label = page.locator('[data-shape-type=text]')
    const box = (await label.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
    await button(page, 'Close').click()
    await openNotebook(page, 'Layers')
    expect((await label.boundingBox())!.x).toBeGreaterThan(box.x + 50)
    await toggle()
    await expect(label).toHaveCount(0)
    await expect(strokes).toHaveCount(1)
})

async function notebookClipboard(page: Page, denyFirstWrite = false) {
    await page.evaluate(denied => {
        let items: ClipboardItem[] = []
        Object.defineProperty(navigator, 'clipboard', { value: {
            write: async (next: ClipboardItem[]) => {
                if (denied) {
                    denied = false
                    document.body.dataset.refused = 'cut'
                    throw new DOMException('Clipboard unavailable', 'NotAllowedError')
                }
                items = next
                document.body.dataset.copied = 'yes'
            },
            read: async () => items,
        } })
    }, denyFirstWrite)
    return (type: string) => page.evaluate(name => document.dispatchEvent(
        new ClipboardEvent(name, { bubbles: true, cancelable: true, clipboardData: new DataTransfer() })), type)
}

async function checkCover(page: Page, name: string, centerX: number, width: number) {
    const cover = button(page, name).locator('.wf-library-cover img')
    await expect.poll(() => cover.evaluate((node, { x, width }) => {
        const img = node as HTMLImageElement
        if (img.hidden || !img.naturalWidth) return Infinity
        const canvas = document.createElement('canvas')
        const w = canvas.width = img.naturalWidth, h = canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const data = ctx.getImageData(0, 0, w, h).data
        let left = w, right = -1
        for (let i = 0; i < data.length; i += 4) if (data[i + 1]! < 220) {
            left = Math.min(left, i / 4 % w)
            right = Math.max(right, i / 4 % w)
        }
        return right < left ? Infinity : Math.abs((left + right + 1) / 2 - w * (0.5 + x / width))
    }, { x: centerX, width }), { timeout: 10_000 }).toBeLessThan(1)
}

test('portrait covers crop the same writing surface that landscape covers show in full', async ({ page }) => {
    await createLibrary(page)
    const cases = [['Paper Pro', 1620, 2160], ['Classic', 1404, 1872]] as const
    const files = cases.flatMap(([name, width, height]) => {
        const authorUuid = crypto.randomUUID()
        const doc = RmDocument.empty(authorUuid)
        const parentId = doc.createLayer('Marks', { authorUuid })
        const info = doc.blocks.find(block => block.type === 'sceneInfo')!
        info.paperSize = [width, height]
        doc.appendLine({
            kind: 'line', color: PenColor.RED, tool: Pen.FINELINER_2, thicknessScale: 1,
            startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
            points: Array.from({ length: 9 }, (_, k) => ({
                x: 460 + k * 10, y: 450, speed: 1, direction: 2, width: 56, pressure: 128,
            })),
        }, { authorUuid, parentId })
        const id = crypto.randomUUID(), sheet = crypto.randomUUID()
        const paper = Buffer.from(doc.serialize())
        const landscape = zip([
            [id + '.metadata', JSON.stringify({ type: 'DocumentType', visibleName: name + ' wide', parent: '' })],
            [id + '.content', JSON.stringify({ formatVersion: 1, pages: [sheet], fileType: 'notebook', orientation: 'landscape' })],
            [id + '.pagedata', 'Blank\n'],
            [id + '/' + sheet + '.rm', paper],
        ])
        const mimeType = 'application/octet-stream'
        return [{ name: name + '.rm', mimeType, buffer: paper },
            { name: name + ' wide.rmdoc', mimeType, buffer: landscape }]
    })
    await page.getByLabel('Import files').setInputFiles(files)
    for (const [name, width, height] of cases) {
        await checkCover(page, name, 500, width)
        await checkCover(page, name + ' wide', 500, height)
        expect(await button(page, name + ' wide').locator('img').evaluate((img: HTMLImageElement) =>
            img.naturalWidth / img.naturalHeight)).toBeCloseTo(4 / 3)
        await openNotebook(page, name)
        const box = await page.getByTestId('editor-page-border').evaluate(el => {
            const { left, width } = (el as HTMLElement).style
            return [parseFloat(left), parseFloat(width)]
        })
        expect(box[0]).toBeCloseTo(-height * RM_SCALE / 2, 1)
        expect(box[1]).toBeCloseTo(height * RM_SCALE, 1)
        await button(page, 'Close').click()
    }
})

test('cut a native pen dot and paste it into another notebook', async ({ page }) => {
    await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    doc.appendLine({
        kind: 'line', color: PenColor.RED, tool: Pen.FINELINER_2, thicknessScale: 1,
        startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: [{ x: 3, y: 40, speed: 1, direction: 2, width: 24, pressure: 128 }],
    }, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Dot.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Dot')
    const send = await notebookClipboard(page, true)
    const ink = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(ink).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+a')
    await send('cut')
    await expect(page.locator('body')).toHaveAttribute('data-refused', 'cut')
    // Regaining focus queues an immediate sync. Close in the same event
    // turn so the next notebook must schedule its own sync after cancellation.
    await button(page, 'Close').evaluate(close => close.addEventListener('click',
        () => window.dispatchEvent(new Event('focus')), { capture: true, once: true }))
    await button(page, 'Close').click()
    await openNotebook(page, 'Dot')
    await expect(ink).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+a')
    const border = page.getByTestId('editor-page-border')
    const left = () => border.evaluate(node => parseFloat((node as HTMLElement).style.left))
    expect(await left()).toBeCloseTo(-936 * RM_SCALE, 1)
    await publish(page, () => send('cut'))
    await expect(ink).toHaveCount(0)
    expect(await left()).toBeCloseTo(-936 * RM_SCALE, 1)
    await button(page, 'Close').click()
    await openNotebook(page, 'Dot')
    expect(await left()).toBeCloseTo(-936 * RM_SCALE, 1)
    await button(page, 'Close').click()
    await createItem(page, 'Copy')
    await openNotebook(page, 'Copy')
    await publish(page, () => send('paste'))
    await button(page, 'Close').click()
    await openNotebook(page, 'Copy')
    await expect(ink).toHaveCount(1)
})

async function copySwatches(page: Page) {
    const code = await createLibrary(page)
    const authorUuid = crypto.randomUUID(), doc = RmDocument.empty(authorUuid)
    const colors = Array.from({ length: 12 }, (_, i) => [PenColor.RED, PenColor.BLUE, PenColor.BLACK][i % 3]!)
    doc.appendLines(colors.map((color, i) => ({
        kind: 'line', color, tool: Pen.FINELINER_2, thicknessScale: 1,
        startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: Array.from({ length: 8 }, (_, k) => ({
            x: -120 + k * 12, y: 150 + i * 12, speed: 1, direction: 2, width: 24, pressure: 128,
        })),
    })), { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Swatches.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Swatches')
    const send = await notebookClipboard(page)
    const ink = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(ink).toHaveCount(colors.length)
    await page.keyboard.press('ControlOrMeta+a')
    await send('copy')
    await expect(page.locator('body')).toHaveAttribute('data-copied', 'yes')
    await button(page, 'Close').click()
    await createItem(page, 'Destination')
    await openNotebook(page, 'Destination')
    return { send, ink, colors, code }
}

test('drag the pasted ink while its first local save is still committing', async ({ page, browser, baseURL }) => {
    const { send, ink, colors, code } = await copySwatches(page)
    const gate = await page.evaluateHandle(directory => {
        const add = IDBObjectStore.prototype.add
        const gate = { started: false, release: false, finished: false }
        IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
            const request = add.apply(this, args)
            const key = args[1]
            if (typeof key === 'string' && key.includes('/save/') && !key.includes(directory)) {
                IDBObjectStore.prototype.add = add
                gate.started = true
                // Keep the real transaction open until the pointer is up.
                const until = performance.now() + 8000
                const hold = () => {
                    if (gate.release || performance.now() > until) gate.finished = true
                    else this.get(key).onsuccess = hold
                }
                hold()
            }
            return request
        }
        return gate
    }, directoryId(page))

    // The editor shows the 1872-unit writing area with x = 0 at its center.
    const paper = (await page.getByTestId('editor-page-border').boundingBox())!
    const firstX = -120 + 80 * 1872 / paper.width
    const centerX = firstX + 7 * 12 / 2
    let startX = 0
    // The first DOM shape might be underneath a top or bottom resize grip.
    const middle = () => ink.evaluateAll(nodes => {
        const boxes = nodes.map(node => node.getBoundingClientRect())
        const left = Math.min(...boxes.map(box => box.left))
        const right = Math.max(...boxes.map(box => box.right))
        const top = Math.min(...boxes.map(box => box.top))
        const bottom = Math.max(...boxes.map(box => box.bottom))
        return { x: (left + right) / 2, y: (top + bottom) / 2 }
    })
    await publish(page, async () => {
        try {
            await send('paste')
            await expect.poll(() => gate.evaluate(g => g.started)).toBe(true)
            await expect(ink).toHaveCount(colors.length)
            await page.keyboard.press('ControlOrMeta+a')
            const { x, y } = await middle()
            startX = x
            await page.mouse.move(x, y)
            await page.mouse.down()
            await page.mouse.move(x + 80, y, { steps: 8 })
            await page.mouse.up()
            await expect.poll(async () => (await middle()).x - x).toBeCloseTo(80, 0)
            expect(await gate.evaluate(g => g.finished)).toBe(false)
        } finally {
            await gate.evaluate(g => { g.release = true })
        }
    })
    await button(page, 'Close').click()
    // A portrait cover shows the middle 1404 units of that same page.
    await checkCover(page, 'Destination', centerX, 1404)
    await openNotebook(page, 'Destination')
    await expect(ink).toHaveCount(colors.length)
    expect((await middle()).x - startX).toBeCloseTo(80, 0)
    const scene = RmDocument.parse(await downloadPage(page)).tree()
    const lines = [...scene.walk()].flatMap(([, shape]) => shape.kind === 'line' ? [shape] : [])
    expect(lines.map(line => line.color)).toEqual(colors)
    for (const line of lines) {
        expect(line.points.length).toBe(8)
        for (const [i, point] of line.points.entries()) expect(point.x).toBeCloseTo(firstX + 12 * i, 0)
    }
    const other = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        await login(other)
        await unlock(other, code)
        await checkCover(other, 'Destination', centerX, 1404)
        await openNotebook(other, 'Destination')
        const remote = RmDocument.parse(await downloadPage(other)).tree()
        const strokes = [...remote.walk()].flatMap(([, shape]) => shape.kind === 'line' ? [shape] : [])
        expect(strokes.map(line => line.points)).toEqual(lines.map(line => line.points))
    } finally { await other.close() }
})

test('copy native strokes between notebooks, undo, redo and reopen in paint order', async ({ page }) => {
    const { send, ink, colors } = await copySwatches(page)
    await publish(page, () => send('paste'))
    await expect(ink).toHaveCount(colors.length)
    await publish(page, () => page.keyboard.press('ControlOrMeta+z'))
    await expect(ink).toHaveCount(0)
    await publish(page, () => page.keyboard.press('ControlOrMeta+Shift+z'))
    await expect(ink).toHaveCount(colors.length)
    await button(page, 'Close').click()
    for (const notebook of ['Destination', 'Swatches']) {
        await openNotebook(page, notebook)
        await expect(ink).toHaveCount(colors.length)
        const scene = RmDocument.parse(await downloadPage(page)).tree()
        expect([...scene.walk()].flatMap(([, line]) => line.kind === 'line' ? [line.color] : [])).toEqual(colors)
        await button(page, 'Close').click()
    }
})

test('duplicate grouped ink in the original paint order', async ({ page }) => {
    await createLibrary(page)
    const authorUuid = crypto.randomUUID(), doc = RmDocument.empty(authorUuid)
    const colors = [PenColor.BLUE, PenColor.RED]
    for (const [i, color] of colors.entries()) doc.appendLine({
        kind: 'line', color, tool: Pen.FINELINER_2, thicknessScale: 1,
        startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: Array.from({ length: 10 }, (_, k) => ({
            x: 250 + k * 13, y: 400 + k * (i ? 12 : -12), speed: 1, direction: 2, width: 50, pressure: 135,
        })),
    }, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Overlap.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Overlap')
    const ink = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(ink).toHaveCount(2)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+g')
    await expect(page.locator('[data-shape-type=group]')).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+d')
    await expect(ink).toHaveCount(4)
    await button(page, 'Close').click()
    await openNotebook(page, 'Overlap')
    const scene = RmDocument.parse(await downloadPage(page)).tree()
    expect([...scene.walk()].flatMap(([, line]) => line.kind === 'line' ? [line.color] : [])).toEqual([...colors, ...colors])
})

for (const kind of ['notebook', 'PDF', 'EPUB']) test('Duplicate keeps an editable ' + kind + ' with read-only original history', async ({ page, context }) => {
    await createLibrary(page)
    if (kind === 'notebook') await createItem(page, 'Original')
    else if (kind === 'EPUB') await page.getByLabel('Import files').setInputFiles({
        name: 'Original.epub', mimeType: 'application/epub+zip', buffer: ebook(),
    })
    else await page.getByLabel('Import files').setInputFiles({
        name: 'Original.pdf', mimeType: 'application/pdf', buffer: colorPagesPdf(['1 0 0', '0 0 1']),
    })
    await openNotebook(page, 'Original')
    const original = page.url()
    await publish(page, () => addText(page, 'Editable'))
    await button(page, 'Close').click()
    await button(page, 'Actions for Original').click()
    await page.getByRole('menuitem', { name: 'Duplicate' }).click()
    const dialog = page.getByRole('dialog', { name: 'Duplicate ' + kind })
    await expect(dialog.getByRole('textbox')).toHaveValue('Original copy')
    await button(page, 'Duplicate').click()
    // The copy and its source have identical PDF contents, but opening the
    // source must read from its own verified journal. Count only byte lengths.
    const transfers = kind === 'PDF' && await page.evaluateHandle(size => {
        const state = { files: 0 }
        Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
            apply(send, worker, args) {
                if (Array.isArray(args[1]) && args[1].some(v => v instanceof ArrayBuffer && v.byteLength === size))
                    state.files++
                return Reflect.apply(send, worker, args)
            },
        })
        return state
    }, colorPagesPdf(['1 0 0', '0 0 1']).length)
    await openNotebook(page, 'Original copy')
    const address = page.url()
    expect(address).not.toBe(original)
    const text = page.locator('.tl-shape[data-shape-type=text]:visible')
    await expect(text).toHaveText('Editable')
    if (kind !== 'notebook') await expect(page.getByTestId('pdf-underlay')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+a')
    await publish(page, () => page.keyboard.press('Delete'))
    await expect(text).toHaveCount(0)
    await button(page, 'History').click()
    const before = transfers ? await transfers.evaluate(state => state.files) : 0
    if (transfers) expect(before).toBeGreaterThan(0)
    await button(page, 'Original history').click()
    await expect(page.getByText('Original · Read only')).toBeVisible()
    await expect(text).toHaveText('Editable')
    if (transfers) expect(await transfers.evaluate(state => state.files)).toBe(before + 1)
    await page.getByLabel('Page version', { exact: true }).selectOption({ label: 'Version 1' })
    await expect(text).toHaveCount(0)
    await expect(button(page, 'Restore')).toHaveCount(0)
    await expect(button(page, 'Share')).toHaveCount(0)
    await expect(button(page, 'Create branch from this version')).toHaveCount(0)
    expect(page.url()).toBe(address)
    await button(page, 'Back').click()
    await expect(text).toHaveCount(0)
    await button(page, 'Close').click()
    if (kind === 'notebook') {
        await page.setViewportSize({ width: 360, height: 720 })
        await button(page, 'Actions for Original copy').click()
        await page.getByRole('menuitem', { name: 'Duplicate' }).click()
        await button(page, 'Duplicate').click()
        await openNotebook(page, 'Original copy copy')
        await button(page, 'History').click()
        const historyButton = button(page, 'Original history')
        await expect(historyButton).toBeInViewport()
        expect(await historyButton.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
        await historyButton.click()
        await expect(text).toHaveCount(0)
        // A peer can pause the displayed source while its copy stays live.
        const other = await context.newPage()
        await other.goto('/settings')
        await button(other, 'Storage & sync').click()
        const sync = other.getByRole('checkbox', { name: 'Sync Original copy', exact: true })
        await sync.click()
        await expect(sync).not.toBeChecked()
        await page.bringToFront()
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await expect(page.getByLabel('Page version', { exact: true })).toBeDisabled()
        await expect(button(page, 'Earlier history')).toHaveCount(0)
        await expect(page.getByText('The original is unavailable.')).toBeVisible()
        await sync.click()
        await expect(sync).toBeChecked()
        await other.close()
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
        await button(page, 'Earlier history').click()
        await expect(text).toHaveText('Editable')
        await button(page, 'Back').click()
        await button(page, 'Close').click()
    }
    await openNotebook(page, 'Original')
    await expect(text).toHaveText('Editable')
})

networkTest('recover editable shapes on a tablet duplicate without redrawing the page', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Original')
    await openNotebook(page, 'Original')
    const directory = directoryId(page)
    await addText(page, 'Keep me editable')
    const buffer = await downloadPage(page)
    await button(page, 'Close').click()
    await expect(page.getByLabel('Import files')).toBeEnabled()
    await page.getByLabel('Import files').setInputFiles({ name: 'Copy.rm', mimeType: 'application/octet-stream', buffer })
    await button(page, 'Actions for Copy').click()
    await page.getByRole('menuitem', { name: 'Recover shapes' }).click()
    await page.getByLabel('Original notebook').selectOption({ index: 1 })
    await button(page, 'Check pages').click()
    // Lose the successful reply and the immediate readback. The same
    // approval must confirm the save without publishing a second one.
    let writes = 0, disconnected = false
    await page.route('**/api/encrypted/**', async route => {
        if (disconnected) return route.abort()
        const request = route.request()
        if (!notebookAppend(request, directory) || !request.headers()['if-match']) return route.continue()
        expect(request.headers()['x-weft-directory']).toMatch(new RegExp('^' + directory + '/[a-f0-9]{64}$'))
        expect(request.postDataJSON().saves).toHaveLength(1)
        expect((await route.fetch()).ok()).toBe(true)
        disconnected = ++writes === 1
        return route.abort()
    })
    await button(page, 'Copy editable shapes').click()
    await expect(page.getByText(/Couldn’t confirm the copy/)).toBeVisible()
    disconnected = false
    await button(page, 'Copy editable shapes').click()
    await openNotebook(page, 'Copy')
    expect(writes).toBe(1)
    await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveText('Keep me editable')
    await button(page, 'History').click()
    await button(page, 'Original history').click()
    await expect(page.getByText('Original · Read only')).toBeVisible()
})

test('sticky notes, styled strokes and highlights reopen as editable shapes', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Shapes')
    await openNotebook(page, 'Shapes')
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2
    await page.keyboard.press('n')
    await page.mouse.click(x, box.y + 220)
    await page.keyboard.type('Keep this')
    await page.keyboard.press('Escape')
    for (const [i, style] of ['dashed', 'dotted', 'highlight'].entries()) {
        await page.keyboard.press(style === 'highlight' ? 'Shift+d' : 'd')
        if (style !== 'highlight') await page.getByTestId('style.dash.' + style).click()
        const y = box.y + 370 + i * 50
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 140, y, { steps: 15 })
        await page.mouse.up()
    }
    await button(page, 'Close').click()
    await expect(button(page, 'Shapes')).toBeVisible()
    const other = await browser.newPage()
    await login(other)
    await unlock(other, key)
    await openNotebook(other, 'Shapes')
    await expect(other.locator('.tl-shape[data-shape-type=note]')).toContainText('Keep this')
    // The highlighter also paints a background under the other shapes.
    const shapes = other.locator('.tl-shape:not(.tl-shape-background)')
    await expect(shapes).toHaveCount(4)
    expect(await shapes.evaluateAll(nodes => nodes
        .sort((a, b) => Number(getComputedStyle(a).zIndex) - Number(getComputedStyle(b).zIndex))
        .map(node => node.getAttribute('data-shape-type')))).toEqual(['note', 'draw', 'draw', 'highlight'])
    await other.close()
})

test('reading History keeps Undo and Redo on the live page only', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Preview')
    await openNotebook(page, 'Preview')
    await addText(page, 'Keep me')
    const text = page.locator('.tl-shape[data-shape-type=text]:visible')
    await button(page, 'History').click()
    await page.getByLabel('Page version', { exact: true }).selectOption({ label: 'Version 1' })
    await expect(button(page, 'Restore')).toBeVisible()
    await expect(page.locator('.tl-canvas:visible')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+z')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await expect(text).toHaveCount(0)
    await button(page, 'Back').click()
    await expect(button(page, 'Text — T')).toBeVisible()
    await expect(text).toHaveText('Keep me')
    await publish(page, () => page.keyboard.press('ControlOrMeta+z'))
    await expect(text).toHaveCount(0)
    await button(page, 'History').click()
    await button(page, 'Back').click()
    await expect(button(page, 'Text — T')).toBeVisible()
    await publish(page, () => page.keyboard.press('ControlOrMeta+Shift+z'))
    await expect(text).toHaveText('Keep me')
})

test('drawing preferences follow page turns while Undo stays on its own page', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Sketches')
    await openNotebook(page, 'Sketches')
    await page.keyboard.press('d')
    const dashed = page.getByTestId('style.dash.dashed')
    await dashed.click()
    async function draw() {
        await page.mouse.move(520, 300)
        await page.mouse.down()
        await page.mouse.move(640, 350, { steps: 10 })
        await page.mouse.up()
    }
    const ink = page.locator('.tl-shape[data-shape-type=draw]')
    await draw()
    await button(page, 'Page 1').click()
    await button(page, 'Create new page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    await expect(dashed).toBeChecked()
    await draw()
    await expect(ink).toHaveCount(1)
    await button(page, 'Previous page').click()
    await expect(button(page, 'Page 1')).toBeVisible()
    await expect(dashed).toBeChecked()
    await page.keyboard.press('ControlOrMeta+z')
    await expect(ink).toHaveCount(1)
    await button(page, 'Next page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    await expect(ink).toHaveCount(1)
})

networkTest('History sees the edit when the relay accepted a visit but its reply was interrupted', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Interrupted visit')
    // Delay delivery of both ways the tab could learn the new directory
    // tag (the visit response and its concurrent background listing).
    // History cancels that pass and can fetch the actual new tag itself.
    const visit = await page.evaluateHandle(() => {
        const send = window.fetch.bind(window)
        const state = { accepted: false, interrupted: false }
        let submitted = false
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href)
            const commit = url.pathname === '/api/encrypted/v3/commit'
            if (commit) submitted = true
            const response = await send(input, init)
            const root = location.hash.slice(1).split('/')[0]
            if (submitted && !state.interrupted && response.ok &&
                (commit || url.pathname === '/api/encrypted/v3/' + root + '/inventory')) {
                const signal = init?.signal ?? (input instanceof Request ? input.signal : null)
                if (!signal) throw Error('Expected a cancellable directory request')
                if (commit) state.accepted = true
                if (!signal.aborted) await new Promise<void>(resolve =>
                    signal.addEventListener('abort', () => resolve(), { once: true }))
                if (commit) state.interrupted = true
                signal.throwIfAborted()
            }
            return response
        }
        return state
    })
    await openNotebook(page, 'Interrupted visit')
    await expect.poll(() => visit.evaluate(s => s.accepted)).toBe(true)
    const directory = directoryId(page)
    const appends: number[] = []
    page.on('response', res => {
        if (notebookAppend(res.request(), directory)) appends.push(res.status())
    })
    await addText(page, 'Here')
    await button(page, 'History').click()
    await expect.poll(() => visit.evaluate(s => s.interrupted)).toBe(true)
    await expect(page.getByLabel('Page version', { exact: true })).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
    const text = page.locator('.tl-shape[data-shape-type=text]:visible')
    await expect(text).toHaveText(['Here'])
    expect(appends).toEqual([200])
    await button(page, 'Back').click()
    await page.reload()
    await expect(text).toHaveText(['Here'])
    expect(appends).toEqual([200])
})

test('restore creates a new revision and keeps the later edit in history', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Versions')
    await openNotebook(page, 'Versions')
    await addText(page, 'An edit to undo')
    await button(page, 'History').click()
    const versions = page.getByLabel('Page version', { exact: true })
    const text = page.locator('.tl-shape[data-shape-type=text]:visible')
    await expect(versions).toBeVisible()
    // A second write can finish while a label is being typed. Capture the
    // actual revision being restored away from, independent of the number
    // of edits saved before or after it.
    await expect(text).toContainText('An edit to undo')
    const original = await versions.inputValue()
    expect(original).not.toBe('')
    await versions.selectOption({ label: 'Version 1' })
    await expect(button(page, 'Restore')).toBeVisible()
    await expect(text).toHaveCount(0)
    await button(page, 'Restore').click()
    await expect(button(page, 'History')).toBeVisible()
    await expect(text).toHaveCount(0)
    await addText(page, 'After restore')
    await button(page, 'Close').click()
    await expect(page.getByRole('link', { name: 'Versions', exact: true })).toBeVisible()
    await page.reload()
    await expect(button(page, 'Sort documents')).toBeVisible()
    await openNotebook(page, 'Versions')
    await expect(text).toContainText('After restore')
    await button(page, 'History').click()
    await expect(versions).toContainText('Restored from version 1')
    await versions.selectOption({ value: original })
    await expect(versions).toHaveValue(original)
    await expect(text).toContainText('An edit to undo')
    await button(page, 'Back').click()
    await expect(text).toContainText('After restore')
})

test.describe('on a phone', () => {
    test.use({ viewport: { width: 360, height: 720 }, isMobile: true, hasTouch: true })

    test('add a layer and navigate pages without hiding controls', async ({ page }) => {
        await createLibrary(page)
        await createItem(page, 'Mobile')
        await openNotebook(page, 'Mobile')
        const layers = page.getByRole('menuitem', { name: 'Layers', exact: true })
        await page.getByTestId('main-menu.button').tap()
        await layers.tap()
        await page.getByTestId('layer-add').tap()
        await expect(page.getByTestId('layer-eye-Layer 2')).toBeVisible()
        await page.keyboard.press('Escape')
        await button(page, 'Page 1').tap()
        await button(page, 'Create new page').tap()
        await button(page, 'Page 2').tap()
        await button(page, 'Actions for Page 2').tap()
        await page.getByRole('menuitem', { name: 'Rename page' }).tap()
        await page.getByLabel('Page name').fill('Notes')
        await page.getByLabel('Page name').press('Enter')
        await expect(button(page, 'Notes')).toBeInViewport()
        await expect(button(page, 'Sync')).toBeInViewport()
        await button(page, 'Previous page').tap()
        await expect(button(page, 'Page 1')).toBeVisible()
        await page.getByTestId('main-menu.button').tap()
        await layers.tap()
        await expect(page.getByTestId('layer-eye-Layer 2')).toBeVisible()
    })
})

async function eraseAndRestore(page: Page, kind: 'draw' | 'image') {
    const shape = page.locator('.tl-shape[data-shape-type=' + kind + ']')
    await expect(shape).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+a')
    await publish(page, () => page.keyboard.press('Delete'))
    await expect(shape).toHaveCount(0)
    for (const action of ['Undo', 'Redo'] as const) {
        await publish(page, () => replay(page, action))
        await expect(shape).toHaveCount(action === 'Undo' ? 1 : 0)
    }
    // Duplicate twice while Undo still has only the deleted placement.
    await page.keyboard.press('ControlOrMeta+z')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+d')
    await page.keyboard.press('ControlOrMeta+d')
    await expect(shape).toHaveCount(3)
}

test('a list and an image survive reopening on another device', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Field notes')
    await openNotebook(page, 'Field notes')
    await page.getByTestId('tools.device-text').click()
    const editor = page.locator('[data-shape-type="device-text"] .ProseMirror')
    await expect(editor).toBeFocused()
    await page.keyboard.type('- Parent')
    await page.keyboard.press('Enter')
    await page.keyboard.type('Child')
    await page.keyboard.press('Tab')
    await expect(editor.locator('ul ul p')).toHaveText('Child')
    await page.keyboard.press('Escape')
    const dataTransfer = await page.evaluateHandle(async () => {
        const image = document.createElement('canvas')
        image.width = image.height = 72
        image.getContext('2d')!.fillRect(0, 0, 72, 72)
        const data = new DataTransfer()
        data.items.add(new File([await new Promise<Blob>(r => image.toBlob(b => r(b!)))], 'ink.png', { type: 'image/png' }))
        return data
    })
    const box = (await canvas(page).boundingBox())!
    await canvas(page).dispatchEvent('drop', {
        dataTransfer, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2,
    })
    const image = page.locator('[data-shape-type=image]')
    await expect(image).toHaveCount(1)
    await replay(page, 'Undo')
    await expect(image).toHaveCount(0)
    await expect(page.locator('[data-shape-type=device-text]')).toContainText('Child')
    await replay(page, 'Redo')
    await expect(image).toHaveCount(1)
    await image.click()
    await page.keyboard.press('Shift+h')
    await button(page, 'Close').click()
    await openNotebook(page, 'Field notes')
    const photo = [...RmDocument.parse(await downloadPage(page)).tree().walk()].find(([, item]) => item.kind === 'image')?.[1]
    expect(photo?.kind === 'image' && photo.vertices.filter((_, i) => i % 4 === 2)).toEqual([1, 0, 0, 1])
    await eraseAndRestore(page, 'image')
    // Select All, Delete and Duplicate should only affect the photo.
    await expect(page.locator('[data-shape-type=device-text]')).toHaveCount(1)
    await button(page, 'Close').click()
    await expect(button(page, 'Field notes')).toBeVisible()
    const other = await browser.newPage()
    await login(other)
    await unlock(other, key)
    await openNotebook(other, 'Field notes')
    await expect(other.locator('[data-shape-type=image]')).toHaveCount(3)
    const copies = [...RmDocument.parse(await downloadPage(other)).tree().walk()]
        .flatMap(([, item]) => item.kind === 'image' ? [item.vertices] : [])
    expect(copies.map(v => v.filter((_, i) => i % 4 === 2))).toEqual(Array(3).fill([1, 0, 0, 1]))
    expect(new Set(copies.map(v => v[0])).size).toBe(3)
    await other.getByTestId('tools.device-text').click()
    await expect(other.locator('[data-shape-type="device-text"] .ProseMirror ul ul p')).toHaveText('Child')
    await other.close()
})

test('shorten a rejected device text paste without retrying the same edit', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Journal')
    await openNotebook(page, 'Journal')
    await page.getByTestId('tools.device-text').click()
    const text = page.locator('[data-shape-type=device-text] .ProseMirror')
    await expect(text).toBeFocused()
    const draft = 'Word '.repeat(6554)
    await page.keyboard.insertText('Before')
    await publish(page, () => page.keyboard.press('Escape'))
    await page.getByTestId('tools.device-text').click()
    await expect(text).toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.insertText(draft)
    await page.keyboard.press('Escape')
    const issue = page.getByTestId('device-text-conflict')
    await expect(issue).toContainText('32,768', { timeout: 9000 })
    await addText(page, 'Keep this label too')
    await button(page, 'Edit draft').click()
    await expect(text).toBeFocused()
    expect((await text.innerText()).trim()).toBe(draft.trim())
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('Keep this paragraph')
    await publish(page, () => page.keyboard.press('Escape'))
    await replay(page, 'Undo')
    const column = page.locator('[data-shape-type=device-text]')
    await expect(column).toContainText('Before')
    await expect(page.locator('.tl-shape[data-shape-type=text]')).toContainText('Keep this label too')
    await replay(page, 'Redo')
    await expect(column).toContainText('Keep this paragraph')
    await button(page, 'Close').click()
    await expect(button(page, 'Journal')).toBeEnabled()
    await page.reload()
    await openNotebook(page, 'Journal')
    await page.getByTestId('tools.device-text').click()
    await expect(text).toHaveText('Keep this paragraph')
})

test('retries text after a background sync runs out of browser storage', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Journal')
    await openNotebook(page, 'Journal')
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    // Unchanged polls do not write a save. Hold a real new edit until
    // the first browser is typing, so its background download hits quota.
    const directory = directoryId(page)
    const peer = await browser.newPage()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const text = '[data-shape-type=device-text] .ProseMirror'
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Journal')
        await peer.route('**/append', async route => {
            if (notebookAppend(route.request(), directory)) await blocked
            await route.continue().catch(() => {})
        })
        await addText(peer, 'From peer')
        await page.bringToFront()
        await page.getByTestId('tools.device-text').click()
        await expect(page.locator(text)).toBeFocused()
        await page.evaluate(directory => {
            const put = IDBObjectStore.prototype.put
            IDBObjectStore.prototype.put = function (value, key) {
                if (typeof key === 'string' && /^v3\/[a-f0-9]{32}\/(writer$|save\/)/.test(key) &&
                    key.split('/')[1] !== directory && !document.body.dataset.retry) {
                    if (key.includes('/save/')) document.body.dataset.aborted = 'yes'
                    throw new DOMException('Full', 'QuotaExceededError')
                }
                return put.call(this, value, key)
            }
        }, directory)
        await page.keyboard.type('Keep me')
        await expect(page.getByText('Finish editing to save text.')).toBeVisible()
        const sent = peer.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
        release()
        await sent
    } finally { release(); await peer.close() }
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(page.locator('body')).toHaveAttribute('data-aborted', 'yes')
    await page.keyboard.press('Escape')
    await expect(page.getByText('Couldn’t save text.')).toBeVisible()
    await button(page, 'Close').click()
    await expect(page.getByRole('alert')).toContainText('save')
    await page.evaluate(() => document.body.dataset.retry = 'yes')
    await button(page, 'Close').click()
    await expect(button(page, 'Journal')).toBeEnabled()
    await page.reload()
    await openNotebook(page, 'Journal')
    await page.getByTestId('tools.device-text').click()
    await expect(page.locator(text)).toHaveText('Keep me')
})

networkTest('a notebook held while editing sends its pending changes when the tablet returns it', async ({ page }) => {
    let book = '', held = '', requested = 0, uploaded = false, renewed = false, opened = false
    await page.route('**/api/encrypted/**', async route => {
        const req = route.request(), url = new URL(req.url())
        if (url.pathname.endsWith('/events')) return route.continue()
        if (url.pathname.endsWith('/window')) {
            const { scopes, request, open } = req.postDataJSON()
            if (open) opened = true
            if (open && uploaded) renewed = true
            book = scopes[0] ?? book
            if (request) held = 'requested'
            // The tablet returns the file on the second status check after a request.
            if (held === 'requested' && ++requested === 3) held = ''
            return route.fulfill({ json: { free: true, limit: 1024 ** 3, paused: false, capacity: false,
                status: held ? [[book, held]] : [] }, headers: { 'x-weft-window': '1' } })
        }
        if (book && url.pathname.split('/')[4] === book) {
            if (held) return route.fulfill({ status: 423 })
            if (requested && url.pathname.endsWith('/append')) uploaded = true
        }
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'x-weft-window': '1' } })
    })
    const poll = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await createLibrary(page)
    await createItem(page, 'Journal')
    await openNotebook(page, 'Journal')
    // A freeze before the first open is acknowledged triggers an immediate
    // return request for that visit. Here we want the later edit to trigger it.
    await expect.poll(() => opened).toBe(true)
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    held = 'tablet'
    await poll()
    await expect(button(page, 'Not syncing')).toBeVisible()
    await addText(page, 'Pending')
    await expect(page.getByText('Saved in this browser.')).toBeVisible()
    await expect.poll(async () => { await poll(); return renewed }).toBe(true)
    await expect(page.getByText('Synced with Weft.')).toBeVisible()
    await page.unrouteAll({ behavior: 'wait' })
})

test('rename an open notebook without losing the current page or pending edits', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Draft')
    await openNotebook(page, 'Draft')
    const original = page.url()
    const title = page.getByTitle('Rename notebook')
    const field = page.getByRole('textbox', { name: 'Notebook title' })
    await title.click()
    await field.fill('Cancelled')
    await field.press('Escape')
    await expect(title).toBeFocused()
    await expect(title).toHaveText('Draft')
    await addText(page, 'Before')
    await title.click()
    await field.fill('Final')
    await field.press('Enter')
    await expect(title).toHaveText('Final')
    await expect(title).toBeFocused()
    await expect(page).toHaveURL(original)
    await button(page, 'Close').click()
    await openNotebook(page, 'Final')
    await expect(page.locator('[data-shape-type=text]')).toHaveText('Before')
})

test('folder and page links stay local and Back saves the page', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Inbox', 'folder')
    await button(page, 'Inbox').click()
    const folder = page.url()
    await createItem(page, 'Journal')
    const requests: string[] = []
    page.on('request', request => requests.push(request.url()))
    await openNotebook(page, 'Journal')
    const first = page.url()
    await button(page, 'Page 1').click()
    await button(page, 'Create new page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    const link = page.url()
    await expect(page.getByRole('link', { name: 'Previous page' })).toHaveAttribute('href', '/library' + new URL(first).hash)
    await button(page, 'Page 2').click()
    const row = page.getByRole('link', { name: 'Page 1', exact: true })
    await page.keyboard.press('Home')
    await expect(row).toBeFocused()
    const opened = page.context().waitForEvent('page')
    await row.click({ modifiers: ['ControlOrMeta'] })
    const other = await opened
    await expect(other).toHaveURL(first)
    await other.close()
    await expect(page).toHaveURL(link)
    await page.keyboard.press('Escape')
    const [, , doc, id] = new URL(link).hash.split('/')
    expect(link).toMatch(/#\w+\/app\/[\w-]+\/[\w-]+$/)
    await addText(page, 'A note')
    await page.goBack()
    await expect(button(page, 'Page 1')).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(folder)
    await expect(button(page, 'Journal')).toBeVisible()
    await page.goto(link)
    await expect(page.locator('[data-shape-type=text]')).toHaveText('A note')
    expect(requests.some(url => url.includes(doc!) || url.includes(id!))).toBe(false)
})

test('a last-opened refresh cannot overwrite a page link after Back', async ({ page, context }) => {
    await createLibrary(page)
    await createItem(page, 'Journal')
    // Reconnect from the grid so the pending visit updates the directory
    // while the page is closed. No second writer or remote edit is needed.
    await context.setOffline(true)
    await openNotebook(page, 'Journal')
    const link = page.url()
    await addText(page, 'A note')
    await page.goBack()
    await expect(button(page, 'Journal')).toBeVisible()

    await page.evaluate(hash => {
        // Wake after the last-opened receipt, then follow the page link as
        // the directory refresh finishes its local availability check.
        // Chromium changes the URL now but delivers hashchange later.
        const get = IDBObjectStore.prototype.get
        let published = false, availability: IDBTransaction | undefined
        IDBObjectStore.prototype.get = function (key) {
            const tx = this.transaction
            if (typeof key === 'string') {
                if (key.startsWith('activity/') && tx.mode === 'readwrite') {
                    tx.addEventListener('complete', () => {
                        published = true
                        window.dispatchEvent(new Event('pageshow'))
                    })
                } else if (published && key.startsWith('availability/')) availability = tx
                else if (availability === tx && key.endsWith('/changed')) {
                    IDBObjectStore.prototype.get = get
                    tx.addEventListener('complete', () => { location.hash = hash })
                }
            }
            return get.call(this, key)
        }
    }, new URL(link).hash)
    await context.setOffline(false)
    await expect(page.locator('[data-shape-type=text]')).toHaveText('A note')
    await expect(page).toHaveURL(link)
})
