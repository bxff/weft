import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { addText, button, canvas, createItem, createLibrary, openNotebook, test } from './notebook'
import { tabletFixture } from './v3'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

async function nativePage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return RmDocument.parse(await readFile(await (await downloading).path()))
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

test('shorten a suffix, review a hole, re-attach once and then keep a later erase', async ({ page, baseURL }) => {
    await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!)
    await page.goto('/library')
    await createItem(page, 'Label')
    // A paired tablet can change the status text while this notebook is
    // opening. Wait for the manual exchange to finish in both directions.
    const exchange = async () => {
        const sync = button(page, 'Sync')
        await sync.click()
        await expect(sync).toBeEnabled({ timeout: 15_000 })
        await expect(page.getByRole('alert')).toHaveCount(0)
    }
    const open = async () => {
        await openNotebook(page, 'Label')
        await exchange()
    }
    const close = async () => {
        await exchange()
        await button(page, 'Close').click()
        await expect(button(page, 'Label')).toBeVisible()
    }
    const text = page.locator('.tl-shape[data-shape-type=text]:visible')
    const actions = page.getByTestId('detached-actions')
    const marks = async () => {
        const doc = await nativePage(page), authors = doc.authorTable()
        return [...doc.tree().walk()].flatMap(([id, item]) => item.kind === 'line'
            ? [[authors.get(id.part1), id.part2, item.points]] : [])
    }
    await open()
    await addText(page, 'PLANS')
    await close()
    await tablet('erase-suffix')
    await open()
    await expect(text).toHaveText('PLAN', { timeout: 15_000 })
    await expect(actions).toHaveCount(0)
    const full = await marks()
    await close()

    await tablet('pierce-label')
    await open()
    await expect(actions).toContainText('PLAN', { timeout: 15_000 })
    await expect(text).toHaveCount(0)
    const partial = await marks()
    expect(partial.length).toBe(full.length - 1)
    await button(page, 'Re-attach').click()
    const preview = page.getByRole('dialog', { name: 'Re-attach preview' })
    await expect(preview.getByLabel('Current ink')).toBeVisible()
    await expect(preview.getByLabel('Replacement')).toBeVisible()
    await button(page, 'Cancel').click()
    await expect(preview).toHaveCount(0)
    expect(await marks()).toEqual(partial)
    await button(page, 'Re-attach').click()
    await button(page, 'Apply replacement').click()
    await expect(actions).toHaveCount(0)
    await expect(text).toHaveText('PLAN')
    expect((await marks()).length).toBe(full.length)
    await close()

    await tablet('pierce-label')
    await open()
    await expect(actions).toContainText('PLAN', { timeout: 15_000 })
    const survivors = await marks()
    await button(page, 'Keep as ink').click()
    await expect(actions).toHaveCount(0)
    await close()
    await open()
    await expect(text).toHaveCount(0)
    await expect(actions).toHaveCount(0)
    expect(await marks()).toEqual(survivors)
})
