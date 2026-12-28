import { RmDocument } from '../packages/rm-format/src/index'
import { expect, type Page } from '@playwright/test'
import { button, createItem, createLibrary, test } from './notebook'
import { download, freshEditor, openEditor, profile, syncEditor, type Debug } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

async function state(page: Page) {
    return page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const shapes = editor.getCurrentPageShapesSorted()
        const group = shapes.find(s => s.type === 'group')
        return {
            frames: shapes.filter(s => s.type === 'frame').length,
            groups: shapes.filter(s => s.type === 'group').length,
            grouped: shapes.filter(s => s.parentId === group?.id).map(s => s.id).sort(),
            geos: shapes.filter(s => s.type === 'geo').map(s => s.id).sort(),
            tool: editor.getCurrentToolId(),
        }
    })
}

test('unsupported frames cannot wrap editable shapes, group and ungroup continue to sync', async ({ page, browser }) => {
    page.setDefaultTimeout(15_000)
    const name = 'Group and frame controls'
    const key = await createLibrary(page)
    await createItem(page, name)
    await openEditor(page, name)
    const point = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        editor.setCurrentTool('select')
        for (const x of [-140, 20]) editor.createShape({ type: 'geo', x, y: 140,
            props: { geo: 'rectangle', dash: 'solid', fill: 'solid', w: 75, h: 65 } })
        const shapes = editor.getCurrentPageShapesSorted().filter(s => s.type === 'geo')
        editor.select(shapes[0]!.id)
        const { x, y } = editor.pageToScreen({ x: -100, y: 170 })
        return { x, y }
    })
    const original = await state(page)
    expect(original).toMatchObject({ frames: 0, groups: 0, grouped: [], tool: 'select' })
    expect(original.geos).toHaveLength(2)
    await expect(page.getByTestId('tools.frame')).toHaveCount(0)
    for (const k of ['f', 'ControlOrMeta+Alt+g', 'ControlOrMeta+Alt+Shift+g']) {
        await page.keyboard.press(k)
        expect(await state(page)).toEqual(original)
    }
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+Alt+g')
    expect(await state(page)).toEqual(original)
    await page.mouse.click(point.x, point.y, { button: 'right' })
    await page.getByTestId('context-menu-sub.edit-button').hover()
    await expect(page.getByTestId('context-menu.group')).toBeVisible()
    for (const id of ['frame-selection', 'fit-frame-to-content', 'remove-frame']) {
        await expect(page.getByTestId('context-menu.' + id)).toHaveCount(0)
    }
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('context-menu')).toBeHidden()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+k')
    const input = page.getByTestId('command-palette.input')
    await input.fill('frame')
    await expect(page.getByTestId('command-palette').getByText(/^(frame|frame selection|remove frame|fit to content)$/i)).toHaveCount(0)
    await input.fill('group')
    await page.getByTestId('command-palette.item.group').click()
    await expect(input).toBeHidden()
    const grouped = { ...original, groups: 1, grouped: original.geos }
    await expect.poll(() => state(page)).toEqual(grouped)
    await page.keyboard.press('ControlOrMeta+Alt+/')
    await expect(page.getByTestId('kbd.toggle-group')).toBeVisible()
    for (const id of ['frame', 'toggle-frame', 'remove-frame']) {
        await expect(page.getByTestId('kbd.' + id)).toHaveCount(0)
    }
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('kbd.toggle-group')).toBeHidden()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+Shift+g')
    await expect.poll(() => state(page)).toEqual(original)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+g')
    await expect.poll(() => state(page)).toEqual(grouped)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => state(page)).toEqual(original)
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expect.poll(() => state(page)).toEqual(grouped)
    const marks = await download(page)
    expect(marks.length).toBeGreaterThan(1)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, name)).toBeVisible()
    await freshEditor(browser, key, name, async peer => {
        await expect.poll(() => state(peer)).toMatchObject({ ...grouped, tool: expect.any(String) })
        expect(await download(peer)).toEqual(marks)
        await peer.keyboard.press('ControlOrMeta+a')
        await peer.keyboard.press('ControlOrMeta+g')
        await expect.poll(() => state(peer)).toMatchObject({ ...original, tool: expect.any(String) })
    })
})

test('layer boundaries keep new lower marks below a group and disallow interleaving another layer', async ({ page, browser }) => {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    doc.createLayer('Between', { authorUuid })
    doc.createLayer('Upper', { authorUuid })
    const key = await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Layers.rm', buffer: Buffer.from(doc.serialize()), mimeType: 'application/octet-stream',
    })
    await openEditor(page, 'Layers')
    const draw = async (layer: string, x: number) => {
        await page.getByTestId('layers-toggle').click()
        await page.getByTestId('layer-row-' + layer).click()
        await page.evaluate(x => {
            const editor = (window as unknown as Debug).editor
            editor.markHistoryStoppingPoint()
            editor.createShape({ type: 'geo', x, y: 100, props: {
                dash: 'solid', fill: 'none', w: 50, h: 60,
            } })
        }, x)
        await download(page)
    }
    const stack = (p: Page) => p.evaluate(() => {
        const { editor } = window as unknown as Debug
        return editor.getCurrentPageShapesSorted().filter(s => s.type === 'geo')
            .map(s => Math.round(editor.getShapePageTransform(s).e))
    })
    const groupOuter = async () => {
        await page.evaluate(() => {
            const { editor } = window as unknown as Debug
            editor.select(...editor.getCurrentPageShapes().filter(s => s.type === 'geo' &&
                Math.abs(editor.getShapePageTransform(s).e) === 120).map(s => s.id))
            editor.focus()
        })
        await page.keyboard.press('ControlOrMeta+g')
    }
    await draw('Layer 1', -120)
    await draw('Upper', 120)
    await groupOuter()
    expect((await state(page)).groups).toBe(1)
    await draw('Layer 1', -40)
    expect(await stack(page)).toEqual([-40, -120, 120])
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => stack(page)).toEqual([-120, 120])
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expect.poll(() => stack(page)).toEqual([-40, -120, 120])
    const ink = await download(page)
    expect(ink).toHaveLength(3)
    expect(ink.map(s => Math.round(Math.min(...s.line.points.map(p => p.x)) * 144 / 226))).toEqual([-40, -120, 120])
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Layers')).toBeVisible()
    await freshEditor(browser, key, 'Layers', async second => {
        expect(await stack(second)).toEqual([-40, -120, 120])
        expect((await state(second)).groups).toBe(1)
        expect(await download(second)).toEqual(ink)
    })
    await openEditor(page, 'Layers')
    await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        editor.ungroupShapes(editor.getCurrentPageShapes().filter(s => s.type === 'group').map(s => s.id))
    })
    await draw('Between', 40)
    await groupOuter()
    expect((await state(page)).groups).toBe(0)
    expect(await stack(page)).toEqual([-40, -120, 40, 120])
    expect(await download(page)).toHaveLength(4)
})
