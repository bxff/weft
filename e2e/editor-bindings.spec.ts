import { expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { itemRefKey } from '../packages/sync-engine/src/types'
import { addText, button, canvas, createItem, createLibrary, openNotebook, test } from './notebook'
import { tabletFixture, type LabelErase } from './v3'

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

async function labelEditor(page: Page, origin: string, name: string) {
    await createLibrary(page)
    const tablet = await tabletFixture(page, origin)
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
    const snapshot = async () => {
        const bytes = await downloadPage(page)
        const doc = RmDocument.parse(bytes), refs = new RefResolver(doc), tree = doc.tree()
        const layers = doc.layers().map(({ nodeId, label, visible }) => ({
            id: refs.toLayerRef(nodeId), label, visible,
            lines: [...tree.walk(tree.get(nodeId)!)].flatMap(([id, mark]) => mark.kind === 'line'
                ? [{ key: itemRefKey(refs.toRef(id)!), points: mark.points }] : []),
        }))
        return { hash: createHash('sha256').update(bytes).digest('hex'), layers }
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
    return { open, close, text, actions, snapshot, erase }
}

test('shorten a suffix, review a hole, re-attach once and then keep a later erase', async ({ page, baseURL }) => {
    const { open, close, text, actions, snapshot, erase } = await labelEditor(page, baseURL!, 'Label')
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
