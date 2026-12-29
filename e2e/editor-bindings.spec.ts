import { expect, webkit, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { flowSeeds } from '../scripts/flow-seeds'
import { Pen, PenColor, RmDocument, rootTextIdentity, uuidToBytesLE } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { itemRefKey } from '../packages/sync-engine/src/types'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend, tabletFixture, type LabelErase } from './v3'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

async function downloadPage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFile(await (await downloading).path())
}

async function nativePage(page: Page) {
    return RmDocument.parse(await downloadPage(page))
}

async function inkState(page: Page) {
    // The SDK debug panel exposes the real shapes even when one canvas paints all strokes.
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByText('Toggle debug mode', { exact: true }).click()
    await page.waitForFunction(() => 'editor' in window)
    return page.evaluate(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const editor = (window as unknown as { editor: Editor }).editor
        const ids = editor.getCurrentPageShapesSorted().filter(s => s.meta.rmBrush).map(s => s.id)
        return { ids, tool: editor.getCurrentToolId(), undo: editor.getCanUndo(), selected: editor.getSelectedShapeIds() }
    })
}

test('an unresolved style reports a missing dependency and leaves the library usable', async ({ page }) => {
    await createLibrary(page)
    const original = await readFile('fixtures/format-origin.rm')
    const buffer = Buffer.from(original)
    // The closing italic command no longer matches the bold opener.
    expect(buffer[0x191]).toBe(2)
    buffer[0x191] = 4
    const input = page.getByLabel('Import files')
    const mimeType = 'application/octet-stream'
    await input.setInputFiles({ name: 'Unresolved.rm', mimeType, buffer })
    await expect(page.getByRole('alert')).toContainText('an earlier edit or a newer version of Weft')
    await expect(button(page, 'Unresolved')).toHaveCount(0)
    await input.setInputFiles({ name: 'Original.rm', mimeType, buffer: original })
    await expect(button(page, 'Original')).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
})

// The first page has two format markers. Its closing origin names a clock
// from another writer. The returned page keeps the opening marker as a
// one-clock deletion. Both paint plain AB, but their histories differ.
for (const name of ['format-origin', 'format-origin-reopened']) test(`editable label preserves ${name} across a browser return`, async ({ page, browser, baseURL }) => {
    const key = await createLibrary(page)
    const buffer = await readFile(`fixtures/${name}.rm`)
    const column = (doc: RmDocument) => rootTextIdentity(doc.rootTextBlock, doc.authorTable())
    const original = column(RmDocument.parse(buffer))
    const label = (tab: Page) => tab.locator('.tl-shape[data-shape-type=text]')
    async function inspect(tab: Page) {
        const text = tab.locator('[data-shape-type=device-text] svg text')
        await expect(text).toBeVisible()
        await expect(text).toHaveText('AB')
        await expect(text).toHaveCSS('font-weight', '400')
        await expect(text).toHaveCSS('font-style', 'normal')
        const doc = await nativePage(tab)
        expect(column(doc)).toEqual(original)
        const refs = new RefResolver(doc)
        return [...doc.tree().walk()].flatMap(([id, mark]) => mark.kind === 'line' ? [{
            id: itemRefKey(refs.toRef(id)!), points: mark.points, tool: mark.tool, color: mark.color,
            thickness: mark.thicknessScale, start: mark.startingLength,
        }] : [])
    }
    async function save(tab: Page, edit: () => Promise<void>) {
        const directory = directoryId(tab)
        await Promise.all([tab.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()), edit()])
        await expect(tab.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    }

    await page.getByLabel('Import files').setInputFiles({ name: name + '.rm', mimeType: 'application/octet-stream', buffer })
    await expect(button(page, name).or(page.getByRole('alert'))).toBeVisible()
    expect(await page.getByRole('alert').allTextContents()).toEqual([])
    await openNotebook(page, name)
    expect(await inspect(page)).toEqual([])
    await save(page, () => addText(page, 'Ink'))
    const marks = await inspect(page)
    expect(marks.length).toBeGreaterThan(0)
    await button(page, 'Close').click()

    // Use a second engine when available. Rounding the positions of the
    // earlier letters differently used to erase and replace their native IDs.
    const second = process.env.WEFT_LABEL_PEER === 'webkit' ? await webkit.launch({ channel: '' }) : browser
    const peer = await second.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        await login(peer)
        await unlock(peer, key)
        await openNotebook(peer, name)
        await expect(label(peer)).toHaveText('Ink')
        expect(await inspect(peer)).toEqual(marks)
        const box = (await label(peer).boundingBox())!
        await peer.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
        await expect(label(peer).locator('.ProseMirror')).toBeFocused()
        await save(peer, async () => {
            await peer.keyboard.press('ControlOrMeta+a')
            await peer.keyboard.insertText('Inky')
            await peer.keyboard.press('Escape')
        })
        await expect(label(peer)).toHaveText('Inky')
        const revised = await inspect(peer)
        expect(revised.length).toBeGreaterThan(marks.length)
        expect(revised.slice(0, marks.length)).toEqual(marks)
        await button(peer, 'Close').click()
        await openNotebook(page, name)
        await expect(label(page)).toHaveText('Inky')
        expect(await inspect(page)).toEqual(revised)
    } finally {
        await peer.close()
        if (second !== browser) await second.close()
    }
})

test('shortcuts cannot edit a small page while its first font is loading', async ({ page }) => {
    await page.addInitScript(() => {
        const load = FontFace.prototype.load
        FontFace.prototype.load = function () {
            if (!this.family.includes('tldraw_draw')) return load.call(this)
            FontFace.prototype.load = load
            document.documentElement.dataset.fontHeld = 'true'
            return new Promise<FontFace>((resolve, reject) => {
                window.addEventListener('release-font', () => load.call(this).then(resolve, reject), { once: true })
            })
        }
    })
    await createLibrary(page)
    const buffer = await readFile('fixtures/ferrari-bridge-real-page.rm')
    await page.getByLabel('Import files').setInputFiles({ name: 'Short.rm', mimeType: 'application/octet-stream', buffer })
    const inserted = page.waitForEvent('console', line => line.text().startsWith('weft:render ink-createShapes '))
    await button(page, 'Short').click()
    await inserted
    await expect(page.locator('html')).toHaveAttribute('data-font-held', 'true')
    await expect(page.locator('[inert] .tl-canvas')).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await page.keyboard.press('r')
    await page.evaluate(() => window.dispatchEvent(new Event('release-font')))
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    const state = await inkState(page)
    expect(state.ids).toHaveLength(7)
    expect(state).toMatchObject({ selected: [], undo: false, tool: 'select' })
    expect(await downloadPage(page)).toEqual(buffer)
})

test('opening a dense page ignores canvas shortcuts and stops on sign-out', async ({ page, context }) => {
    await createLibrary(page)
    const buffer = await readFile('fixtures/mako-p1.rm')
    const source = RmDocument.parse(buffer)
    const refs = new RefResolver(source)
    const expected = [...source.tree().walk()].flatMap(([id, mark]) => {
        if (mark.kind !== 'line') return []
        const ref = refs.toRef(id)!
        return ['shape:native-' + ref.authorUuid + '-' + ref.clock]
    })
    await page.getByLabel('Import files').setInputFiles({ name: 'Dense.rm', mimeType: 'application/octet-stream', buffer })
    const start = async () => {
        // Wait for a real store insertion, independent of the renderer and machine speed.
        const inserted = page.waitForEvent('console', line => line.text().startsWith('weft:render ink-createShapes '))
        await button(page, 'Dense').evaluate((link: HTMLElement) => link.click())
        await inserted
        expect(await page.evaluate(() => !!document.querySelector('.tl-canvas')?.closest('[inert]'))).toBe(true)
    }
    await start()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    const result = await inkState(page)
    expect(result).toEqual({ ids: expected, tool: 'select', undo: false, selected: [] })
    await button(page, 'Close').click()
    const settings = await context.newPage()
    await settings.goto('/settings')
    await expect(button(settings, 'Sign out')).toBeVisible()
    await page.bringToFront()
    await start()
    await button(settings, 'Sign out').evaluate((link: HTMLElement) => link.click())
    await page.waitForURL('**/login')
    await expect(canvas(page)).toHaveCount(0)
})

test('editing a long text column keeps offscreen pen strokes out of the DOM', async ({ page }) => {
    await createLibrary(page)
    const buffer = await readFile('fixtures/mako-p1.rm')
    await page.getByLabel('Import files').setInputFiles({ name: 'Column.rm', mimeType: 'application/octet-stream', buffer })
    await openNotebook(page, 'Column')
    const before = await inkState(page)
    expect(before.ids.length).toBeGreaterThan(2000)
    await page.getByTestId('tools.device-text').click()
    const text = page.locator('[data-shape-type=device-text] .ProseMirror')
    await expect(text).toBeFocused()
    await page.keyboard.type('Notes')
    await expect(text).toContainText('Notes')

    const scan = (scroll = false) => page.evaluate(scroll => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const editor = (window as unknown as { editor: Editor }).editor
        const { x, y, z } = editor.getCamera()
        if (scroll) editor.setCamera({ x, y: y - 500 / z, z })
        const culled = editor.getCulledShapes()
        const visible = editor.getCurrentPageShapes().filter(s => s.meta.rmBrush && !culled.has(s.id)).map(s => s.id)
        const mounted = new Set(Array.from(document.querySelectorAll('.tl-shape[data-shape-type=draw]'),
            node => node.getAttribute('data-shape-id')))
        return {
            count: visible.length, hidden: mounted.size - visible.length, missing: visible.filter(id => !mounted.has(id)).length,
            first: visible[0],
        }
    }, scroll)
    const check = async () => {
        await expect.poll(scan).toMatchObject({ hidden: 0, missing: 0 })
        const snapshot = await scan()
        expect(snapshot.count).toBeGreaterThan(0)
        expect(snapshot.count).toBeLessThan(before.ids.length)
        return snapshot.first
    }
    const first = await check()
    await scan(true)
    expect(await check()).not.toBe(first)
    await page.keyboard.press('Escape')
    await button(page, 'Close').click()
    await openNotebook(page, 'Column')
    await expect(page.locator('[data-shape-type=device-text]')).toContainText('Notes')
    expect((await inkState(page)).ids).toEqual(before.ids)
})

test('fractional insertion, send back, bring forward, undo and group duplication retain the native stack', async ({ page }) => {
    await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const incoming = RmDocument.empty(authorUuid)
    for (const [i, color] of [PenColor.BLUE, PenColor.RED].entries()) incoming.appendLine({
        kind: 'line', color, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
        timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: Array.from({ length: 11 }, (_, k) => ({
            x: -110 + k * 22, y: 480 + i * 70 + k * 3, speed: 2, direction: 0, width: 40, pressure: 150,
        })),
    }, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Placement.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(incoming.serialize()),
    })
    await openNotebook(page, 'Placement')
    const strokes = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(strokes).toHaveCount(2)
    const rects = await strokes.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
    const left = Math.min(...rects.map(r => r.left)) - 48
    const top = Math.min(...rects.map(r => r.top)) - 38
    const right = Math.max(...rects.map(r => r.right)) + 48
    const bottom = Math.max(...rects.map(r => r.bottom)) + 38
    await page.keyboard.press('r')
    await page.getByTestId('style.fill-extra').click()
    await page.getByTestId('style.fill-extra.pattern').click()
    await page.getByTestId('style.dash.solid').click()
    await page.mouse.move(left, top)
    await page.mouse.down()
    await page.mouse.move(right, bottom, { steps: 8 })
    await page.mouse.up()
    const boxes = page.locator('.tl-shape[data-shape-type=geo]')
    await expect(boxes).toHaveCount(1)
    const stack = async () => {
        const file = await nativePage(page)
        const authors = file.authorTable()
        const order = [...file.tree().walk()].flatMap(([id, mark]) =>
            mark.kind !== 'line' ? [] : authors.get(id.part1) === authorUuid ?
                [mark.color === PenColor.BLUE ? 'blue' : 'red'] : ['box'])
        // Each pattern line and its outline belong in one contiguous slot.
        expect(order.filter(k => k === 'box').length).toBeGreaterThan(3)
        return order.filter((k, i) => !i || order[i - 1] !== k)
    }
    expect(await stack()).toEqual(['blue', 'red', 'box'])
    await page.keyboard.press('Alt+[')
    expect(await stack()).toEqual(['blue', 'box', 'red'])
    await page.keyboard.press('[')
    expect(await stack()).toEqual(['box', 'blue', 'red'])
    await page.keyboard.press('ControlOrMeta+z')
    expect(await stack()).toEqual(['blue', 'box', 'red'])
    await page.keyboard.press(']')
    expect(await stack()).toEqual(['blue', 'red', 'box'])
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+g')
    const groups = page.locator('.tl-shape[data-shape-type=group]')
    await expect(groups).toHaveCount(1)
    await page.keyboard.press('ControlOrMeta+d')
    await expect(groups).toHaveCount(2)
    await button(page, 'Close').click()
    await openNotebook(page, 'Placement')
    await expect(groups).toHaveCount(2)
    await expect(strokes).toHaveCount(4)
    await expect(boxes).toHaveCount(2)
    const saved = await nativePage(page)
    const colors = [...saved.tree().walk()].flatMap(([, mark]) => mark.kind === 'line' ? [mark.color] : [])
    expect(colors.filter(c => c === PenColor.BLUE || c === PenColor.RED)).toEqual([
        PenColor.BLUE, PenColor.RED, PenColor.BLUE, PenColor.RED,
    ])
})

test('a wrapped label reopens with the same two native lines as the editable browser text', async ({ page }) => {
    const label = 'This allows for something that doesn’t require understanding the format!'
    await createLibrary(page)
    await createItem(page, 'Wrapped')
    await openNotebook(page, 'Wrapped')
    const box = (await canvas(page).boundingBox())!
    const center = box.x + box.width / 2
    await page.keyboard.press('t')
    await page.mouse.move(center - 150, box.y + 190)
    await page.mouse.down()
    // The SDK treats shorter gestures as a tap creating auto-sized text.
    await page.waitForTimeout(180)
    await page.mouse.move(center + 150, box.y + 190, { steps: 8 })
    await page.mouse.up()
    await page.keyboard.insertText(label)
    await page.keyboard.press('Escape')
    const text = page.locator('.tl-shape[data-shape-type=text]')
    await expect(text).toHaveText(label)
    const lineWidths = () => text.locator('.tl-rich-text p').evaluate(p => {
        const range = document.createRange()
        const rows = new Map<number, { left: number; right: number }>()
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
            const node = walker.currentNode
            let i = 0
            for (const letter of node.textContent ?? '') {
                range.setStart(node, i)
                i += letter.length
                range.setEnd(node, i)
                if (!letter.trim()) continue
                const rect = range.getBoundingClientRect()
                const row = rows.get(rect.top)
                if (row) row.right = rect.right
                else rows.set(rect.top, { left: rect.left, right: rect.right })
            }
        }
        return [...rows.values()].map(r => Math.round(r.right - r.left))
    })
    const original = await lineWidths()
    expect(original).toHaveLength(2)
    await button(page, 'Close').click()
    await openNotebook(page, 'Wrapped')
    await expect(text).toHaveText(label)
    await expect(page.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(0)
    const widths = await lineWidths()
    expect(widths).toEqual(original)
    const file = await nativePage(page)
    const points = [...file.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? item.points : [])
    const middle = (points.reduce((min, p) => Math.min(min, p.y), Infinity) +
        points.reduce((max, p) => Math.max(max, p.y), -Infinity)) / 2
    const rows = [false, true].map(below => {
        const x = points.filter(p => (p.y > middle) === below).map(p => p.x)
        expect(x.length).toBeGreaterThan(30)
        return x.reduce((a, b) => Math.max(a, b)) - x.reduce((a, b) => Math.min(a, b))
    })
    expect(Math.abs(rows[1]! / rows[0]! - widths[1]! / widths[0]!)).toBeLessThan(0.06)
})

async function labelEditor(page: Page, origin: string, name: string, options: {
    generated?: boolean
    pages?: Map<string, Buffer> | undefined
} = {}) {
    const { pages, generated } = options
    const recovery = await createLibrary(page)
    const tablet = await tabletFixture(page, origin, generated)
    await page.goto('/library')
    // A paired tablet can change the status text while this notebook is
    // opening. Wait for the manual exchange to finish in both directions.
    const exchange = async () => {
        const sync = button(page, 'Sync')
        await sync.click()
        await expect(sync).toBeEnabled({ timeout: 15_000 })
        await expect(page.getByRole('alert')).toHaveCount(0)
    }
    const open = async () => {
        await openNotebook(page, name)
        await exchange()
    }
    const close = async () => {
        await exchange()
        await button(page, 'Close').click()
        await expect(button(page, name)).toBeVisible()
    }
    const text = page.locator('.tl-shape[data-shape-type=text]:visible')
    const actions = page.getByTestId('detached-actions')
    const snapshot = async (tab = page) => {
        const bytes = await downloadPage(tab)
        const doc = RmDocument.parse(bytes), refs = new RefResolver(doc), tree = doc.tree()
        const layers = doc.layers().map(({ nodeId, label, visible }) => ({
            id: refs.toLayerRef(nodeId), label, visible,
            lines: [...tree.walk(tree.get(nodeId)!)].flatMap(([id, mark]) => mark.kind === 'line'
                ? [{ key: itemRefKey(refs.toRef(id)!), points: mark.points,
                    tool: mark.tool, color: mark.color, thickness: mark.thicknessScale, start: mark.startingLength }] : []),
        }))
        const hash = createHash('sha256').update(bytes).digest('hex')
        pages?.set(hash, bytes)
        return { hash, layers }
    }
    const erase = async (saved: Awaited<ReturnType<typeof snapshot>>, ...action: LabelErase) => {
        await close()
        const receipt: { before: string; after: string; erased: Record<number, string[]> } = JSON.parse(await tablet(...action))
        await open()
        const partial = await snapshot()
        expect(receipt.before).toBe(saved.hash)
        expect(receipt.after).not.toBe(saved.hash)
        expect(partial.hash).toBe(receipt.after)
        // Check portable IDs, every sample, layer ownership and order as
        // well as the exact bytes at the two historical selections.
        const removed = new Set(Object.values(receipt.erased).flat())
        expect(partial.layers).toEqual(saved.layers.map(layer => ({
            ...layer, lines: layer.lines.filter(mark => !removed.has(mark.key)),
        })))
        return { partial, erased: receipt.erased }
    }
    return { open, close, text, actions, snapshot, erase, tablet, recovery }
}

test('the last recovered box connects to both arrows immediately, without reopening', async ({ page, baseURL }) => {
    test.setTimeout(120_000)
    const { open, actions, tablet } = await labelEditor(page, baseURL!, 'Diagrams')
    await tablet('edit-pasted-diagram')
    await page.reload()
    await open()
    const selector = actions.getByLabel('Detached shape')
    await expect(selector.locator('option')).toHaveCount(4)
    for (const width of [360, 1130]) {
        await page.setViewportSize({ width, height: 800 })
        // The quick actions row used to cover the bottom of the selector.
        await expect.poll(() => actions.evaluate(bar =>
            [...bar.querySelectorAll('select, button')].every(el => {
                const box = el.getBoundingClientRect()
                return el.contains(document.elementFromPoint(box.left + box.width / 2, box.bottom - 3))
            }))).toBe(true)
    }
    // Restoring Idea changes the left arrow's paint order. Re-attach
    // Draft while the SDK can still have that metadata change queued.
    for (const name of ['Source', 'arrow', 'Idea', 'Draft']) {
        if (name !== 'Draft') {
            const option = selector.locator('option').filter({ hasText: name })
            await selector.selectOption({ label: (await option.innerText()).trim() })
        } else await expect(actions).toContainText(name)
        await button(page, 'Re-attach').click()
        await button(page, 'Apply replacement').click()
        await expect(page.getByRole('dialog', { name: 'Re-attach preview' })).toHaveCount(0)
    }
    await expect(actions).toHaveCount(0)
    await inkState(page)
    const growth = await page.evaluate(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const editor = (window as unknown as { editor: Editor }).editor
        const draft = editor.getCurrentPageShapes().find(s => s.type === 'geo' && JSON.stringify(s.props).includes('Draft'))!
        const before = new Map(editor.getBindingsToShape(draft, 'arrow').map(b =>
            [b.fromId, editor.getShapePageBounds(b.fromId)!.h]))
        editor.updateShape({ id: draft.id, type: 'geo', y: draft.y - 220 })
        return editor.getBindingsToShape(draft, 'arrow').map(b =>
            editor.getShapePageBounds(b.fromId)!.h - before.get(b.fromId)!)
    })
    expect(growth).toHaveLength(2)
    for (const delta of growth) expect(delta).toBeGreaterThan(90)
})

for (const restore of [true, false]) test('review pasted diagrams from a physical tablet and ' +
    (restore ? 'recover both bindings' : 'keep only the edited ink'), async ({ page, baseURL }) => {
    test.setTimeout(150_000)
    const { open, close, actions, snapshot, tablet } = await labelEditor(page, baseURL!, 'Diagrams')
    const native = await tablet('edit-pasted-diagram')
    await page.reload()
    await open()
    const selector = actions.getByLabel('Detached shape')
    await expect(selector.locator('option')).toHaveCount(4)
    const first = await snapshot()
    expect(first.hash).toBe(native)
    expect(first.layers.flatMap(l => l.lines)).toHaveLength(190)
    await button(page, 'Re-attach').click()
    await expect(page.getByRole('dialog', { name: 'Re-attach preview' })).toBeVisible()
    await button(page, 'Cancel').click()
    expect(await snapshot()).toEqual(first)

    const shiftPublish = async (dx: number) => {
        await inkState(page)
        await page.evaluate(dx => {
            type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
            const editor = (window as unknown as { editor: Editor }).editor
            const box = editor.getCurrentPageShapes().find(s => s.type === 'geo' && JSON.stringify(s.props).includes('Publish'))!
            editor.updateShape({ id: box.id, type: 'geo', x: box.x + dx })
        }, dx)
    }
    if (restore) await shiftPublish(64)
    // Resolve the arrow before its target. Its hidden source has no SDK
    // binding to Draft until both ends are live again.
    for (const [index, name] of ['arrow', 'Draft', 'Idea', 'Source'].entries()) {
        if (index < 3) {
            const option = selector.locator('option').filter({ hasText: name })
            await selector.selectOption({ label: (await option.innerText()).trim() })
        } else await expect(actions).toContainText(name)
        if (restore) {
            await button(page, 'Re-attach').click()
            await button(page, 'Apply replacement').click()
        } else await button(page, 'Keep as ink').click()
        if (index < 2) await expect(selector.locator('option')).toHaveCount(3 - index)
        else await expect(selector).toHaveCount(0)
        if (index === 0) {
            await close()
            await open()
            if (restore) {
                // The original horizontal shaft ran from x=102.63 to 238.38
                // in native units. Preview and Apply must follow Publish.
                const strokes = (await snapshot()).layers.flatMap(l => l.lines)
                const shaft = strokes.find(({ points }) => points.length === 2 &&
                    Math.abs(points[0]!.x - 102.63) < 0.1 && Math.abs(points[0]!.y - 1365.78) < 0.1)
                expect(shaft?.points[1]?.x).toBeCloseTo(238.38 + 64 / RM_SCALE, 1)
                // Moving the live end again must not unbind the detached end.
                await shiftPublish(-64)
                await close()
                await open()
            }
        }
    }
    await expect(actions).toHaveCount(0)
    await close()
    await open()
    await expect(actions).toHaveCount(0)
    if (!restore) expect(await snapshot()).toEqual(first)
    const { ids } = await inkState(page)
    expect(ids).toHaveLength(restore ? 0 : 78)
    const records = async (move = false) => page.evaluate(move => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const editor = (window as unknown as { editor: Editor }).editor
        const shapes = editor.getCurrentPageShapes()
        const boxes = shapes.filter(s => s.type === 'geo')
        if (move) {
            const draft = boxes.find(s => JSON.stringify(s.props).includes('Draft'))!
            editor.updateShape({ id: draft.id, type: 'geo', y: draft.y + 220 })
        }
        const arrows = shapes.filter(s => s.type === 'arrow')
        const edges = arrows.map(s => editor.getBindingsFromShape(s, 'arrow').map(b => {
            const label = JSON.stringify(editor.getShape(b.toId)?.props).match(/Idea|Draft|Publish|Source|Target/)?.[0]
            return b.props.terminal + ' ' + label
        }).sort().join(', ')).sort()
        const tall = arrows.filter(s => editor.getShapePageBounds(s.id)!.h > 90).length
        return { boxes: boxes.length, edges, tall }
    }, move)
    if (!restore) {
        const { boxes, edges } = await records()
        expect(boxes).toBe(2)
        expect(edges).toHaveLength(2)
        return
    }
    const connected = { boxes: 5, edges: ['end Draft, start Idea', 'end Publish, start Draft', 'end Target, start Source'] }
    expect(await records()).toEqual({ ...connected, tall: 0 })
    expect(await records(true)).toEqual({ ...connected, tall: 2 })
    await close()
    await open()
    await expect(actions).toHaveCount(0)
    expect((await inkState(page)).ids).toHaveLength(0)
    expect(await records()).toEqual({ ...connected, tall: 2 })
})

async function importErasePage(page: Page) {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const old = doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK,
        timestamp: { part1: 0, part2: 0 }, moveId: null, thicknessScale: 1, startingLength: 0,
        points: [{ x: 0, y: 0, speed: 0, direction: 0, width: 20, pressure: 128 }],
    }, { authorUuid })
    doc.tombstone(old.itemId)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Erase.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
}

test('a stale browser label inside a compact tablet erase survives reconnect and cold replay',
    async ({ page, browser, baseURL }) => {
        const { open, tablet, recovery, snapshot } = await labelEditor(page, baseURL!, 'Erase')
        await importErasePage(page)
        await open()
        async function peer() {
            const tab = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
            await login(tab)
            await unlock(tab, recovery)
            await openNotebook(tab, 'Erase')
            return tab
        }
        const other = await peer()
        try {
            // Both writers append to the same erased predecessor. Publish
            // the later-sorting sibling first so the other will replay
            // inside the compact erase, regardless of random writer UUIDs.
            async function write(tab: Page, title: string) {
                await tab.bringToFront()
                await tab.context().setOffline(true)
                await addText(tab, title)
                await expect(tab.getByText('Saved in this browser.', { exact: true })).toBeVisible()
                const { layers } = await snapshot(tab)
                const ink = layers[0]!.lines
                expect(ink.length).toBeGreaterThan(1)
                const [uuid, clock] = ink[0]!.key.split(':')
                return { tab, title, layers, clock, author: uuidToBytesLE(uuid!) }
            }
            const a = await write(page, 'Hello 24')
            const b = await write(other, 'Hello 42')
            expect(a.clock).toBe(b.clock)
            const order = Buffer.compare(a.author, b.author)
            expect(order).not.toBe(0)
            const [first, late] = order > 0 ? [a, b] : [b, a]
            async function publish(tab: Page) {
                await tab.bringToFront()
                const directory = directoryId(tab)
                const posted = tab.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
                await tab.context().setOffline(false)
                await posted
                await expect(tab.getByText('Synced with Weft.', { exact: true })).toBeVisible()
            }
            await publish(first.tab)
            await tablet('erase-page')
            await expect(first.tab.locator('.tl-shape[data-shape-type=text]:visible')).toHaveCount(0)
            expect((await snapshot(first.tab)).layers[0]!.lines).toEqual([])
            await publish(late.tab)
            async function verify(tab: Page) {
                await expect(tab.locator('.tl-shape[data-shape-type=text]:visible')).toHaveText(late.title)
                await expect(tab.getByTestId('detached-actions')).toHaveCount(0)
                expect((await snapshot(tab)).layers).toEqual(late.layers)
            }
            await verify(late.tab)
            await verify(first.tab)
            const fresh = await peer()
            try { await verify(fresh) } finally { await fresh.close() }
        } finally { await other.close() }
    })

for (const receipt of ['erase-page', 'erase-page-native-only'] as const) test('a compact tablet erase clears ' +
    'a web label and pen strokes while History keeps both, ' + receipt, async ({ page, baseURL, browser }) => {
    const { open, close, text, tablet, snapshot, recovery } = await labelEditor(page, baseURL!, 'Erase')
    await importErasePage(page)
    await open()
    await addText(page, 'Hello')
    await expect(text).toHaveText('Hello')
    await page.keyboard.press('d')
    for (const y of [410, 450, 490]) {
        await page.mouse.move(550, y)
        await page.mouse.down()
        await page.mouse.move(740, y + 10, { steps: 9 })
        await page.mouse.up()
    }
    await page.keyboard.press('Escape')
    await close()
    await open()
    const before = await snapshot()
    expect(before.layers[0]!.lines.length).toBeGreaterThan(3)
    await close()
    await tablet(receipt)
    // A cold reader must reconstruct the erased page from signed saves;
    // a warm reader must update its existing page to exactly that state.
    const fresh = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        await login(fresh)
        await unlock(fresh, recovery)
        await openNotebook(fresh, 'Erase')
        const label = fresh.locator('.tl-shape[data-shape-type=text]:visible')
        const erased = await snapshot(fresh)
        expect(erased.layers[0]!.lines).toEqual([])
        await expect(label).toHaveCount(0)
        await open()
        await expect(text).toHaveCount(0)
        expect(await snapshot()).toEqual(erased)

        // History itself is read-only. Open the prior version in its own
        // branch and compare every native byte and the editable label.
        await button(fresh, 'History').click()
        await fresh.getByLabel('Page version', { exact: true }).selectOption({ index: 1 })
        await expect(label).toHaveText('Hello')
        await button(fresh, 'Create branch from this version').click()
        await fresh.getByLabel('Branch name').fill('Before erase')
        await button(fresh, 'Create branch').click()
        await expect(button(fresh, 'Text — T')).toBeVisible()
        await expect(label).toHaveText('Hello')
        expect(await snapshot(fresh)).toEqual(before)
    } finally { await fresh.close() }
    await addText(page, 'After erase')
    await close()
    await page.reload()
    await open()
    await expect(text).toHaveText('After erase')
})

test('shorten a suffix, review a hole, re-attach once and then keep a later erase', async ({ page, baseURL }) => {
    const { open, close, text, actions, snapshot, erase } = await labelEditor(page, baseURL!, 'Label', { generated: true })
    await createItem(page, 'Label')
    await open()
    await addText(page, 'PLANS')
    const { partial: full } = await erase(await snapshot(), 'erase-glyphs', 4)
    await expect(text).toHaveText('PLAN', { timeout: 15_000 })
    await expect(actions).toHaveCount(0)

    const { partial } = await erase(full, 'pierce-label')
    await expect(actions).toContainText('PLAN', { timeout: 15_000 })
    await expect(text).toHaveCount(0)
    expect(partial.layers[0]!.lines.length).toBe(full.layers[0]!.lines.length - 1)
    await button(page, 'Re-attach').click()
    const preview = page.getByRole('dialog', { name: 'Re-attach preview' })
    await expect(preview.getByLabel('Current ink')).toBeVisible()
    await expect(preview.getByLabel('Replacement')).toBeVisible()
    await button(page, 'Cancel').click()
    await expect(preview).toHaveCount(0)
    expect(await snapshot()).toEqual(partial)
    await button(page, 'Re-attach').click()
    await button(page, 'Apply replacement').click()
    await expect(actions).toHaveCount(0)
    await expect(text).toHaveText('PLAN')
    const rebuilt = await snapshot()
    expect(rebuilt.layers[0]!.lines.map(mark => mark.points)).toEqual(full.layers[0]!.lines.map(mark => mark.points))

    const { partial: survivors } = await erase(rebuilt, 'pierce-label')
    await expect(actions).toContainText('PLAN', { timeout: 15_000 })
    await button(page, 'Keep as ink').click()
    await expect(actions).toHaveCount(0)
    await close()
    await open()
    await expect(text).toHaveCount(0)
    await expect(actions).toHaveCount(0)
    expect(await snapshot()).toEqual(survivors)
})

test('rebuild a label between native strokes after erasing both ends and nonadjacent middle letters', async ({ page, baseURL }) => {
    const { open, close, text, actions, snapshot, erase } = await labelEditor(page, baseURL!, 'Layered')
    const incoming = RmDocument.parse(await readFile('fixtures/ferrari-bridge-real-page.rm'))
    const authorUuid = crypto.randomUUID()
    const parentId = incoming.createLayer('Labels', { authorUuid })
    const pens = [...incoming.tree().walk()].flatMap(([, mark]) => mark.kind === 'line' ? [mark] : [])
    // Send backward operates on overlapping marks. Place two independent
    // copies across the label without inheriting the original move links.
    const neighbors = pens.slice(0, 2).map(pen => ({
        ...pen, moveId: null,
        points: pen.points.map(p => ({ ...p, x: p.x + 560, y: p.y - 1550 })),
    }))
    incoming.appendLines(neighbors, { authorUuid, parentId })
    incoming.setLayerVisible(incoming.defaultLayerId()!, false, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Layered.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(incoming.serialize()),
    })
    await open()
    await addText(page, 'BRIDGES')
    await close()
    await open()
    await text.click()
    await expect(page.getByRole('button', { name: /^Duplicate —/ })).toBeEnabled()
    await page.keyboard.press('Alt+[')
    let saved = await snapshot()
    expect(saved.layers.map(layer => [layer.label, layer.visible])).toEqual([['Layer 1', false], ['Labels', true]])
    expect(saved.layers[0]!.lines.map(mark => mark.points)).toEqual(pens.map(pen => pen.points))
    const first = saved.layers[1]!.lines[0]!, last = saved.layers[1]!.lines.at(-1)!
    expect([first.points, last.points]).toEqual(neighbors.map(pen => pen.points))
    for (const offsets of [[0, 6], [1, 3, 4]] as const) {
        const { partial, erased } = await erase(saved, 'erase-glyphs', ...offsets)
        await expect(actions.locator('strong')).toHaveText('BRIDGE', { timeout: 15_000 })
        await expect(text).toHaveCount(0)
        await button(page, 'Re-attach').click()
        await button(page, 'Apply replacement').click()
        await expect(actions).toHaveCount(0)
        await expect(text).toHaveText('BRIDGE')
        const rebuilt = await snapshot()
        expect(rebuilt.layers[0]).toEqual(saved.layers[0])
        const { lines, ...layer } = rebuilt.layers[1]!
        expect(saved.layers[1]).toMatchObject(layer)
        expect(lines[0]).toEqual(first)
        expect(lines.at(-1)).toEqual(last)
        const original = saved.layers[1]!.lines.slice(1, -1), replacement = lines.slice(1, -1)
        expect(lines.length).toBeGreaterThan(partial.layers[1]!.lines.length)
        // A replacement mints new IDs for the whole projection. It cannot
        // silently keep the survivors as a second copy underneath the text.
        const oldIds = new Set(original.map(mark => mark.key))
        expect(replacement.some(mark => oldIds.has(mark.key))).toBe(false)
        // Only the terminal S is shortened away. All six other letters
        // return with their exact original geometry, including the prefix B.
        const bridge = original.filter(mark => !erased[6]?.includes(mark.key))
        expect(replacement.map(mark => mark.points)).toEqual(bridge.map(mark => mark.points))
        saved = rebuilt
    }
    await close()
    await open()
    await expect(text).toHaveText('BRIDGE')
    await expect(actions).toHaveCount(0)
    expect(await snapshot()).toEqual(saved)
})

test('a centered box label requires review after a prefix or suffix erase', async ({ page, baseURL }) => {
    const { open, actions, snapshot, erase } = await labelEditor(page, baseURL!, 'Box')
    await createItem(page, 'Box')
    await open()
    const box = (await canvas(page).boundingBox())!
    const center = box.x + box.width / 2
    await page.keyboard.press('r')
    await page.getByTestId('style.dash.solid').click()
    await page.mouse.move(center - 120, box.y + 200)
    await page.mouse.down()
    await page.mouse.move(center + 120, box.y + 340, { steps: 8 })
    await page.mouse.up()
    const shape = page.locator('.tl-shape[data-shape-type=geo]:visible')
    await expect(shape).toHaveCount(1)
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('PLANS')
    await page.keyboard.press('Escape')
    await expect(shape).toHaveText('PLANS')
    let saved = await snapshot()
    const original = saved.layers[0]!.lines.map(mark => mark.points)
    for (const [offset, expected] of [[0, 'PLANS'], [4, 'PLAN']] as const) {
        const { partial } = await erase(saved, 'erase-glyphs', offset)
        await expect(actions.locator('strong')).toHaveText(expected, { timeout: 15_000 })
        await expect(shape).toHaveCount(0)
        expect(partial.layers[0]!.lines[0]!.points).toEqual(original[0])
        expect(partial.layers[0]!.lines.length).toBeLessThan(original.length)
        await button(page, 'Re-attach').click()
        await button(page, 'Apply replacement').click()
        await expect(shape).toHaveText(expected)
        saved = await snapshot()
        const rebuilt = saved.layers[0]!.lines.map(mark => mark.points)
        expect(rebuilt[0]).toEqual(original[0])
        if (offset === 0) expect(rebuilt).toEqual(original)
        else expect(rebuilt.length).toEqual(partial.layers[0]!.lines.length)
    }
})

// Only the generated fixture page and the SDK's visible pen order leave
// the test. No connection details, credentials, or browser storage.
async function exportBinding(seed: number, frames: [string, ...string[]], pages: Map<string, Buffer>) {
    const directory = process.env.WEFT_BINDING_EXPORT
    if (!directory) return
    const files = frames.map(hash => pages.get(hash)!)
    const expected = files.map(bytes => {
        const doc = RmDocument.parse(bytes)
        const refs = new RefResolver(doc)
        const tree = doc.tree()
        return doc.layers().filter(layer => layer.visible).flatMap(({ nodeId }) => {
            const parent = refs.toLayerRef(nodeId)!
            return [...tree.walk(tree.get(nodeId)!)].flatMap(([id, mark]) => mark.kind === 'line' ? [{
                ...refs.toRef(id)!,
                parentAuthorUuid: parent.authorUuid ?? '00000000-0000-0000-0000-000000000000',
                parentClock: parent.clock,
                points: mark.points.map(p => [p.x, p.y, p.speed, p.width, p.direction, p.pressure]),
            }] : [])
        })
    })
    const encoded = files.map(file => file.toString('base64'))
    const row = {
        name: 'label', seed: String(seed),
        original: encoded[0], trims: encoded.slice(1, -1), rebuilt: encoded.at(-1), expected,
    }
    await writeFile(join(directory, `label-${seed}.jsonl`), JSON.stringify(row) + '\n', { flag: 'wx', mode: 0o600 })
}

// Mix adjacent seeds so the first choice also varies on short CI runs.
function sampler(seed: number) {
    let word = Math.imul(seed ^ (seed >>> 16), 0x9e3779b1) >>> 0
    return (n: number) => {
        word = (Math.imul(word, 1664525) + 1013904223) >>> 0
        return Math.floor(word * n / 0x100000000)
    }
}

// Each seed is an independent notebook. The tablet process only receives
// a disposable profile. Re-run an individual case with WEFT_BINDING_SEED.
const firstSeed = Number(process.env.WEFT_BINDING_SEED ?? 0)
const cases = Number(process.env.WEFT_BINDING_CASES ?? (process.env.WEFT_BINDING_SEED ? 1 : 2))
if (!Number.isSafeInteger(firstSeed) || firstSeed < 0 || firstSeed > 0xffffffff
    || !Number.isSafeInteger(cases) || cases < 1 || cases > 4096 || firstSeed + cases > 0x100000000) {
    throw new Error('Use a 32-bit WEFT_BINDING_SEED and 1 to 4096 binding cases')
}
for (let seed = firstSeed; seed < firstSeed + cases; seed++) {
    test(`binding history seed ${seed}`, async ({ page, baseURL }) => {
        const draw = sampler(seed)
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXZ'
        const original = Array.from({ length: 6 + draw(4) }, () => alphabet[draw(alphabet.length)]!).join('')
        const shortened = original.slice(0, -1 - draw(2))
        const suffix = Array.from({ length: original.length - shortened.length }, (_, i) => shortened.length + i)
        // Always leave a gap followed by at least one surviving character.
        const middle = 1 + draw(shortened.length - 2)
        const holes = Array.from({ length: shortened.length - 1 }, (_, i) => i)
            .filter(i => i === middle || draw(3) === 0)
        const offsets: [number, ...number[]] = [middle, ...holes.filter(i => i !== middle)]
        if (draw(2)) offsets.reverse()
        const pages = process.env.WEFT_BINDING_EXPORT ? new Map<string, Buffer>() : undefined
        const name = 'Bindings ' + seed
        const { open, close, text, actions, snapshot, erase } = await labelEditor(page, baseURL!, name, { generated: true, pages })
        await createItem(page, name)
        await open()
        await addText(page, original)
        await expect(text).toHaveText(original)
        const saved = await snapshot()
        // Even seeds get both edits in one tablet save. Odd seeds have a
        // browser reopen in between, so a real editable suffix must survive.
        const separated = seed % 2 === 1
        const trim = separated ? await erase(saved, 'erase-glyphs', suffix[0]!, ...suffix.slice(1)) : null
        if (trim) {
            await expect(text).toHaveText(shortened)
            await expect(actions).toHaveCount(0)
        }
        const remove: [number, ...number[]] = [offsets[0], ...offsets.slice(1), ...(separated ? [] : suffix)]
        const patch = await erase(trim?.partial ?? saved, 'erase-glyphs', ...remove)
        await expect(actions.locator('strong')).toHaveText(shortened)
        await expect(text).toHaveCount(0)
        if (seed % 3 === 0) {
            await button(page, 'Re-attach').click()
            await button(page, 'Cancel').click()
            expect(await snapshot()).toEqual(patch.partial)
        }
        await button(page, 'Re-attach').click()
        await button(page, 'Apply replacement').click()
        await expect(text).toHaveText(shortened)
        await expect(actions).toHaveCount(0)
        const removed = new Set(suffix.flatMap(i => (trim ?? patch).erased[i]!))
        const rebuilt = await snapshot()
        const initial = saved.layers[0]!.lines
        const old = new Set(initial.map(line => line.key))
        const replay = rebuilt.layers[0]!.lines
        expect(rebuilt.layers).toEqual(saved.layers.map((layer, i) =>
            i === 0 ? { ...layer, lines: replay } : layer))
        const stroke = ({ key: _key, ...ink }: typeof initial[number]) => ink
        expect(replay.map(stroke)).toEqual(initial.filter(line => !removed.has(line.key)).map(stroke))
        expect(replay.some(line => old.has(line.key))).toBe(false)
        expect(new Set(replay.map(line => line.key)).size).toBe(replay.length)
        await close()
        await open()
        await expect(text).toHaveText(shortened)
        await expect(actions).toHaveCount(0)
        expect(await snapshot()).toEqual(rebuilt)
        if (pages) {
            const earlier = trim ? [trim.partial.hash] : []
            await exportBinding(seed, [saved.hash, ...earlier, patch.partial.hash, rebuilt.hash], pages)
        }
    })
}

for (const seed of flowSeeds(2)) test(`layered arrow stays bound after reopen, seed ${seed}`, async ({ page }) => {
    const doc = RmDocument.parse(await readFile('fixtures/ferrari-bridge-real-page.rm'))
    const authorUuid = 'faefc001-8322-4f36-8840-4d8015b7274a'
    doc.setLayerVisible(doc.defaultLayerId()!, false, { authorUuid })
    const parentId = doc.createLayer('Links', { authorUuid })
    const top = seed % 2, target = (seed ^ (seed >>> 1)) & 1
    const distance = 45 + (Math.imul(seed, 0x9e3779b1) >>> 0) % 45
    const dx = target ? distance : -distance
    for (const [i, color] of [PenColor.BLUE, PenColor.RED].entries()) doc.appendLine({
        kind: 'line', color, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
        timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: Array.from({ length: 21 }, (_, k) => ({
            x: -110 + i * 220, y: 260 + k * 46, speed: 2, direction: 0, width: 40, pressure: 150,
        })),
    }, { authorUuid, parentId })
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Target.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Target')
    const drag = async (x: number, y: number, dx: number, dy: number) => {
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + dx, y + dy, { steps: 12 })
        await page.mouse.up()
    }
    await page.keyboard.press('r')
    await page.getByTestId('style.dash.solid').click()
    await drag(320, 250, 120, 100)
    await page.keyboard.press('r')
    await drag(780, 250, 120, 100)
    await page.keyboard.press('a')
    await drag(380, 300, 460, 0)
    const arrow = page.locator('.tl-shape[data-shape-type=arrow]')
    await expect(arrow).toHaveCount(1)
    const width = (await arrow.boundingBox())!.width
    expect(width).toBeGreaterThan(300)

    // Both native strokes cross the shaft. Bring one above the arrow.
    const pens = await page.locator('.tl-shape[data-shape-type=draw]').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect()).map(r => r.x + r.width / 2).sort((a, b) => a - b))
    expect(pens).toHaveLength(2)
    await page.keyboard.press('Escape')
    await page.keyboard.press('v')
    await page.mouse.click(pens[top]!, 200)
    await page.keyboard.press(']')
    const lines = (file: RmDocument, index: number) => {
        const tree = file.tree()
        return [...tree.walk(tree.get(file.layers()[index]!.nodeId)!)].flatMap(([, mark]) =>
            mark.kind === 'line' ? [{ points: mark.points, color: mark.color, tool: mark.tool }] : [])
    }
    const ink = lines(doc, 1)
    const check = async (moved: boolean) => {
        const file = await downloadPage(page)
        const saved = RmDocument.parse(file)
        expect(saved.layers().map(l => [l.label, l.visible])).toEqual([['Layer 1', moved], ['Links', true]])
        expect(lines(saved, 0)).toEqual(lines(doc, 0))
        // Two solid boxes, the shaft and its head must stay between the pens.
        const marks = lines(saved, 1)
        expect(marks).toHaveLength(6)
        expect([marks[0], marks[5]]).toEqual([ink[1 - top], ink[top]])
        expect(marks[3]!.points).toHaveLength(2)
        expect(marks[4]!.points).toHaveLength(3)
        // DOM insertion order can differ from the scene's paint order.
        const stack = await page.locator('.tl-shape').evaluateAll(nodes => nodes
            .sort((a, b) => Number(getComputedStyle(a).zIndex) - Number(getComputedStyle(b).zIndex))
            .slice(-5).map(node => {
                const type = node.getAttribute('data-shape-type')
                const rect = node.getBoundingClientRect()
                return [type, type === 'arrow' ? rect.width : rect.x + rect.width / 2]
            }))
        expect(stack).toEqual([
            ['draw', expect.closeTo(pens[1 - top]!, 0)],
            ['geo', expect.closeTo(380 + (moved && !target ? dx : 0), 0)],
            ['geo', expect.closeTo(840 + (moved && target ? dx : 0), 0)],
            ['arrow', expect.closeTo(width + (moved ? distance : 0), 0)],
            ['draw', expect.closeTo(pens[top]!, 0)],
        ])
        return { hash: createHash('sha256').update(file).digest('hex'),
            shaft: marks[3]!.points, boxes: marks.slice(1, 3) }
    }
    const reopen = async () => {
        await button(page, 'Close').click()
        await openNotebook(page, 'Target')
        await expect(arrow).toHaveCount(1)
    }
    const first = await check(false)
    await reopen()
    expect(await check(false)).toEqual(first)
    // Activating a different layer must not steal an existing shape or
    // the arrow that gets redrawn when its target moves.
    await page.getByTestId('layers-toggle').click()
    await page.getByTestId('layer-row-Layer 1').click()
    await drag(target ? 840 : 380, 251, dx, 0)
    const moved = await check(true)
    const scale = (first.shaft[1]!.x - first.shaft[0]!.x) / width
    expect(moved.boxes[1 - target]).toEqual(first.boxes[1 - target])
    // The shaft's second sample encodes speed from its new length.
    for (const [i, point] of moved.shaft.entries()) {
        expect(point.x).toBeCloseTo(first.shaft[i]!.x + (i === target ? dx * scale : 0), 0)
        expect(point.y).toBe(first.shaft[i]!.y)
    }
    expect(moved.boxes[target]!.points[0]!.x).toBeCloseTo(first.boxes[target]!.points[0]!.x + dx * scale, 0)
    await reopen()
    expect(await check(true)).toEqual(moved)
})

// A page starts with native pen marks. The SDK adds an editable diagram
// and a separate line. Only the label's ink is touched by the tablet.
for (const seed of flowSeeds(2)) test(`mixed drawing history seed ${seed}`, async ({ page, baseURL, browser }) => {
    test.setTimeout(90_000)
    const draw = sampler(seed)
    // Twelve consecutive cases exercise both decisions on each outline.
    const shapes = ['ellipse', 'hexagon', 'diamond', 'triangle', 'star', 'cloud'] as const
    const restore = !((seed ^ Math.floor(seed / shapes.length)) & 1)
    const plan = {
        geo: shapes[seed % shapes.length]!,
        label: ['INKS', 'NOTE', 'LOOP', 'MASK'][seed % 4]!,
        x: -302 + draw(36), y: 115 + draw(51), w: 150 + draw(35),
        fill: draw(2) ? 'pattern' : 'none',
        spline: draw(2) ? 'line' : 'cubic',
        separate: !!draw(2),
        h: 112 + draw(25), dx: 35 + draw(42), dy: 48 + draw(67),
        head: (['arrow', 'diamond', 'triangle', 'dot'] as const)[draw(4)]!,
        wholeGlyph: !!draw(2),
        reverse: !!((seed ^ (seed >>> 1)) & 1),
        peak: 30 + draw(52), rotation: (draw(9) - 4) / 20,
    } as const
    const { open, close, actions, snapshot, erase, recovery } = await labelEditor(page, baseURL!, 'Mixed', { generated: true })
    const authorUuid = 'a13cb7de-f618-4547-bc8a-f1031b7941b5'
    const doc = RmDocument.empty(authorUuid)
    for (let i = 0; i < 2; i++) doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.MAGENTA,
        timestamp: { part1: 0, part2: 0 }, moveId: null, thicknessScale: 1, startingLength: 0,
        points: Array.from({ length: 7 + draw(13) }, (_, j) => ({
            x: -300 + 32 * j, y: 325 + i * 60 + draw(15), speed: draw(20),
            direction: draw(256), width: 25 + draw(27), pressure: 90 + draw(120),
        })),
    }, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Mixed.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await open()
    const source = (await snapshot()).layers[0]!.lines
    expect(source.map(line => line.points)).toEqual([...doc.tree().walk()].flatMap(([, mark]) =>
        mark.kind === 'line' ? [mark.points] : []))
    type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
    type Id = ReturnType<Editor['getSelectedShapeIds']>[number]
    const save = async (edit: () => Promise<void>) => {
        const directory = directoryId(page)
        await Promise.all([page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()), edit()])
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    }
    await inkState(page)
    await save(() => page.evaluate(p => {
        const editor = (window as unknown as { editor: Editor }).editor
        const box = 'shape:box' as Id, note = 'shape:note' as Id, arrow = 'shape:edge' as Id
        const richText = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: p.label }] }] }
        const points = Object.fromEntries(([[0, 0], [128, p.peak], [280, -20]] as const).map(([x, y], i) => {
            const id = ('a' + (1 + i)) as ReturnType<Editor['getCurrentPageShapes']>[number]['index']
            return [id, { id, index: id, x, y }]
        }))
        editor.run(() => {
            editor.createShapes([
                { id: box, type: 'geo', x: p.x, y: p.y, props: { geo: p.geo, w: p.w, h: p.h,
                    fill: p.fill, dash: 'solid', size: 's', font: 'sans', color: 'green', richText } },
                { id: note, type: 'note', x: 82, y: 95, props: { color: 'yellow' } },
                { type: 'line', x: -134, y: 480, rotation: p.rotation,
                    props: { color: 'blue', dash: 'solid', spline: p.spline, points } },
                { id: arrow, type: 'arrow', props: { color: 'red', dash: 'solid', arrowheadEnd: p.head } },
            ])
            for (const toId of [box, note]) editor.createBinding({
                fromId: arrow, toId, type: 'arrow', props: {
                    terminal: (toId === box) !== p.reverse ? 'start' : 'end',
                    normalizedAnchor: { x: toId === box ? 0.75 : 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: 'none',
                },
            })
        })
    }, plan))
    // Stars and clouds need not fill their nominal frame. Locate the
    // requested anchor on the original SDK shape before any tablet edit.
    const anchor = await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const { x, y, w, h } = editor.getShapePageBounds('shape:box' as Id)!
        return { x: x + 0.75 * w, y: y + h / 2 }
    })
    const check = async (moved: boolean, shifted = moved) => {
        const saved = await snapshot()
        const lines = saved.layers[0]!.lines
        expect(new Set(lines.map(l => l.key)).size).toBe(lines.length)
        expect(lines.filter(l => l.color === PenColor.MAGENTA)).toEqual(source)
        const paths = lines.filter(l => l.color === PenColor.BLUE)
        expect(paths).toHaveLength(1)
        // Apply the authored rotation and translations directly, without
        // using Weft's projection or binding code to predict the export.
        const point = (x: number, y: number) => expect.objectContaining({
            x: expect.closeTo(x / RM_SCALE, 1), y: expect.closeTo(y / RM_SCALE, 1),
        })
        const c = Math.cos(plan.rotation), s = Math.sin(plan.rotation)
        const base = -134 + (shifted ? plan.dx : 0)
        const rotated = (x: number, y: number) => point(base + c * x - s * y, 480 + s * x + c * y)
        expect(paths[0]!.points[0]).toEqual(rotated(0, 0))
        expect(paths[0]!.points).toContainEqual(rotated(128, plan.peak))
        expect(paths[0]!.points.at(-1)).toEqual(rotated(280, -20))
        const ends = [point(anchor.x, anchor.y), point(132, 195 + (moved ? plan.dy : 0))]
        const arrow = lines.filter(l => l.color === PenColor.RED)
        expect(arrow).toHaveLength(2)
        expect(arrow[0]!.points).toEqual(plan.reverse ? ends.reverse() : ends)
        expect(arrow[1]!.points).toHaveLength({ arrow: 3, triangle: 4, diamond: 5, dot: 15 }[plan.head])
        return saved
    }
    // Move the line in a separate save before the erase, or in the same
    // edit as the surviving endpoint while the other end is detached.
    const move = (note: boolean) => save(() => page.evaluate(({ p, note }) => {
        const editor = (window as unknown as { editor: Editor }).editor
        editor.run(() => {
            if (!note || !p.separate) {
                const line = editor.getCurrentPageShapes().find(s => s.type === 'line')!
                editor.updateShape({ id: line.id, type: 'line', x: line.x + p.dx })
            }
            if (note) editor.updateShape({ id: 'shape:note' as Id, type: 'note', y: 95 + p.dy })
        })
    }, { p: plan, note }))
    let first = await check(false)
    if (plan.separate) {
        await move(false)
        first = await check(false, true)
    }
    const { partial } = plan.wholeGlyph ? await erase(first, 'erase-glyphs', 1) : await erase(first, 'pierce-label')
    await expect(actions.locator('strong')).toHaveText(plan.label)
    await inkState(page)
    await move(true)
    const shifted = await check(true)
    const drawing = (s: typeof first) => s.layers[0]!.lines.filter(l => l.color === PenColor.GREEN || l.color === PenColor.BLACK)
    expect(drawing(partial).length).toBeGreaterThan(0)
    expect(drawing(partial).length).toBeLessThan(drawing(first).length)
    expect(drawing(shifted)).toEqual(drawing(partial))
    if (restore) {
        await button(page, 'Re-attach').click()
        await button(page, 'Apply replacement').click()
    } else await button(page, 'Keep as ink').click()
    await expect(actions).toHaveCount(0)
    const resolved = await check(true)
    if (restore) expect(drawing(resolved).map(l => l.points)).toEqual(drawing(first).map(l => l.points))
    else expect(resolved).toEqual(shifted)
    await close()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, recovery)
        await openNotebook(peer, 'Mixed')
        await expect(peer.getByTestId('detached-actions')).toHaveCount(0)
        await expect(peer.locator('.tl-shape[data-shape-type=geo]:visible')).toHaveCount(restore ? 1 : 0)
        expect(await snapshot(peer)).toEqual(resolved)
        await inkState(peer)
        const { links, spline } = await peer.evaluate(() => {
            const editor = (window as unknown as { editor: Editor }).editor
            const line = editor.getCurrentPageShapes().find(s => s.type === 'line')
            return {
                links: editor.getBindingsFromShape('shape:edge' as Id, 'arrow').map(b => [b.props.terminal, b.toId]).sort(),
                spline: line?.props.spline,
            }
        })
        expect(spline).toBe(plan.spline)
        const expected = [[plan.reverse ? 'start' : 'end', 'shape:note']]
        if (restore) expected.push([plan.reverse ? 'end' : 'start', 'shape:box'])
        expect(links).toEqual(expected.sort())
    } finally { await peer.close() }
})
