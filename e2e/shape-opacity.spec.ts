import { expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { zip } from '../fixtures/archive'
import { createRootText, insertText, Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { pageText } from '../packages/sync-engine/src/page-text'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { button, createItem, createLibrary, test } from './notebook'
import { debugEditor, download, downloadProjection, freshEditor, openEditor, paperProPreview, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

async function warning(page: Page, visible: boolean) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    await expect(page.getByText('Download .rm (reMarkable)')).toBeVisible()
    const notice = page.getByRole('note').filter({ hasText: 'even at 0%' })
    if (visible) {
        await expect(notice).toBeVisible()
        await expect(page.getByRole('menuitem', { name: 'Download .rm (reMarkable)' }))
            .toHaveAccessibleDescription(/even at 0%/)
        // WebKit rounds the intersection of padded fractional boxes. Check
        // the text itself, including every wrapped line within the submenu.
        await expect.poll(() => notice.evaluate(el => {
            const range = document.createRange()
            range.selectNodeContents(el)
            const lines = Array.from(range.getClientRects())
            const menu = el.closest('[role=menu]')!.getBoundingClientRect()
            const box = el.getBoundingClientRect()
            return lines.length > 0 && el.scrollWidth <= el.clientWidth && lines.every(r =>
                r.left >= Math.max(box.left, menu.left, 0) && r.right <= Math.min(box.right, menu.right, innerWidth) &&
                r.top >= Math.max(box.top, menu.top, 0) && r.bottom <= Math.min(box.bottom, menu.bottom, innerHeight))
        })).toBe(true)
    } else await expect(notice).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(page.getByText('Download .rm (reMarkable)')).toBeHidden()
}

async function checkOpacityUnavailable(page: Page) {
    await page.keyboard.press('ControlOrMeta+k')
    const search = page.getByTestId('command-palette.input')
    await search.fill('color red')
    await expect(page.getByTestId('command-palette.item.style-color-red')).toBeVisible()
    await search.fill('opacity')
    await expect(page.getByTestId('command-palette').getByText('No results', { exact: true })).toBeVisible()
    await expect(page.locator('[data-testid^="command-palette.item.style-opacity"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(search).toBeHidden()
}

test('browser opacity survives edits and reload without recoloring, hiding or reissuing native marks', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Opacity')
    await openEditor(page, 'Opacity')
    const values = [0, 0.1, 0.25, 0.5, 0.75, 1, 0.613]
    const ids = await page.evaluate(count => {
        const editor = (window as unknown as Debug).editor
        for (let i = 0; i < count; i++) editor.createShape({
            type: 'geo', x: -280 + 80 * i, y: 130, props: {
                geo: 'rectangle', color: 'orange', fill: 'solid', dash: 'solid', w: 60, h: 60,
            },
        })
        return editor.getCurrentPageShapesSorted().map(s => String(s.id))
    }, values.length)
    expect(ids).toHaveLength(values.length)
    const state = (p: Page) => p.evaluate(ids => {
        const editor = (window as unknown as Debug).editor
        return ids.map(id => editor.getShape(id as ShapeId)?.opacity)
    }, ids)
    const before = await download(page)
    expect(before.length).toBeGreaterThan(ids.length)
    expect(before.every(({ argb }) => argb !== undefined && argb >>> 24 === 255)).toBe(true)
    await warning(page, false)
    await page.evaluate(id => { (window as unknown as Debug).editor.select(id as ShapeId) }, ids[0]!)
    await checkOpacityUnavailable(page)
    // Simulate a document from an older editor without exposing these controls.
    await page.evaluate(id => {
        const editor = (window as unknown as Debug).editor
        editor.select(id as ShapeId)
        editor.markHistoryStoppingPoint('Legacy opacity')
        editor.setOpacityForSelectedShapes(0.25)
    }, ids[0]!)
    expect((await state(page))[0]).toBe(0.25)
    await warning(page, true)
    await page.evaluate(({ ids, values }) => {
        const editor = (window as unknown as Debug).editor
        editor.selectNone().markHistoryStoppingPoint('Opacity')
        editor.updateShapes(ids.map((id, i) => ({ id: id as ShapeId, type: 'geo', opacity: values[i]! })))
    }, { ids, values })
    expect(await state(page)).toEqual(values)
    expect(await download(page)).toEqual(before)
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    expect(await state(page)).toEqual([0.25, 1, 1, 1, 1, 1, 1])
    await page.evaluate(() => { (window as unknown as Debug).editor.redo() })
    expect(await state(page)).toEqual(values)
    expect(await download(page)).toEqual(before)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Opacity')).toBeVisible()
    let moved: typeof before = []
    await freshEditor(browser, key, 'Opacity', async other => {
        expect(await state(other)).toEqual(values)
        await warning(other, true)
        expect(await download(other)).toEqual(before)
        await other.evaluate(ids => {
            const editor = (window as unknown as Debug).editor
            editor.updateShapes(ids.map(id => ({ id: id as ShapeId, type: 'geo', opacity: 1 })))
            editor.updateShape({ id: ids[0] as ShapeId, type: 'geo', opacity: 0, x: -252, y: 260, rotation: 0.4 })
        }, ids)
        await warning(other, true)
        moved = await download(other)
        expect(moved).not.toEqual(before)
        expect(moved.length).toEqual(before.length)
    })
    await freshEditor(browser, key, 'Opacity', async third => {
        expect(await state(third)).toEqual([0, 1, 1, 1, 1, 1, 1])
        expect(await download(third)).toEqual(moved)
        await warning(third, true)
        await third.evaluate(id => {
            const editor = (window as unknown as Debug).editor
            editor.select(id as ShapeId)
            editor.setOpacityForSelectedShapes(1)
        }, ids[0]!)
        await warning(third, false)
        expect(await download(third)).toEqual(moved)
    })
})

const crop = Uint8Array.of(17, 1, 36, 0, 0, 0, 0, 52, 0, 0, 0, 0, 68, 20, 0, 0, 0, 84, 30, 0, 0, 0)

function nativeBook(restricted = false) {
    const authorUuid = crypto.randomUUID(), id = crypto.randomUUID()
    const first = crypto.randomUUID(), second = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    createRootText(doc)
    insertText(doc, null, 'Native column', { authorUuid })
    applyOps(doc, { shapes: [] }, [{
        type: 'paste-ink', argb: 0x8012ab45,
        source: {
            kind: 'line', tool: Pen.HIGHLIGHTER_2, color: PenColor.HIGHLIGHT,
            thicknessScale: 1, startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
            points: [-300, -200, -100].map(x => ({ x, y: 430, width: 120, speed: 2, pressure: 150, direction: 0 })),
        },
    }, {
        type: 'insert-image', assetUuid, filename,
        vertices: [50, 270, 0, 0, 250, 270, 1, 0, 250, 470, 1, 1, 50, 470, 0, 1],
    }], { authorUuid })
    if (restricted) {
        const entry = doc.blocks.find(b => b.type === 'sceneImageInfo')!.images[0]!
        entry.flags = { ...entry.flags, value: crop }
    }
    return zip([
        [id + '.metadata', JSON.stringify({ type: 'DocumentType' })],
        [id + '.content', JSON.stringify({ formatVersion: 1, pages: [first, second] })],
        [id + '/' + first + '.rm', RmDocument.empty(authorUuid).serialize()],
        [id + '/' + second + '.rm', doc.serialize()],
        [id + '/' + second + '/' + filename, readFileSync('fixtures/test-photo.png')],
    ])
}

const nativeState = (page: Page) => page.evaluate(() => {
    const editor = (window as unknown as Debug).editor
    const shapes = editor.getCurrentPageShapes()
    const ink = shapes.find(s => s.type === 'draw' && s.meta.rmBrush)!
    const image = shapes.find(s => s.type === 'image')!
    const column = editor.getShape('shape:device-text' as ShapeId)!
    const painted = new Map(editor.getRenderingShapes().map(s => [s.id, s.opacity]))
    return {
        opacities: [ink.opacity, image.opacity, column.opacity],
        painted: [ink, image, column].map(s => painted.get(s.id)),
        x: editor.getShapePageTransform(ink).e, imageX: editor.getShapePageTransform(image).e,
        inkId: String(ink.id), imageId: String(image.id),
        preference: editor.getInstanceState().opacityForNextShape,
    }
})

function nativePlacement(bytes: Buffer) {
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    expect(pageText(doc)).toBe('Native column')
    const images = [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item] : [])
    expect(images).toHaveLength(1)
    return images[0]!
}

async function checkPhotoPreview(page: Page, restricted: boolean) {
    const { dialog, canvas } = await paperProPreview(page)
    const warning = dialog.getByText(/unsupported photo was omitted/)
    if (restricted) await expect(warning).toBeVisible()
    else await expect(warning).toHaveCount(0)
    const painted = await canvas.evaluate((el: HTMLCanvasElement) => {
        const ctx = el.getContext('2d')!
        const visible = (x: number, y: number, w: number, h: number) =>
            ctx.getImageData(el.width / 2 + x, y, w, h).data.some(value => value < 240)
        return {
            photo: visible(55, 275, 190, 190),
            highlighter: visible(-240, 426, 40, 8),
            column: visible(-el.width / 2, 0, el.width, 260),
        }
    })
    expect(painted).toEqual({ photo: !restricted, highlighter: true, column: true })
    await dialog.getByTestId('dialog.close').click()
    await expect(dialog).toBeHidden()
}

test('a drawing preference cannot fade a native highlighter, photo or root column across pages', async ({ page }) => {
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({ name: 'Layers.rmdoc', buffer: nativeBook(), mimeType: 'application/zip' })
    await openEditor(page, 'Layers')
    await checkOpacityUnavailable(page)
    await page.evaluate(() => { (window as unknown as Debug).editor.setOpacityForNextShapes(0.25) })
    await button(page, 'Next page').click()
    const column = page.locator('[data-shape-type=device-text]')
    await expect(column).toHaveText('Native column')
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    await debugEditor(page)
    const before = await nativeState(page)
    expect(before.opacities).toEqual([1, 1, 1])
    expect(before.preference).toBe(1)
    expect(before.painted).toEqual([1, 1, 1])
    const { bytes, strokes: saved } = await downloadProjection(page)
    const photo = nativePlacement(bytes)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.argb).toBe(0x8012ab45)
    await checkPhotoPreview(page, false)
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        editor.updateShapes(editor.getCurrentPageShapes().map(s => ({ id: s.id, type: s.type, opacity: 0 })))
    })
    expect(await nativeState(page)).toEqual(before)
    await warning(page, false)
    expect((await downloadProjection(page)).bytes).toEqual(bytes)
    const id = await page.evaluate(({ inkId, imageId, x, imageX }) => {
        const editor = (window as unknown as Debug).editor
        editor.markHistoryStoppingPoint('Move')
        editor.updateShapes([
            { id: inkId as ShapeId, type: 'draw', opacity: 0.5, x: x + 32 },
            { id: imageId as ShapeId, type: 'image', opacity: 0.5, x: imageX + 32 },
        ])
        editor.createShape({ type: 'geo', x: 0, y: 450, props: { w: 140, h: 80, dash: 'solid' } })
        return String(editor.getCurrentPageShapes().find(s => s.type === 'geo')!.id)
    }, before)
    const moved = await nativeState(page)
    expect(moved.opacities).toEqual([1, 1, 1])
    expect(moved.x).toBeCloseTo(before.x + 32)
    expect(moved.imageX).toBeCloseTo(before.imageX + 32)
    const opacity = () => page.evaluate(id => (window as unknown as Debug).editor.getShape(id as ShapeId)!.opacity, id)
    expect(await opacity()).toEqual(1)
    const { bytes: afterMove, strokes: shifted, resaved } = await downloadProjection(page)
    const movedPhoto = nativePlacement(afterMove)
    if (resaved) {
        // Stock rebuilds the XY rectangle in float32 on save. Check its
        // four positions separately from the exact UVs and triangle slots.
        const photo = nativePlacement(resaved)
        expect(photo.indices).toEqual(movedPhoto.indices)
        expect(photo.filename).toEqual(movedPhoto.filename)
        expect(photo.vertices).toHaveLength(16)
        for (let i = 0; i < 16; i += 4) {
            const a = photo.vertices, b = movedPhoto.vertices
            expect(Math.hypot(a[i]! - b[i]!, a[i + 1]! - b[i + 1]!)).toBeLessThanOrEqual(0.01)
            expect(a.slice(i + 2, i + 4)).toEqual(b.slice(i + 2, i + 4))
        }
    }
    expect(movedPhoto.filename).toBe(photo.filename)
    for (const [i, v] of photo.vertices.entries()) {
        expect(movedPhoto.vertices[i]).toBeCloseTo(v + (i % 4 ? 0 : 32 / RM_SCALE), 3)
    }
    const pen = shifted.find(s => s.line.tool === Pen.HIGHLIGHTER_2)!
    expect(pen.argb).toBe(saved[0]!.argb)
    expect(pen.line.points[0]!.x).toBeCloseTo(saved[0]!.line.points[0]!.x + 32 / RM_SCALE, 2)
    await page.evaluate(id => {
        const editor = (window as unknown as Debug).editor
        const other = editor.getCurrentPageShapes().filter(s => s.meta.rmBrush).map(s => s.id)
        editor.groupShapes([id as ShapeId, ...other])
        editor.markHistoryStoppingPoint('Mixed opacity')
        editor.setOpacityForSelectedShapes(0.5)
    }, id)
    expect((await nativeState(page)).opacities).toEqual([1, 1, 1])
    expect(await opacity()).toEqual(0.5)
    expect((await nativeState(page)).painted).toEqual([1, 1, 1])
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    expect(await opacity()).toEqual(1)
    expect((await nativeState(page)).painted).toEqual([1, 1, 1])
    await page.evaluate(() => { (window as unknown as Debug).editor.redo() })
    expect(await opacity()).toEqual(0.5)
    // A saved group with explicit opacity has different semantics from a
    // selection style. The SDK multiplies it into all children at paint time.
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const group = editor.getCurrentPageShapes().find(s => s.type === 'group')!
        editor.updateShape({ type: 'group', id: group.id, opacity: 0.25 })
    })
    expect((await nativeState(page)).painted).toEqual([0.25, 0.25, 1])
    await warning(page, true)
    await syncEditor(page)
    await page.reload()
    await expect(column).toHaveText('Native column')
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    await debugEditor(page)
    expect((await nativeState(page)).opacities).toEqual([1, 1, 1])
    expect(await opacity()).toEqual(0.5)
    const reopened = await nativeState(page)
    expect(reopened.painted).toEqual([0.25, 0.25, 1])
    expect(reopened.x).toBeCloseTo(moved.x, 2)
    expect(reopened.imageX).toBeCloseTo(moved.imageX, 2)
    const again = await downloadProjection(page)
    expect(nativePlacement(again.bytes).vertices).toEqual(movedPhoto.vertices)
    const restored = again.strokes.find(s => s.line.tool === Pen.HIGHLIGHTER_2)!
    expect(restored.argb).toBe(pen.argb)
    expect(restored.line.points).toEqual(pen.line.points)
})

test('a native registry crop never exposes the full photo to clipboard or export after reload', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Restricted.rmdoc', buffer: nativeBook(true), mimeType: 'application/zip',
    })
    const check = async (p: Page) => {
        if (!await p.locator('[data-shape-type=device-text]').count()) await button(p, 'Next page').click()
        await expect(p.getByRole('img', { name: 'Unsupported native photo' })).toBeVisible()
        await expect(p.locator('[data-shape-type=image] img')).toHaveCount(0)
        await debugEditor(p)
        await checkPhotoPreview(p, true)
        const info = await p.evaluate(() => {
            const editor = (window as unknown as Debug).editor
            const shape = editor.getCurrentPageShapes().find(s => s.type === 'image')!
            const content = editor.getContentFromCurrentPage([shape.id])
            return { locked: shape.isLocked, asset: shape.props.assetId, files: content?.assets.length }
        })
        expect(info).toEqual({ locked: true, asset: null, files: 0 })
        const { bytes, resaved } = await downloadProjection(p)
        for (const data of resaved ? [bytes, resaved] : [bytes]) {
            const doc = RmDocument.parse(data, { strictFraming: true })
            const entry = doc.blocks.find(b => b.type === 'sceneImageInfo')!.images[0]!
            expect(Array.from(entry.flags.value)).toEqual(Array.from(crop))
            expect(nativePlacement(data).vertices).toEqual([50, 270, 0, 0, 250, 270, 1, 0, 250, 470, 1, 1, 50, 470, 0, 1])
        }
    }
    await openEditor(page, 'Restricted')
    await check(page)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Restricted')).toBeVisible()
    await freshEditor(browser, key, 'Restricted', check)
})
