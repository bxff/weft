import { createHash } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { rasterizePaperProInk } from '../packages/rm-ink/src/paper-pro'
import { createItem, createLibrary, test } from './notebook'
import { onePagePdf } from './pdf-fixture'
import { downloadProjection, freshEditor, openEditor, paperProPreview, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

async function compare(page: Page) {
    const { dialog, canvas } = await paperProPreview(page)
    await expect(dialog.getByRole('status')).toContainText('Local model')
    const { width, height, digest, fit } = await canvas.evaluate(async (el: HTMLCanvasElement) => {
        const { width, height, clientWidth: fit } = el
        const rgba = el.getContext('2d')!.getImageData(0, 0, width, height).data
        return { width, height, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', rgba))], fit }
    })
    expect(width).toBeGreaterThanOrEqual(1872)
    expect(height).toBe(2954)
    expect(fit).toBeGreaterThan(200)
    expect(fit).toBeLessThan(width)
    await dialog.getByRole('button', { name: 'Actual pixels' }).click()
    await expect.poll(() => canvas.evaluate(el => el.clientWidth)).toBe(width)
    await dialog.getByRole('button', { name: 'Fit width' }).click()
    await expect.poll(() => canvas.evaluate(el => el.clientWidth)).toBe(fit)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    const { bytes, strokes } = await downloadProjection(page)
    const model = rasterizePaperProInk(strokes, { width, height, x: width / 2, y: 0, scale: 1 })
    expect(digest).toEqual([...createHash('sha256').update(model).digest()])
    return { bytes, digest, count: strokes.length }
}

test('saved Paper Pro preview follows edits, including fully faded shapes, through download and reopen', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Proof')
    await openEditor(page, 'Proof')
    expect((await compare(page)).count).toBe(0)
    const id = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        editor.createShape({ type: 'geo', x: -120, y: 84, opacity: 0, props: {
            geo: 'rectangle', w: 164, h: 87, fill: 'solid', color: 'red', dash: 'solid',
        } })
        return String(editor.getCurrentPageShapes()[0]!.id)
    })
    const first = await compare(page)
    expect(first.count).toBeGreaterThan(0)
    await page.evaluate(id => {
        const { editor } = window as unknown as Debug
        const shape = editor.getShape(id as ShapeId)!
        if (shape.opacity !== 0) throw Error('Preview changed opacity')
        editor.updateShape({ id: shape.id, type: 'geo', rotation: 0.22, x: -95 })
        editor.createShape({ type: 'geo', x: -30, y: 110, props: {
            geo: 'ellipse', w: 145, h: 82, fill: 'pattern', color: 'blue', dash: 'dotted',
        } })
    }, id)
    const edited = await compare(page)
    expect(edited.digest).not.toEqual(first.digest)
    await syncEditor(page)
    await freshEditor(browser, key, 'Proof', async other => {
        const reopened = await compare(other)
        expect(reopened.bytes).toEqual(edited.bytes)
        expect(reopened.digest).toEqual(edited.digest)
    })
})

test('preview preserves a PDF underlay and bounds long pages without clipping later ink', async ({ page }) => {
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({ name: 'Underlay.pdf', mimeType: 'application/pdf', buffer: onePagePdf(320, 420) })
    await openEditor(page, 'Underlay')
    const underlay = page.getByTestId('pdf-underlay')
    await expect(underlay).toBeVisible()
    const red = await underlay.evaluate(async (el: HTMLImageElement) => {
        // The editor serves this page as JPEG. Compare the decoded sample.
        await el.decode()
        const ctx = document.createElement('canvas').getContext('2d')!
        ctx.drawImage(el, 0, 0)
        return [...ctx.getImageData(100, 100, 1, 1).data]
    })
    expect(red[0]).toBeGreaterThan(248)
    expect(red[1]! + red[2]!).toBeLessThan(8)
    await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        editor.createShape({ type: 'geo', x: -50, y: 8600, props: {
            geo: 'rectangle', w: 100, h: 90, color: 'black', fill: 'solid', dash: 'solid',
        } })
    })
    const { dialog, canvas } = await paperProPreview(page)
    await expect(dialog.getByRole('status')).toContainText('Scaled down')
    const pixels = await canvas.evaluate((el: HTMLCanvasElement) => {
        const { width, height } = el
        const sample = (y: number) => [...el.getContext('2d')!.getImageData(Math.floor(width / 2), y, 1, 1).data]
        return { width, height, pdf: sample(100), gap: sample(height / 2), ink: sample(height - 70) }
    })
    expect(pixels.height).toBeLessThanOrEqual(8192)
    expect(pixels.width * pixels.height).toBeLessThanOrEqual(8_000_000)
    expect(pixels.pdf).toEqual(red)
    expect(pixels.gap).toEqual([255, 255, 255, 255])
    // The SDK’s black + solid uses its semi color (#e8e8e8).
    expect(pixels.ink).toEqual([232, 232, 232, 255])
    await dialog.getByTestId('dialog.close').click()
    await expect(dialog).toBeHidden()
})
