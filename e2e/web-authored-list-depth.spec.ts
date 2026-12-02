import { expect, test, type Page } from '@playwright/test'
import { useCloudMode } from './cloud-mode'
import { devicePut, deviceToken } from './device-blob'
import { RM_SCALE } from '../packages/rm-ink/src/pure'
import {
    crdtIdKey, createRootText, encodeStyleExtra, insertText, linearizeRootText,
    RmDocument, rootTextCharPositions,
} from '../packages/rm-format/src/index'

useCloudMode()
const notebook = '22222222-2222-4222-a222-222222222222'
const openEditor = async (page: Page) => {
    const prosemirror = page.locator('[data-shape-type="device-text"] .ProseMirror')
    await page.getByTestId('tools.device-text').click({ timeout: 6000 })
    await expect(prosemirror).toBeFocused()
    return prosemirror
}
const moveCaretToEnd = (page: Page) => page.evaluate(() => {
    // Reopen through the actual toolbar; place the caret without depending
    // on SVG hit testing. The actual depth changes are keyboard actions.
    const { __weftEditor } = window as unknown as {
        __weftEditor: { getRichTextEditor(): { commands: { focus(where: string): boolean } } }
    }
    __weftEditor.getRichTextEditor().commands.focus('end')
})
const readDepths = async (page: Page, pid: string) => {
    const response = await page.request.get(`/api/documents/${notebook}/pages/${pid}/rm`)
    if (!response.ok()) return null
    const source = RmDocument.parse(await response.body()).tree().rootText
    if (!source) return null
    return linearizeRootText(source).map((p) => ({
        text: p.spans.map((s) => s.text).join(''),
        depth: ({4:0,5:1,10:0,11:1} as Record<number, number>)[p.style] ?? p.indentLevel ?? null,
        style: p.style,
    }))
}
test('new web-authored lists can indent and then outdent after reopening', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000009'
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    await page.keyboard.type('- Parent')
    await page.keyboard.press('Enter')
    await page.keyboard.type('Child')
    await page.keyboard.press('Tab')
    await expect(editor.locator('ul ul p')).toHaveText('Child')
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'Parent', depth: 0 },
        { text: 'Child', depth: 1 },
    ])

    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    await openEditor(page)
    await moveCaretToEnd(page)
    await page.keyboard.press('Shift+Tab')
    await expect(editor.locator(':scope > ul > li > p')).toHaveText(['Parent', 'Child'])
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'Parent', depth: 0 },
        { text: 'Child', depth: 0 },
    ])
})

test('new web-authored bullet depth survives a third level', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000010'
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    await page.keyboard.type('- First')
    await page.keyboard.press('Enter')
    await page.keyboard.type('Second')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await page.keyboard.type('Third')
    await page.keyboard.press('Tab')
    await expect(editor.locator('ul ul ul p')).toHaveText('Third')
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'First', depth: 0 },
        { text: 'Second', depth: 1 },
        { text: 'Third', depth: 2 },
    ])

    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    await openEditor(page)
    await expect(editor.locator('ul ul ul p')).toHaveText('Third')
    await moveCaretToEnd(page)
    await page.keyboard.press('Shift+Tab')
    await expect(editor.locator('ul ul ul p')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'First', depth: 0 },
        { text: 'Second', depth: 1 },
        { text: 'Third', depth: 1 },
    ])
})

const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
const unknownStyleBytes = [0x21, 99, 0x34, 42, 0, 0, 0]
const seedList = async (pid: string, lines: { text: string; style: number; indent?: number; unknown?: boolean }[]) => {
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    const timestamp = insertText(doc, null, lines.map((line) => line.text).join('\n'), { authorUuid })
    const root = doc.rootTextBlock!.text
    const keys = ['0:0', ...rootTextCharPositions(root).filter((c) => c.offset === -1).map((c) => crdtIdKey(c.id))]
    expect(keys).toHaveLength(lines.length)
    lines.forEach(({ style, indent, unknown }, i) => {
        const extra = [...(encodeStyleExtra({ indent }) ?? []), ...(unknown ? unknownStyleBytes : [])]
        root.styles.set(keys[i]!, { value: style, timestamp, ...(extra.length ? { extra: Uint8Array.from(extra) } : {}) })
    })
    await devicePut(await deviceToken(), notebook, pid, doc.serialize())
}

const toggleList = async (page: Page, type: 'bulletList' | 'orderedList') => {
    await page.evaluate(() => {
        // Select the paragraph without depending on platform-specific Home/End.
        const { __weftEditor } = window as unknown as {
            __weftEditor: {
                getRichTextEditor(): {
                    state: { doc: { descendants(fn: (node: { isTextblock: boolean; textContent: string }, pos: number) => boolean): void } }
                    commands: { setTextSelection(range: { from: number; to: number }): boolean }
                }
            }
        }
        const te = __weftEditor.getRichTextEditor()
        te.state.doc.descendants((node, position) => {
            if (!node.isTextblock) return true
            te.commands.setTextSelection({ from: position + 1, to: position + node.textContent.length + 1 })
            return false
        })
    })
    // Invoke the toolbar button. The canvas can cover its click box for
    // this synthetic orphan fixture at the editor's default camera.
    await page.getByTestId(`rich-text.${type}`).dispatchEvent('click', {}, { timeout: 7000 })
}

test('removing a converted numbered list clears only its dormant native bullet depth', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000011'
    await seedList(pid, [{ text: 'Native bullet', style: 1, indent: 2, unknown: true }])
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    const readStyle = async () => {
        const response = await page.request.get(`/api/documents/${notebook}/pages/${pid}/rm`)
        const style = RmDocument.parse(await response.body()).tree().rootText!.styles.get('0:0')!
        return { value: style.value, extra: [...(style.extra ?? [])] }
    }
    await toggleList(page, 'orderedList')
    await expect(editor.locator('ol li p')).toHaveText('Native bullet')
    await page.keyboard.press('Escape')
    await expect.poll(readStyle).toEqual({
        value: 10, extra: [...encodeStyleExtra({ indent: 2 })!, ...unknownStyleBytes],
    })
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    await openEditor(page)
    await toggleList(page, 'orderedList')
    await expect(editor.locator(':scope > p')).toHaveText('Native bullet')
    await page.keyboard.press('Escape')
    await expect.poll(readStyle).toEqual({ value: 1, extra: unknownStyleBytes })
})

test('an orphan numbered item converted to a bullet uses the new editable depth', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000013'
    await seedList(pid, [{ text: 'Native numbered', style: 11 }])
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    const ordered = editor.locator('ol > li')
    await expect(ordered).toHaveAttribute('data-device-list-depth-offset', '1')
    await toggleList(page, 'bulletList')
    const bullet = editor.locator('ul > li')
    await expect(bullet).toHaveText('Native numbered')
    const layout = await bullet.evaluate((item) => ({
        glyph: JSON.parse(getComputedStyle(item, '::before').content) as string,
        textX: parseFloat(getComputedStyle(item).paddingLeft),
    }))
    expect(layout.glyph).toBe('•')
    expect(layout.textX / RM_SCALE).toBeCloseTo(52)
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toEqual([
        { text: 'Native numbered', style: 4, depth: 0 },
    ])
})

test('orphan and sparse bullets keep their stock x positions and markers through edit and reload', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000012'
    // Positions are column-local ink units from the stock disposable PDF,
    // normalized using its fiducials. This fixture uses fresh synthetic text.
    const rows = [
        { text: 'Orphan', style: 1, indent: 2, glyph: '-', textX: 148, markerX: 120 },
        { text: 'Child', style: 1, indent: 3, glyph: '•', textX: 196, markerX: 168 },
        { text: 'Sibling', style: 1, indent: 2, glyph: '-', textX: 148, markerX: 120 },
        { text: 'Root', style: 4, indent: undefined, glyph: '•', textX: 52, markerX: 24 },
        { text: 'Sparse', style: 1, indent: 2, glyph: '-', textX: 148, markerX: 120 },
        { text: 'Sparse child', style: 1, indent: 3, glyph: '•', textX: 196, markerX: 168 },
        { text: 'Deep', style: 1, indent: 4, glyph: '•', textX: 244, markerX: 216 },
    ]
    const expectLayout = (layout: { text: string; glyph: string; textX: number; markerX: number }[], edited = false) => {
        expect(layout).toHaveLength(rows.length)
        for (const [i, row] of rows.entries()) {
            const actual = layout[i]!
            const text = edited && i === rows.length - 1 ? row.text + ' edit' : row.text
            expect(actual.text, text).toBe(text)
            expect(actual.glyph, text).toBe(row.glyph)
            // Browser DOM measurements are subpixel CSS values; one ink unit
            // is less than one CSS pixel at the native paper scale.
            expect(Math.abs(actual.textX - row.textX), text + ' glyph origin').toBeLessThan(1)
            expect(Math.abs(actual.markerX - row.markerX), text + ' marker origin').toBeLessThan(1)
        }
    }
    const svgRows = page.locator('[data-shape-type="device-text"] svg g[text-rendering="geometricPrecision"] > g')
    const readStaticLayout = async () => {
        await expect(svgRows).toHaveCount(rows.length)
        return svgRows.evaluateAll((elements) => elements.map((element) => {
            const [marker, text] = element.querySelectorAll('text')
            return {
                text: text!.textContent!,
                glyph: marker!.textContent!,
                textX: Number(text!.getAttribute('x')!.split(' ')[0]),
                markerX: Number(marker!.getAttribute('x')),
            }
        }))
    }
    await seedList(pid, rows)
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    expectLayout(await readStaticLayout())

    const editor = await openEditor(page)
    await expect(editor.locator(':scope > ul > li > p')).toHaveText(['Orphan', 'Sibling', 'Root'])
    await expect(editor.locator(':scope > ul > li').first()).toHaveAttribute('data-device-list-depth-offset', '2')
    const editLayout = await editor.locator('li > p').evaluateAll((paragraphs, rmScale) => {
        const column = paragraphs[0]!.closest<HTMLElement>('.ProseMirror')!
        const frame = column.getBoundingClientRect()
        const zoom = frame.width / parseFloat(getComputedStyle(column).width)
        return paragraphs.map((paragraph) => {
            const li = paragraph.closest('li')!
            const marker = getComputedStyle(li, '::before')
            const firstChar = document.createRange()
            firstChar.setStart(paragraph.firstChild!, 0)
            firstChar.setEnd(paragraph.firstChild!, 1)
            return {
                text: paragraph.textContent!,
                glyph: JSON.parse(marker.content) as string,
                markerBaselineInset: parseFloat(marker.top) / rmScale,
                textX: (firstChar.getBoundingClientRect().left - frame.left) / zoom / rmScale,
                markerX: ((li.getBoundingClientRect().left - frame.left) / zoom + parseFloat(marker.left)) / rmScale,
            }
        })
    }, RM_SCALE)
    expectLayout(editLayout)
    for (const { markerBaselineInset } of editLayout) {
        expect(markerBaselineInset).toBeCloseTo(34, 3)
    }

    await moveCaretToEnd(page)
    await page.keyboard.type(' edit')
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject(rows.map((row, i) => ({
        text: i === rows.length - 1 ? row.text + ' edit' : row.text,
        depth: row.indent ?? 0,
    })))
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    expectLayout(await readStaticLayout(), true)
})

test('nesting under an orphan bullet respects its native depth', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000099'
    await seedList(pid, [
        { text: 'Orphan parent', style: 1, indent: 2 },
        { text: 'Nesting candidate', style: 4 },
    ])
    await page.goto('/app/' + notebook + '/' + pid)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    await expect(editor.locator(':scope > ul > li > p')).toHaveText(['Orphan parent', 'Nesting candidate'])
    await moveCaretToEnd(page)
    await page.keyboard.press('Tab')
    const nested = editor.locator('ul ul > li')
    await expect(nested).toHaveText('Nesting candidate')
    expect(await nested.evaluate((li) => getComputedStyle(li, '::before').content)).toBe('"•"')
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'Orphan parent', depth: 2 },
        { text: 'Nesting candidate', depth: 3 },
    ])

    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    await openEditor(page)
    await moveCaretToEnd(page)
    await page.keyboard.press('Shift+Tab')
    await expect(editor.locator(':scope > ul > li > p')).toHaveText(['Orphan parent', 'Nesting candidate'])
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'Orphan parent', depth: 2 },
        { text: 'Nesting candidate', depth: 2 },
    ])
})
