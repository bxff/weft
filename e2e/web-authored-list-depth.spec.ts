import { expect, test, type Page } from '@playwright/test'
import { useCloudMode } from './cloud-mode'
import { linearizeRootText, RmDocument } from '../packages/rm-format/src/index'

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
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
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
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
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
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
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
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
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
