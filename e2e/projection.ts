import { expect, type Browser, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { crdtIdKey, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { rasterizePaperProInk, readViewerInkArgb } from '../packages/rm-ink/src/paper-pro'
import { button, login, openNotebook, test, unlock } from './notebook'
import { saveThroughReader } from './page-resave'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
export type Debug = { editor: Editor }
export type ShapeId = ReturnType<Editor['getSelectedShapeIds']>[number]

export const profile = { serviceWorkers: 'block', viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1 } as const

export async function freshEditor(browser: Browser, key: string, name: string, check: (page: Page) => Promise<void>) {
    const page = await browser.newPage(profile)
    try {
        await login(page)
        await unlock(page, key)
        await openEditor(page, name)
        await check(page)
        // Closing a notebook seals its local journal. Closing this disposable
        // profile can cancel an in-flight upload, so finish the exchange first.
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, name)).toBeVisible()
    } finally {
        await page.close()
    }
}

export async function syncEditor(page: Page) {
    await button(page, 'Sync').click()
    await expect(button(page, 'Sync')).toBeEnabled({ timeout: 90_000 })
    await expect(page.getByRole('alert')).toHaveCount(0)
}

export async function debugEditor(page: Page) {
    if (!await page.evaluate(() => 'editor' in window)) {
        await page.keyboard.press('ControlOrMeta+k')
        await page.getByText('Toggle debug mode', { exact: true }).click()
    }
    await page.waitForFunction(() => 'editor' in window)
}

export async function openEditor(page: Page, name: string) {
    await openNotebook(page, name)
    await debugEditor(page)
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const v = editor.getViewportScreenBounds()
        editor.setCamera({ x: v.w / 2.5, y: 70, z: 1.25 }, { immediate: true })
    })
}

export async function paperProPreview(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    await page.getByRole('menuitem', { name: 'Paper Pro preview', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Paper Pro preview' })
    const canvas = dialog.getByRole('img', { name: 'Saved Paper Pro page' })
    await expect(canvas).toBeVisible()
    return { dialog, canvas }
}

export async function download(page: Page) {
    return (await downloadProjection(page)).strokes
}

export async function downloadProjection(page: Page, { privatePage = false } = {}) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    const bytes = await readFile(await (await downloading).path())
    // A stock-edited page can contain a device author UUID. Keep private
    // readbacks out of reports and any optional external reader.
    if (!privatePage) await test.info().attach('Generated native page', { body: bytes, contentType: 'application/octet-stream' })
    const read = (data: Uint8Array) => {
        const doc = RmDocument.parse(data, { strictFraming: true })
        const tags = new Map(doc.blocks.flatMap(block => block.type === 'sceneLineItem'
            ? [[crdtIdKey(block.itemId), readViewerInkArgb(block.extraValueData)] as const] : []))
        return [...doc.tree().walk()].flatMap(([id, line]) => {
            if (line.kind !== 'line') return []
            const argb = tags.get(crdtIdKey(id))
            return [{ id, line, ...(argb !== undefined && { argb }) }]
        })
    }
    const strokes = read(bytes)
    // Only generated pages go through the optional, external stock file reader.
    const resaved = !privatePage && process.env.WEFT_TEST_PAGE_READER ? saveThroughReader(bytes) : undefined
    if (resaved) expect(read(resaved)).toEqual(strokes)
    return { bytes, strokes, resaved }
}

/** An untouched Chromium crop and a raster of the separately downloaded page
 * at its camera. Sample page coordinates, never native geometry, for the SDK. */
export async function comparePaint(page: Page, strokes: Awaited<ReturnType<typeof download>>,
    box: { left: number; top: number; w: number; h: number }) {
    await page.mouse.move(20, 20)
    const { left, top, x, y, z } = await page.evaluate(async box => {
        const editor = (window as unknown as Debug).editor
        editor.selectNone()
        await document.fonts.ready
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        const { x, y } = editor.pageToScreen({ x: 0, y: 0 })
        const z = editor.getZoomLevel()
        return { left: Math.round(x + box.left * z), top: Math.round(y + box.top * z), x, y, z }
    }, box)
    const width = Math.round(box.w * z), height = Math.round(box.h * z)
    const png = await page.screenshot({ clip: { x: left, y: top, width, height } })
    await test.info().attach('Mounted editor', { body: png, contentType: 'image/png' })
    await test.info().attach('Editor crop camera', {
        body: JSON.stringify({ width, height, x: x - left, y: y - top, scale: z * RM_SCALE }), contentType: 'application/json',
    })
    const native = rasterizePaperProInk(strokes, { width, height, x: x - left, y: y - top, scale: z * RM_SCALE })
    const sdk = Buffer.from(await page.evaluate(async ({ pixels, width, height }) => {
        const blob = new Blob([Uint8Array.from(atob(pixels), c => c.charCodeAt(0))], { type: 'image/png' })
        const bitmap = await createImageBitmap(blob)
        if (bitmap.width !== width || bitmap.height !== height) throw Error('Camera clipped the comparison')
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        const data = ctx.getImageData(0, 0, width, height).data
        let binary = ''
        for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192))
        return btoa(binary)
    }, { pixels: png.toString('base64'), width, height }), 'base64')
    const offset = (px: number, py: number) => {
        const u = Math.floor(x - left + px * z), v = Math.floor(y - top + py * z)
        if (u < 0 || v < 0 || u >= width || v >= height) throw Error('Sample outside comparison')
        return 4 * (u + v * width)
    }
    return { sdk, native, offset, z, width, height }
}
