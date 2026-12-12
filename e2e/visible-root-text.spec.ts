import { expect, test } from '@playwright/test'
import type { Editor, TLShapeId } from 'tldraw'
import type { StudioController } from '../apps/web/src/lib/tldraw/controller'
import type { DeviceTextShape } from '../apps/web/src/lib/tldraw/DeviceTextShapeUtil'
import { useCloudMode } from './cloud-mode'
import { devicePut, deviceToken } from './device-blob'

useCloudMode()

test('fast toolbar typing edits the displayed native text record at the caret', async ({ page }) => {
    const { RmDocument, createRootText, insertText, writeBlocks, linearizeRootText } =
        await import('../packages/rm-format/src/index')
    const notebook = '22222222-2222-4222-a222-222222222222'
    const pageId = 'a0b1c2d3-0000-4000-a000-000000000099'
    const author = 'aaaaaaaa-0000-4000-a000-000000000001'
    const visibleAuthor = 'bbbbbbbb-0000-4000-a000-000000000002'
    const original = RmDocument.empty(author)
    createRootText(original, { width: 100 })
    insertText(original, null, 'Hidden', { authorUuid: author })
    const earlier = original.blocks.find((b) => b.type === 'rootText')!
    const originalBytes = writeBlocks([earlier])

    const visible = RmDocument.empty(author)
    createRootText(visible, { width: 200 })
    insertText(visible, null, 'Visible', { authorUuid: visibleAuthor })
    original.resolveAuthor(visibleAuthor)
    original.blocks.push(visible.blocks.find((b) => b.type === 'rootText')!)
    await devicePut(await deviceToken(), notebook, pageId, original.serialize())

    await page.goto(`/app/${notebook}/${pageId}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column.locator('svg')).toContainText('Visible')
    await page.clock.install()
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 100)))
    await page.getByTestId('tools.device-text').evaluate((button) => (button as HTMLElement).click())
    const input = column.locator('.ProseMirror')
    await expect(input).toBeFocused()
    await page.keyboard.type('!')
    await expect(input).toHaveText('Visible!')

    // A real move to document start must reach ProseMirror even just after focus.
    await page.keyboard.press('Home')
    await expect.poll(() => page.evaluate(() => {
        const editor = (window as Window & { __weftEditor: Editor }).__weftEditor
        return editor.getRichTextEditor()?.state.selection.$anchor.parentOffset
    })).toBe(0)
    await page.keyboard.press('End')
    await page.keyboard.press('ArrowLeft')
    await page.clock.runFor(125)
    await page.keyboard.type(' edit')
    await page.keyboard.press('Escape')
    await page.clock.resume()
    await expect(column.locator('svg')).toContainText('Visible edit!')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    await expect.poll(async () => {
        const response = await page.request.get(`/api/documents/${notebook}/pages/${pageId}/rm`)
        if (!response.ok()) return null
        const saved = RmDocument.parse(await response.body())
        return {
            text: linearizeRootText(saved.tree().rootText!).flatMap((p) => p.spans.map((s) => s.text)).join(''),
            earlier: writeBlocks([saved.blocks.find((b) => b.type === 'rootText')!]),
        }
    }).toEqual({ text: 'Visible edit!', earlier: originalBytes })
})

test('native text entry respects the SDK caret and select-all hints', async ({ page }) => {
    const { RmDocument, createRootText, insertText } = await import('../packages/rm-format/src/index')
    const notebook = '22222222-2222-4222-a222-222222222222'
    const pageId = 'a0b1c2d3-0000-4000-a000-000000000097'
    const author = 'aaaaaaaa-0000-4000-a000-000000000001'
    const document = RmDocument.empty(author)
    createRootText(document)
    insertText(document, null, 'Visible', { authorUuid: author })
    await devicePut(await deviceToken(), notebook, pageId, document.serialize())

    await page.goto(`/app/${notebook}/${pageId}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const toolbar = page.getByTestId('tools.device-text')
    const input = column.locator('.ProseMirror')
    await toolbar.click()
    const point = await input.locator('p').evaluate((paragraph) => {
        const caret = new Range()
        caret.setStart(paragraph.firstChild!, 2)
        caret.collapse(true)
        const rect = caret.getBoundingClientRect()
        return { x: rect.x, y: rect.y + rect.height / 2 }
    })
    await page.keyboard.press('Escape')
    await expect(column.locator('svg')).toContainText('Visible')

    await page.clock.install()
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 100)))
    for (const hint of ['place-caret', 'select-all-text'] as const) {
        await page.evaluate(({ hint, point }) => {
            const editor = (window as Window & { __weftEditor: Editor }).__weftEditor
            const shapeId = 'shape:device-text' as TLShapeId
            const config = editor.getTextOptions().tipTapConfig!
            const beforeCreate = config.onBeforeCreate
            // Emit during the input turn, once RichTextArea has subscribed to the SDK events.
            config.onBeforeCreate = (event) => {
                config.onBeforeCreate = beforeCreate
                if (hint === 'place-caret') editor.emit(hint, { shapeId, point })
                else editor.emit(hint, { shapeId })
                beforeCreate?.(event)
            }
            editor.setEditingShape(shapeId)
        }, { hint, point })
        const selection = () => input.evaluate(() => {
            const selection = getSelection()!
            return { offset: selection.anchorOffset, text: selection.toString() }
        })
        const expected = hint === 'place-caret' ? { offset: 2, text: '' } : { offset: 0, text: 'Visible' }
        await expect(input).toBeFocused()
        expect(await selection()).toEqual(expected)
        await page.clock.runFor(125)
        expect(await selection()).toEqual(expected)
        await page.keyboard.press('Escape')
        await expect(column.locator('svg')).toContainText('Visible')
    }
    await page.clock.resume()
})

test('typing into a native indented heading leaves its shadow style register untouched', async ({ page }) => {
    const { crdtIdKey, createRootText, deleteText, encodeStyleExtra, insertText, RmDocument } =
        await import('../packages/rm-format/src/index')
    const notebook = '22222222-2222-4222-a222-222222222222'
    const pageId = 'a0b1c2d3-0000-4000-a000-000000000098'
    const author = 'aaaaaaaa-0000-4000-a000-000000000001'
    const original = RmDocument.empty(author)
    createRootText(original)
    const opener = insertText(original, null, 'XTITLE', { authorUuid: author })
    deleteText(original, [opener], { authorUuid: author })
    const shadowKey = crdtIdKey(opener)
    const style = { value: 2, timestamp: opener, extra: encodeStyleExtra({ indent: 2 }) }
    original.rootTextBlock!.text.styles.set('0:0', style)
    original.rootTextBlock!.text.styles.set(shadowKey, style)
    await devicePut(await deviceToken(), notebook, pageId, original.serialize())

    await page.goto(`/app/${notebook}/${pageId}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await page.evaluate(() => {
        const editor = (window as unknown as {
            __weftEditor: { setEditingShape(id: string): void }
        }).__weftEditor
        editor.setEditingShape('shape:device-text')
    })
    await expect(column.locator('.ProseMirror h1')).toHaveText('TITLE')
    await page.keyboard.press('End')
    await page.keyboard.type(' edit')
    await page.keyboard.press('Escape')
    await expect(column.locator('svg')).toContainText('TITLE edit')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    const response = await page.request.get(`/api/documents/${notebook}/pages/${pageId}/rm`)
    expect(response.ok()).toBe(true)
    const saved = RmDocument.parse(await response.body())
    expect(saved.rootTextBlock!.text.styles.get(shadowKey)).toEqual(style)
})

test('leaving an untouched empty native column preserves its bytes', async ({ page }) => {
    const { RmDocument, createRootText } = await import('../packages/rm-format/src/index')
    const notebook = '22222222-2222-4222-a222-222222222222'
    const pageId = 'a0b1c2d3-0000-4000-a000-000000000095'
    const doc = RmDocument.empty(crypto.randomUUID())
    createRootText(doc)
    await devicePut(await deviceToken(), notebook, pageId, doc.serialize())
    await page.goto(`/app/${notebook}/${pageId}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.evaluate(() => {
        const { __weftEditor, __weftController } = window as unknown as {
            __weftEditor: Editor; __weftController: StudioController
        }
        const column = __weftEditor.getShape<DeviceTextShape>('shape:device-text' as TLShapeId)!
        return __weftController.commitDeviceText(column.props.richText)
    })
    const response = await page.request.get(`/api/documents/${notebook}/pages/${pageId}/rm`)
    expect(await response.body()).toEqual(Buffer.from(doc.serialize()))
})
