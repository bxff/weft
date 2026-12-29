import { expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, downloadProjection, freshEditor, openEditor, profile, syncEditor,
    type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

const examples = ['rectangle', 'triangle', 'diamond', 'star', 'heart', 'ellipse', 'rectangle', 'rectangle', 'triangle'] as const
const box = { left: -63, top: 72, w: 126, h: 84 }
const sha = (bytes: Uint8Array | Uint8ClampedArray) => createHash('sha256').update(bytes).digest('hex')
const inputs = (edited: boolean) => examples.map((geo, i) => {
    const w = i === 6 ? 5.5 : edited ? 1.6 : 1.15
    const rotation = edited ? i % 2 ? -0.09 : 0.09 : 0
    const fill = i === 7 ? 'semi' : i === 8 ? 'none' : 'pattern'
    return { id: 'shape:pattern-' + i, type: 'geo', rotation,
        x: -56 + 14 * i - w / 2 * Math.cos(rotation) + 36 * Math.sin(rotation),
        y: 114 - w / 2 * Math.sin(rotation) - 36 * Math.cos(rotation),
        props: { geo, w, h: 72, scale: edited ? 1.5 : 1, color: 'blue',
            fill, dash: 'none', flipX: edited && i % 2 === 0, flipY: edited } } as const
})

async function capture(page: Page, stage: 'initial' | 'edited' | 'reloaded') {
    const cells = inputs(stage !== 'initial')
    const info = test.info()
    const save = (name: string, bytes: Uint8Array) => writeFile(info.outputPath(stage + '.' + name), bytes)
    const { bytes, strokes } = await downloadProjection(page)
    // Original captures used 207 and 142 strokes. Keep every sample of
    // the clipped stripes, with a distinct pen lift between capsules.
    expect(strokes.length).toBeLessThanOrEqual(stage === 'initial' ? 90 : 65)
    expect(strokes.reduce((n, s) => n + s.line.points.length, 0)).toBe(stage === 'initial' ? 5922 : 4314)
    await save('rm', bytes)
    const measurements = []
    for (const z of [1, 6]) {
        const { shapes, paper, ink } = await page.evaluate(({ box, z, ids }) => {
            const { editor } = window as unknown as Debug
            if (editor.getColorMode() !== 'light') throw Error('Expected light theme')
            const view = editor.getViewportScreenBounds()
            editor.setCamera({ x: view.w / (2 * z), y: view.h / (2 * z) - box.top - box.h / 2, z }, { immediate: true })
            const { blue, solid } = editor.getCurrentTheme().colors.light
            const shapes = ids.map(id => {
                const s = editor.getShape(id as ShapeId)
                if (!s || s.type !== 'geo') throw Error('Lost source ' + id)
                return { id, type: s.type, props: s.props, x: s.x, y: s.y, rotation: s.rotation, opacity: s.opacity }
            })
            return { shapes, paper: solid, ink: blue.pattern }
        }, { box, z, ids: cells.map(c => c.id) })
        await expect(page.getByTestId('ready-pattern-fill-defs').first()).toBeAttached()
        const start = info.attachments.length
        const image = await comparePaint(page, strokes, box)
        const attachments = info.attachments.slice(start)
        const png = attachments.find(a => a.name === 'Mounted editor')?.body
        const raw = attachments.find(a => a.name === 'Editor crop camera')?.body
        if (!png || !raw) throw Error('Missing SDK capture')
        const camera = JSON.parse(raw.toString()) as { x: number; y: number; scale: number }
        expect(image.z).toBeCloseTo(z, 6)
        await save(z + '.sdk.png', png)
        await save(z + '.model.rgba.gz', gzipSync(image.native))

        // Blue-minus-red midway between the SDK paper and its pattern color.
        // The two unpatterned cells and the wider rectangle guard this test.
        const contrast = (hex: string) => parseInt(hex.slice(5, 7), 16) - parseInt(hex.slice(1, 3), 16)
        const cut = (contrast(ink) + contrast(paper)) / 2
        const isInk = (pixels: Uint8Array | Uint8ClampedArray, i: number) => pixels[i + 2]! - pixels[i]! > cut
        const metrics = cells.map((s, i) => {
            const label = stage + ' ' + z + ' ' + s.id
            const actual = shapes[i]!
            expect.soft(actual.props, label).toMatchObject(s.props)
            for (const k of ['x', 'y'] as const) expect.soft(actual[k], label).toBeCloseTo(s[k], 8)
            expect.soft(Math.cos(actual.rotation - s.rotation), label).toBeCloseTo(1, 8)
            expect.soft(actual.opacity, label).toBe(1)
            const left = i * 14 * z, right = left + 14 * z
            let sdk = 0, model = 0, overlap = 0, shifted = 0, absolute = 0, rim = 0
            for (let y = 0; y < image.height; y++) for (let x = left; x < right; x++) {
                const at = 4 * (x + image.width * y)
                const a = isInk(image.sdk, at), b = isInk(image.native, at)
                if (a) sdk++
                if (b) model++
                if (a && b) overlap++
                if (a && x + 4 * z < right && isInk(image.native, at + 16 * z)) shifted++
                if ((a || b) && (x === left || x === right - 1 || y === 0 || y === image.height - 1)) rim++
                for (let c = 0; c < 3; c++) absolute += Math.abs(image.sdk[at + c]! - image.native[at + c]!)
            }
            const wires = strokes.filter(({ line, argb }) => {
                const u = camera.x + line.points[0]!.x * camera.scale
                return u >= left && u < right && argb === 0xff000000 + parseInt(ink.slice(1), 16)
            }).length
            const patterned = s.props.fill === 'pattern'
            expect.soft(!!wires, label + ' native hatch strokes').toBe(patterned)
            if (z === 6 || !patterned) {
                expect.soft(!!sdk, label + ' SDK control').toBe(patterned)
                expect.soft(!!model, label + ' model support').toBe(patterned)
                expect.soft(rim, label + ' clipped crop').toBe(0)
                if (patterned) expect.soft(overlap, label + ' shifted control').toBeGreaterThan(shifted)
            }
            return { id: s.id, wires, sdk, model, overlap, shifted, rim, absolute }
        })
        measurements.push({ z, camera, paper, ink, cut, shapes, metrics, sdkPng: sha(png), modelRgba: sha(image.native) })
    }
    await save('json', Buffer.from(JSON.stringify({ stage, pageSha256: sha(bytes), box, measurements })))
    return strokes
}

test('narrow patterns stay editable after a File download, scale and fresh reload', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Pattern controls')
    await openEditor(page, 'Pattern controls')
    for (const edited of [false, true]) {
        await page.evaluate(({ shapes, edited }) => {
            const { editor } = window as unknown as Debug
            editor.run(() => {
                for (const s of shapes) {
                    const shape = { ...s, id: s.id as ShapeId }
                    if (edited) editor.updateShape(shape)
                    else editor.createShape(shape)
                }
                editor.selectNone()
            })
        }, { shapes: inputs(edited), edited })
        const strokes = await capture(page, edited ? 'edited' : 'initial')
        if (!edited) continue
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, 'Pattern controls')).toBeVisible()
        await freshEditor(browser, key, 'Pattern controls', async other => {
            expect(await capture(other, 'reloaded')).toEqual(strokes)
        })
    }
})
