import { expect, test, type Page } from '@playwright/test'
import { useCloudMode } from './cloud-mode'
import { devicePut, deviceToken } from './device-blob'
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

test('removing a converted numbered list clears only its dormant native bullet depth', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000011'
    await seedList(pid, [{ text: 'Native bullet', style: 1, indent: 2, unknown: true }])
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    const toggleNumbered = async () => {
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
        await page.getByTestId('rich-text.orderedList').dispatchEvent('click', {}, { timeout: 7000 })
    }
    const readStyle = async () => {
        const response = await page.request.get(`/api/documents/${notebook}/pages/${pid}/rm`)
        const style = RmDocument.parse(await response.body()).tree().rootText!.styles.get('0:0')!
        return { value: style.value, extra: [...(style.extra ?? [])] }
    }
    await toggleNumbered()
    await expect(editor.locator('ol li p')).toHaveText('Native bullet')
    await page.keyboard.press('Escape')
    await expect.poll(readStyle).toEqual({
        value: 10, extra: [...encodeStyleExtra({ indent: 2 })!, ...unknownStyleBytes],
    })
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    await openEditor(page)
    await toggleNumbered()
    await expect(editor.locator(':scope > p')).toHaveText('Native bullet')
    await page.keyboard.press('Escape')
    await expect.poll(readStyle).toEqual({ value: 1, extra: unknownStyleBytes })
})

test('ordinary edits preserve imported orphan and sparse native depths', async ({ page }) => {
    const pid = '4321c2d3-0000-4000-a000-000000000012'
    await seedList(pid, [
        { text: 'Orphan', style: 1, indent: 2 },
        { text: 'Child', style: 1, indent: 3 },
        { text: 'Sibling', style: 1, indent: 2 },
        { text: 'Root', style: 4 },
    ])
    await page.goto(`/app/${notebook}/${pid}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
    const editor = await openEditor(page)
    await expect(editor.locator(':scope > ul > li > p')).toHaveText(['Orphan', 'Sibling', 'Root'])
    await expect(editor.locator('ul ul p')).toHaveText('Child')
    const orphan = editor.locator(':scope > ul > li').first()
    await expect(orphan.locator(':scope > p')).toHaveAttribute('data-device-list-depth-offset', '2')
    await moveCaretToEnd(page)
    await page.keyboard.type(' edit')
    await page.keyboard.press('Escape')
    await expect.poll(() => readDepths(page, pid)).toMatchObject([
        { text: 'Orphan', depth: 2 },
        { text: 'Child', depth: 3 },
        { text: 'Sibling', depth: 2 },
        { text: 'Root edit', depth: 0 },
    ])
})
