import { expect, type Page } from '@playwright/test'
import {
    RmDocument, createRootText, encodeStyleExtra, insertText, linearizeRootText, rootTextCharPositions, setParagraphStyle,
} from '../packages/rm-format/src/index'
import { listDepthForParagraph, nodeKindForParagraph } from '../apps/web/src/lib/tldraw/device-text-richtext'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { button, createItem, createLibrary, test } from './notebook'
import { downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug } from './projection'

test.use(profile)

const locator = '[data-shape-type=device-text] .ProseMirror'
const boxes = (page: Page) => page.locator(locator + ' li > label > input[type=checkbox]')
async function edit(page: Page) {
    await page.getByTestId('tools.device-text').click()
    const input = page.locator(locator)
    await expect(input).toBeFocused()
    return input
}

async function read(page: Page) {
    const { bytes, strokes, resaved } = await downloadProjection(page)
    expect(strokes).toHaveLength(0)
    if (resaved) {
        // The stock writer can express the same marker using a different
        // base code and packed property. Compare its effective rows and IDs.
        const column = (data: Uint8Array) => {
            const root = RmDocument.parse(data, { strictFraming: true }).rootTextBlock!.text
            return {
                origin: [root.posX, root.posY, root.width],
                rows: linearizeRootText(root).map(p => ({
                    start: p.startId, spans: p.spans, kind: nodeKindForParagraph(p), depth: listDepthForParagraph(p),
                })),
                live: rootTextCharPositions(root).filter(c => !c.deleted).map(c => c.id),
            }
        }
        expect(column(resaved)).toEqual(column(bytes))
    }
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    const resolver = new RefResolver(doc)
    const text = doc.rootTextBlock!.text
    const rows = linearizeRootText(text)
    return {
        styles: rows.map(p => p.style),
        lines: rows.map(p => p.spans.map(s => s.text).join('')),
        spans: rows.map(p => p.spans),
        depths: rows.map(p => p.indentLevel),
        sizes: rows.map(p => p.sizeCode),
        ids: rootTextCharPositions(text).filter(c => !c.deleted).map(c => {
            const ref = resolver.toRef(c.id)
            if (!ref) throw Error('Unknown character author')
            return ref
        }),
    }
}

async function finish(page: Page) {
    await page.keyboard.press('Escape')
    await expect(page.locator(locator)).toHaveCount(0)
    await syncEditor(page)
    await expect(page.getByTestId('device-text-conflict')).toHaveCount(0)
    return read(page)
}

test('selected paragraphs become native tasks without losing an empty row, marks or line breaks', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Tasks')
    await openEditor(page, 'Tasks')
    const text = await edit(page)
    await page.keyboard.press('ControlOrMeta+b')
    await page.keyboard.type('Alpha')
    await page.keyboard.press('ControlOrMeta+b')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.press('ControlOrMeta+i')
    await page.keyboard.insertText('Beta Ω')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+Shift+9')
    await expect(boxes(page)).toHaveCount(3, { timeout: 8_000 })
    await expect(text.locator('p')).toHaveText(['Alpha', '', 'Beta Ω'])
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(text.locator('li[data-checked=true]')).toHaveCount(3, { timeout: 6_000 })
    await boxes(page).nth(1).click()
    await expect(boxes(page).nth(1)).not.toBeChecked()
    const initial = await finish(page)
    expect(initial.lines).toEqual(['Alpha', '', 'Beta Ω'])
    expect(initial.styles).toEqual([7, 6, 7])
    expect(initial.spans).toEqual([
        [{ text: 'Alpha', bold: true, italic: false }], [], [{ text: 'Beta Ω', bold: false, italic: true }],
    ])
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Tasks', async other => {
        const input = await edit(other)
        await expect(input.locator('li[data-checked=true]')).toHaveCount(2)
        await other.keyboard.press('ControlOrMeta+a')
        await other.getByTestId('rich-text.taskList').click({ timeout: 6_000 })
        await expect(boxes(other)).toHaveCount(0)
        const unlisted = await finish(other)
        expect(unlisted).toEqual({ ...initial, styles: [1, 1, 1] })
        await other.evaluate(() => { (window as unknown as Debug).editor.undo() })
        await syncEditor(other)
        expect(await read(other)).toEqual(initial)
        await other.evaluate(() => { (window as unknown as Debug).editor.redo() })
        await syncEditor(other)
        expect(await read(other)).toEqual(unlisted)
    })
})

test('task toolbar, checked shortcut and third-level items survive a fresh profile', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Indent')
    await openEditor(page, 'Indent')
    const input = await edit(page)
    await page.keyboard.type('Parent')
    await page.keyboard.press('ControlOrMeta+a')
    await page.getByTestId('rich-text.taskList').click({ timeout: 6_000 })
    await expect(boxes(page)).toHaveCount(1, { timeout: 3000 })
    await expect(input).toBeFocused()
    await page.keyboard.press('ArrowRight')
    // Browser selectionchange reaches ProseMirror after the key event.
    await expect.poll(() => page.evaluate(() => {
        const e = (window as unknown as Debug).editor.getRichTextEditor()
        return e?.state.selection.empty && e.state.selection.$head.parentOffset
    }), { timeout: 5_000 }).toBe('Parent'.length)
    await page.keyboard.press('Enter')
    await page.keyboard.type('Child')
    await page.keyboard.press('Tab')
    await expect(input.locator('ul ul p')).toHaveText('Child', { timeout: 6_000 })
    await page.keyboard.press('Enter')
    await page.keyboard.type('Sibling')
    await page.keyboard.press('Tab')
    await expect(input.locator('ul ul ul p')).toHaveText('Sibling')
    await expect(input.locator('ul ul p')).toHaveText(['Child', 'Sibling'])
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(boxes(page).nth(2)).toBeChecked()
    const saved = await finish(page)
    expect(saved.lines).toEqual(['Parent', 'Child', 'Sibling'])
    expect(saved.styles).toEqual([6, 8, 9])
    expect(saved.depths).toEqual([undefined, undefined, 0x112])
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Indent', async other => {
        const text = await edit(other)
        await expect(text.locator('ul ul p')).toHaveText(['Child', 'Sibling'])
        await expect(boxes(other).nth(2)).toBeChecked()
        await other.keyboard.press('Shift+Tab')
        await expect(text.locator('ul ul ul')).toHaveCount(0)
        await expect(text.locator('ul ul p')).toHaveText(['Child', 'Sibling'])
        expect(await finish(other)).toEqual({ ...saved, depths: [undefined, undefined, undefined] })
    })
})

async function openRows(page: Page, styles: number[], depths: (number | undefined)[] = [], sizes: (number | undefined)[] = []) {
    const key = await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc, { width: 936 })
    const lines = styles.map((_, i) => 'Row ' + (i + 1))
    insertText(doc, null, lines.join('\n'), { authorUuid })
    linearizeRootText(doc.rootTextBlock!.text).forEach((p, i) => {
        setParagraphStyle(doc, p.startId, styles[i]!, {
            authorUuid, indent: depths[i] ?? null, ...(sizes[i] && { extra: encodeStyleExtra({ size: sizes[i] }) }),
        })
    })
    const buffer = Buffer.from(doc.serialize())
    await page.getByLabel('Import files').setInputFiles({ name: 'Structures.rm', mimeType: 'application/octet-stream', buffer })
    await openEditor(page, 'Structures')
    return { lines, key, buffer }
}

async function importRows(page: Page, styles: number[], depths: (number | undefined)[] = [], sizes: (number | undefined)[] = []) {
    const { lines } = await openRows(page, styles, depths, sizes)
    return { lines, start: await read(page) }
}

test('preserve imported styles until Keep headings, then survive native save, Undo, Redo and a fresh client', async ({ page, browser }) => {
    const styles = [2, 3, 7, 10, 7, 2, 1]
    const depths = [0, 0, 2, 1, 2, 1, undefined]
    const sizes = [1, 2, 1, 2, 3, undefined, 1]
    const { key, buffer, lines } = await openRows(page, styles, depths, sizes)
    const action = page.getByRole('button', { name: 'Keep headings' })
    const inspect = (bytes: Uint8Array) => {
        const doc = RmDocument.parse(bytes, { strictFraming: true })
        const root = doc.rootTextBlock!.text
        const refs = new RefResolver(doc)
        return {
            rows: linearizeRootText(root).map(p => [p.style, p.sizeCode, p.indentLevel, p.spans]),
            // Library import can renumber author slots. Identity is UUID plus clock.
            ids: rootTextCharPositions(root).map(c => {
                const id = refs.toRef(c.id)
                if (!id) throw Error('Unknown character author')
                return id
            }),
        }
    }
    const before = inspect(buffer)
    await expect(action).toBeVisible()
    const raw = await downloadProjection(page)
    expect(inspect(raw.bytes)).toEqual(before)
    if (raw.resaved) {
        // This is the stock rewrite the notice promises to prevent.
        expect(inspect(raw.resaved).rows.slice(0, 4).map(r => r.slice(0, 3))).toEqual([
            [2, undefined, 0], [3, undefined, 0], [2, undefined, 2], [3, undefined, 1],
        ])
    }
    await action.click()
    await expect(action).toHaveCount(0)
    await syncEditor(page)
    const repaired = await read(page)
    expect(repaired).toMatchObject({
        lines, styles: [2, 3, 2, 3, 7, 2, 1],
        depths: [undefined, undefined, undefined, undefined, 2, 1, undefined],
        sizes: [undefined, undefined, undefined, undefined, 3, undefined, 1],
    })
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await expect(action).toBeVisible()
    await syncEditor(page)
    expect(inspect((await downloadProjection(page)).bytes)).toEqual(before)
    await page.evaluate(() => { (window as unknown as Debug).editor.redo() })
    await expect(action).toHaveCount(0)
    await syncEditor(page)
    expect(await read(page)).toEqual(repaired)
    await freshEditor(browser, key, 'Structures', async other => {
        await expect(other.getByRole('button', { name: 'Keep headings' })).toHaveCount(0)
        expect(await read(other)).toEqual(repaired)
    })
})

test('mixed native parents, skipped levels, explicit zero and numbering keep their positions and IDs', async ({ page }) => {
    const styles = [4, 9, 11, 5, 8, 10, 11, 10, 7, 11, 7, 1]
    const depths = styles.map((_, i) => i === 10 ? 0 : i === 11 ? 3 : undefined)
    const { lines, start } = await importRows(page, styles, depths)
    expect(start).toMatchObject({ styles, lines, depths })
    const input = await edit(page)
    await expect(input.locator('p')).toHaveText(lines)
    const layout = await page.evaluate(({ locator, scale }) => {
        const editor = (window as unknown as Debug).editor
        const root = document.querySelector(locator)!
        const origin = root.getBoundingClientRect().left
        const x = (node: Element) => Math.round((node.getBoundingClientRect().left - origin) / (editor.getZoomLevel() * scale))
        return {
            text: Array.from(root.querySelectorAll('p'), x),
            box: Array.from(root.querySelectorAll('li > label'), x),
            marker: Array.from(root.querySelectorAll('li'), el => el.getAttribute('data-weft-marker')),
        }
    }, { locator, scale: RM_SCALE })
    expect(layout).toEqual({
        text: [52, 100, 100, 100, 100, 52, 100, 52, 52, 100, 52, 196],
        box: [59, 59, 11],
        marker: ['•', '', 'a.', '◦', '', '1.', 'a.', '2.', '', 'a.', '•', '•'],
    })
    await boxes(page).first().click()
    await expect(boxes(page).first()).not.toBeChecked()
    styles[1] = 8
    expect(await finish(page)).toEqual({ ...start, styles })
})

async function selectRows(page: Page, first: number, last: number) {
    await page.evaluate(({ first, last }) => {
        const e = (window as unknown as Debug).editor.getRichTextEditor()!
        const rows: { from: number; to: number }[] = []
        e.state.doc.descendants((n, pos) => {
            if (n.isTextblock) rows.push({ from: pos + 1, to: pos + 1 + n.content.size })
        })
        e.commands.setTextSelection({ from: rows[first]!.from, to: rows[last]!.to })
    }, { first, last })
}

test('a partial selection across headings and list families changes only its selected rows', async ({ page }) => {
    const { start, lines } = await importRows(page, [1, 2, 1, 4, 5, 10, 1])
    const input = await edit(page)
    await selectRows(page, 1, 5)
    await page.keyboard.press('ControlOrMeta+Shift+9')
    await expect(boxes(page)).toHaveCount(5, { timeout: 4_000 })
    await expect(input.locator('p')).toHaveText(lines)
    await selectRows(page, 0, 2)
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(input.locator('li[data-checked=true]')).toHaveCount(2, { timeout: 5_000 })
    const checked = await finish(page)
    expect(checked).toEqual({ ...start, styles: [1, 7, 7, 6, 8, 6, 1] })
    await edit(page)
    await selectRows(page, 2, 4)
    await page.keyboard.press('ControlOrMeta+Shift+7')
    await expect(input.locator('ol li')).toHaveCount(3, { timeout: 4_000 })
    expect(await finish(page)).toEqual({ ...start, styles: [1, 7, 10, 10, 11, 6, 1] })
})

test('outdent and restyle without reviving stale properties, then undo to the exact original styles', async ({ page }) => {
    const { start } = await importRows(page, [9, 9, 10, 7], [undefined, 1, 0, 2], [undefined, 3])
    await edit(page)
    await selectRows(page, 0, 0)
    await page.keyboard.press('Shift+Tab')
    await selectRows(page, 1, 1)
    await page.getByTestId('rich-text.heading2').click()
    await selectRows(page, 2, 2)
    await page.keyboard.press('ControlOrMeta+Shift+7')
    await selectRows(page, 3, 3)
    await page.keyboard.press('ControlOrMeta+Shift+8')
    const final = await finish(page)
    expect(final).toEqual({ ...start, styles: [7, 1, 10, 1], depths: Array(4).fill(undefined), sizes: Array(4).fill(undefined) })
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await syncEditor(page)
    expect(await read(page)).toEqual(start)
    await page.evaluate(() => { (window as unknown as Debug).editor.redo() })
    await syncEditor(page)
    expect(await read(page)).toEqual(final)
})

test('mixed outdents and task keys belong to the nearest list item', async ({ page }) => {
    const { start } = await importRows(page, [4, 9, 4, 6, 11, 6, 10, 5, 10])
    const input = await edit(page)
    await selectRows(page, 4, 4)
    await expect(page.getByTestId('rich-text.taskList')).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByTestId('rich-text.orderedList')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(input.locator('li[data-checked=true]')).toHaveCount(1)
    for (const i of [1, 4, 7]) {
        await selectRows(page, i, i)
        await page.keyboard.press('Shift+Tab')
    }
    expect(await finish(page)).toEqual({ ...start, styles: [4, 7, 4, 6, 10, 6, 10, 4, 10] })
})

async function pasteColumn(page: Page, html: string, plain: string) {
    await page.locator(locator).evaluate((node, { html, plain }) => {
        const data = new DataTransfer()
        data.setData('text/html', html)
        data.setData('text/plain', plain)
        const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
        // Firefox creates a separate, empty transfer for synthetic clipboard events.
        if (event.clipboardData?.getData('text/html') !== html) {
            Object.defineProperty(event, 'clipboardData', { value: data })
        }
        node.dispatchEvent(event)
    }, { html, plain })
}

test('a pasted multi-paragraph task exposes independent markers and preserves a heading', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Blocks')
    await openEditor(page, 'Blocks')
    const input = await edit(page)
    await pasteColumn(page, '<ul data-type="taskList"><li data-type="taskItem" data-checked="true">' +
        '<p>Alpha</p><p>Beta</p><h2>Header</h2></li></ul>', 'Alpha\nBeta\nHeader')
    await expect(boxes(page)).toHaveCount(2, { timeout: 6_000 })
    await expect(input.locator('h2')).toHaveText('Header', { timeout: 6_000 })
    await selectRows(page, 1, 1)
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(boxes(page).first()).toBeChecked()
    await expect(boxes(page).nth(1)).not.toBeChecked()
    expect(await finish(page)).toMatchObject({
        lines: ['Alpha', 'Beta', 'Header'], styles: [7, 6, 1], sizes: [undefined, undefined, 3],
    })
})

test('pointing at a saved checkbox changes only that item and is undoable without opening the editor', async ({ page }) => {
    const { start } = await importRows(page, [4, 8, 6, 9, 1])
    await page.keyboard.press('v')
    const target = page.locator('[data-shape-type=device-text] svg[viewBox="0 0 64 64"]').first()
    await expect(target).toBeVisible()
    const box = (await target.boundingBox())!
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    await page.mouse.click(x + box.width, y)
    expect(await read(page)).toEqual(start)
    await page.mouse.click(x, y)
    await expect(page.locator(locator)).toHaveCount(0)
    await syncEditor(page)
    expect(await read(page)).toEqual({ ...start, styles: [4, 9, 6, 9, 1] })
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await syncEditor(page)
    expect(await read(page)).toEqual(start)
})

test('first formatted input keeps pending marks through row changes, undo and redo', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Start')
    await openEditor(page, 'Start')
    const input = await edit(page)
    await page.keyboard.type('A')
    await page.keyboard.press('ControlOrMeta+b')
    await page.keyboard.press('ControlOrMeta+Shift+9')
    await expect(boxes(page)).toHaveCount(1)
    await page.keyboard.type('B')
    await page.keyboard.press('ControlOrMeta+b')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(boxes(page)).toBeChecked()
    await page.keyboard.type('C')
    await page.keyboard.press('ControlOrMeta+i')
    await page.keyboard.press('Tab')
    await page.keyboard.type('D')
    await expect(input.locator('p')).toHaveText('ABCD')
    const saved = await finish(page)
    expect(saved.styles).toEqual([9])
    expect(saved.spans).toEqual([[
        { text: 'A', bold: false, italic: false }, { text: 'B', bold: true, italic: false },
        { text: 'C', bold: false, italic: false }, { text: 'D', bold: false, italic: true },
    ]])
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await syncEditor(page)
    await expect(page.getByTestId('device-text-conflict')).toHaveCount(0)
    expect(await read(page)).toMatchObject({ styles: [1], lines: [''], spans: [[]], ids: [] })
    await page.evaluate(() => { (window as unknown as Debug).editor.redo() })
    await syncEditor(page)
    await expect(page.getByTestId('device-text-conflict')).toHaveCount(0)
    const redone = await read(page)
    expect(redone).toEqual({ ...saved, ids: redone.ids })
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Start', async other => {
        expect(await read(other)).toEqual(redone)
    })
})

test('stock list flags and decimal, alphabetic and Roman counters survive edits without replacing characters', async ({ page }) => {
    const levels = [32, 32, 33, 33, 34, 34, 35, 35, 36, 36, 37, 37, 36, 34, 33, 32, 32, 33, 34]
    const markers = ['1.', '2.', 'a.', 'b.', 'i.', 'ii.', '1.', '2.', 'a.', 'b.', 'i.', 'ii.', 'c.', 'iii.',
        'c.', '3.', '4.', 'a.', 'i.']
    const depths = [0x111, 0x11, 0x12, 0x113, 0x114, ...levels, 15]
    const styles = [9, 8, 8, 9, 9, ...levels.map(code => code === 32 ? 10 : 11), 5]
    const { start, lines } = await importRows(page, styles, depths)
    const input = await edit(page)
    await expect(input.locator('p')).toHaveText(lines)
    await expect(boxes(page)).toHaveCount(5)
    expect(await input.locator('ol > li').evaluateAll(items => items.map(i => i.getAttribute('data-weft-marker'))))
        .toEqual(markers)
    await selectRows(page, 2, 2)
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(boxes(page).nth(2)).toBeChecked()
    await selectRows(page, lines.length - 1, lines.length - 1)
    await page.keyboard.press('Tab')
    depths[2] = 0x112
    styles[2] = 9
    expect(await finish(page)).toEqual({ ...start, depths, styles })
    await edit(page)
    await selectRows(page, 2, 2)
    await page.keyboard.press('ControlOrMeta+Shift+7')
    depths[2] = 0x22
    styles[2] = 11
    expect(await finish(page)).toEqual({ ...start, depths, styles })
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await syncEditor(page)
    depths[2] = 0x112
    styles[2] = 9
    expect(await read(page)).toEqual({ ...start, depths, styles })
})

test('legacy medium and size 2 have the same active H3 action after stock resave', async ({ page }) => {
    const { start } = await importRows(page, [3, 3, 1, 3], [undefined, undefined, undefined, 0], [undefined, 2, 2])
    const input = await edit(page)
    await expect(input.locator('h3')).toHaveText(['Row 1', 'Row 2', 'Row 3'])
    await expect(input.locator('li p')).toHaveText('Row 4')
    const button = page.getByTestId('rich-text.heading3')
    for (let i = 0; i < 3; i++) {
        await selectRows(page, i, i)
        await expect(button).toHaveAttribute('aria-pressed', 'true')
        await button.click()
        await expect(input.locator('h3')).toHaveCount(2 - i)
    }
    expect(await finish(page)).toEqual({ ...start, styles: [1, 1, 1, 3], sizes: Array(4).fill(undefined) })
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await syncEditor(page)
    expect(await read(page)).toEqual(start)
})

test('an out-of-range pasted hierarchy cannot replace selected text or block the next edit', async ({ page }) => {
    const { start } = await importRows(page, [1, 1])
    const input = await edit(page)
    await selectRows(page, 0, 0)
    const overflow = '<ul><li><p>A</p>'.repeat(17) + '</li></ul>'.repeat(17)
    await pasteColumn(page, overflow, 'A'.repeat(17))
    await expect(input.locator('p')).toHaveText(start.lines)
    await expect(input.locator('li')).toHaveCount(0)
    await selectRows(page, 1, 1)
    await page.keyboard.press('ControlOrMeta+Shift+9')
    await expect(boxes(page)).toHaveCount(1)
    expect(await finish(page)).toEqual({ ...start, styles: [1, 6] })
})
