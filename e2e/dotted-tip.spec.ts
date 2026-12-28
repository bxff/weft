import { expect } from '@playwright/test'
import { createItem, createLibrary, test } from './notebook'
import { comparePaint, download, openEditor, profile, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

test('a dotted check mark ending at a dash boundary agrees with the mounted tip', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Dotted checks')
    await openEditor(page, 'Dotted checks')
    const cells = [37.5, 38.5, 41, 41.5, 49.2, 52.4].flatMap((h, i) => [false, true].map(flipX => ({
        h, flipX, x: -186 + 96 * (2 * (i % 2) + Number(flipX)), y: 104 + 84 * Math.floor(i / 2),
        id: 'shape:check-' + i + '-' + Number(flipX),
    })))
    await page.evaluate(cells => {
        const { editor } = window as unknown as Debug
        const v = editor.getViewportScreenBounds()
        editor.setCamera({ x: v.w / 4, y: v.h / 4 - 212, z: 2 }, { immediate: true })
        for (const { h, flipX, x, y, id } of cells) editor.createShape({
            id: id as ShapeId, type: 'geo', x, y, props: { geo: 'check-box', color: 'blue',
                dash: 'dotted', size: 'xl', fill: 'none', w: 65.36, h, scale: 1.125, flipX },
        })
        editor.selectNone()
    }, cells)
    const image = await comparePaint(page, await download(page), { left: -198, top: 86, w: 396, h: 252 })
    const tips = await page.evaluate(cells => {
        const { editor } = window as unknown as Debug
        return cells.map(({ id }) => {
            const root = document.querySelector('.tl-shape:not(.tl-shape-background)[data-shape-id="' + id + '"]')
            const path = [...(root?.querySelectorAll<SVGPathElement>('svg path[stroke-dasharray]') ?? [])].at(-1)!
            const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM()!)
            return editor.screenToPage({ x: end.x, y: end.y }).toJson()
        })
    }, cells)
    const painted = (data: Uint8Array | Uint8ClampedArray, i: number) => data[i + 2]! - data[i]! > 80
    const result = tips.map(({ x, y }, i) => {
        const offset = image.offset(x, y)
        return { h: cells[i]!.h, flip: cells[i]!.flipX, sdk: painted(image.sdk, offset), native: painted(image.native, offset) }
    })
    console.log('Dotted check tips', JSON.stringify(result))
    expect(new Set(result.map(r => r.sdk)).size).toBe(2)
    expect(result.filter(r => r.sdk !== r.native)).toEqual([])
})
