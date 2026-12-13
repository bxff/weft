import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { RmDocument } from '../packages/rm-format/src/index'
import { colorPagesPdf } from './pdf-fixture'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, unlock } from './notebook'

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
    await button(page, 'My files').click()
    await expect(button(page, 'Colors')).toHaveCount(0)
    await button(page, 'Inbox').click()
    await openNotebook(page, 'Colors')
    const paper = page.getByTestId('pdf-underlay')
    await expect(paper).toBeVisible()
    const first = await paper.getAttribute('src')
    await page.getByLabel('Page', { exact: true }).selectOption('1')
    await expect(paper).not.toHaveAttribute('src', first!)
    await expect(paper).toBeVisible()
    await button(page, 'Close').click()
    await button(page, 'Actions for Colors').click()
    const saved = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Download original PDF' }).click()
    expect(await readFile(await (await saved).path())).toEqual(pdf)
})

test('draw, undo, redo and download the current native page', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Drawing')
    await openNotebook(page, 'Drawing')
    const menu = page.getByTestId('main-menu.button')
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2
    await page.keyboard.press('d')
    await page.mouse.move(x, box.y + 220)
    await page.mouse.down()
    await page.mouse.move(x + 90, box.y + 280, { steps: 15 })
    await page.mouse.up()
    const stroke = page.locator('.tl-shape[data-shape-type=draw]')
    await expect(stroke).toHaveCount(1)
    for (const [label, count] of [['Undo', 0], ['Redo', 1]] as const) {
        await menu.click()
        await page.getByRole('menuitem', { name: 'Edit', exact: true }).hover()
        await page.getByRole('menuitem', { name: new RegExp('^' + label + '\\b') }).click()
        await expect(stroke).toHaveCount(count)
    }

    await menu.click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    const file = await downloading
    expect(file.suggestedFilename()).toMatch(/^[a-f0-9-]{36}\.rm$/)
    const bytes = await readFile(await file.path())
    expect(bytes.subarray(0, 43).toString('latin1')).toContain('reMarkable .lines file, version=6')
    const lines = RmDocument.parse(bytes).blocks.filter(b => b.type === 'sceneLineItem' && b.line && !b.deletedLength)
    expect(lines).toHaveLength(1)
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

test('restore creates a new revision and keeps the later edit in history', async ({ page }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Versions')
    await openNotebook(page, 'Versions')
    await addText(page, 'An edit to undo')
    await button(page, 'History').click()
    const versions = page.getByLabel('Page version', { exact: true })
    const text = page.locator('.tl-shape[data-shape-type=text]')
    await expect(versions).toBeVisible()
    await versions.selectOption({ label: 'Version 1' })
    await expect(button(page, 'Restore')).toBeVisible()
    await expect(text).toHaveCount(0)
    await button(page, 'Restore').click()
    await expect(button(page, 'History')).toBeVisible()
    await expect(text).toHaveCount(0)
    await addText(page, 'After restore')
    await button(page, 'Close').click()
    await expect(button(page, 'Versions')).toBeVisible()
    await page.reload()
    await unlock(page, key)
    await openNotebook(page, 'Versions')
    await expect(text).toContainText('After restore')
    await button(page, 'History').click()
    await expect(versions).toContainText('Restored from version 1')
    await versions.selectOption({ index: 2 })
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
        const pages = page.getByLabel('Page', { exact: true })
        await pages.selectOption('add')
        await expect(pages).toHaveValue('1')
        await expect(button(page, 'Sync')).toBeInViewport()
        await pages.selectOption('0')
        await expect(pages).toHaveValue('0')
        await page.getByTestId('main-menu.button').tap()
        await layers.tap()
        await expect(page.getByTestId('layer-eye-Layer 2')).toBeVisible()
    })
})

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
    await expect(page.locator('[data-shape-type=image]')).toHaveCount(1)
    await button(page, 'Close').click()
    await expect(button(page, 'Field notes')).toBeVisible()
    const other = await browser.newPage()
    await login(other)
    await unlock(other, key)
    await openNotebook(other, 'Field notes')
    await expect(other.locator('[data-shape-type=image]')).toHaveCount(1)
    await other.getByTestId('tools.device-text').click()
    await expect(other.locator('[data-shape-type="device-text"] .ProseMirror ul ul p')).toHaveText('Child')
    await other.close()
})
