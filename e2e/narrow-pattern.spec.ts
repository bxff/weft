import { expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { rasterizePaperProInk } from '../packages/rm-ink/src/paper-pro'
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
    // At scale 1.5 the second column has six disconnected ends.
    expect(strokes).toHaveLength(stage === 'initial' ? 85 : 66)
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
        // Isolate the new fine passes on the wider rectangle. Check the
        // original count and every prior sample count independently.
        const blue = 0xff000000 + parseInt(ink.slice(1), 16)
        const tips = strokes.filter(({ line, argb }) => {
            const u = camera.x + line.points[0]!.x * camera.scale
            return u >= 84 * z && u < 98 * z && argb === blue && line.points[0]!.width === 3
        })
        expect(tips).toHaveLength(stage === 'initial' ? 0 : 6)
        expect(tips.every(({ line }) => line.points.length === 8)).toBe(true)
        const prior = strokes.filter(s => !tips.includes(s))
        expect(prior).toHaveLength(stage === 'initial' ? 85 : 60)
        expect(prior.reduce((n, s) => n + s.line.points.length, 0)).toBe(stage === 'initial' ? 5922 : 4314)
        const baseline = tips.length && z === 6
            ? rasterizePaperProInk(prior, { ...camera, width: image.width, height: image.height }) : undefined
        const metrics = cells.map((s, i) => {
            const label = stage + ' ' + z + ' ' + s.id
            const actual = shapes[i]!
            expect.soft(actual.props, label).toMatchObject(s.props)
            for (const k of ['x', 'y'] as const) expect.soft(actual[k], label).toBeCloseTo(s[k], 8)
            expect.soft(Math.cos(actual.rotation - s.rotation), label).toBeCloseTo(1, 8)
            expect.soft(actual.opacity, label).toBe(1)
            const left = i * 14 * z, right = left + 14 * z
            let sdk = 0, model = 0, overlap = 0, shifted = 0, absolute = 0, rim = 0
            let gained = 0, lost = 0
            for (let y = 0; y < image.height; y++) for (let x = left; x < right; x++) {
                const at = 4 * (x + image.width * y)
                const a = isInk(image.sdk, at), b = isInk(image.native, at)
                if (baseline && isInk(baseline, at) !== b) {
                    if (a === b) gained++
                    else lost++
                }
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
            if (baseline && i === 6) {
                expect.soft(wires, label).toBe(12)
                expect.soft(gained - lost, label + ' corrected edge pixels').toBeGreaterThan(260)
            } else if (baseline) expect.soft(gained + lost, label + ' unchanged cell').toBe(0)
            const patterned = s.props.fill === 'pattern'
            expect.soft(!!wires, label + ' native hatch strokes').toBe(patterned)
            if (z === 6 || !patterned) {
                expect.soft(!!sdk, label + ' SDK control').toBe(patterned)
                expect.soft(!!model, label + ' model support').toBe(patterned)
                expect.soft(rim, label + ' clipped crop').toBe(0)
                if (patterned) expect.soft(overlap, label + ' shifted control').toBeGreaterThan(shifted)
            }
            return { id: s.id, wires, sdk, model, overlap, shifted, rim, absolute, gained, lost }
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

test('the installed geometry set paints clipped dashes in the mounted pattern', async ({ page }) => {
    test.setTimeout(180_000)
    await createLibrary(page)
    await createItem(page, 'Pattern edges')
    await openEditor(page, 'Pattern edges')
    const crop = { left: -150, top: 64, w: 300, h: 256 }
    const { kinds, ink } = await page.evaluate(crop => {
        const { editor } = window as unknown as Debug
        type Geo = Extract<ReturnType<typeof editor.getCurrentPageShapes>[number], { type: 'geo' }>
        const schema = editor.getShapeUtil('geo').constructor as unknown as {
            props: { geo: { values: Geo['props']['geo'][] } }
        }
        const kinds = [...schema.props.geo.values]
        const viewport = editor.getViewportScreenBounds()
        editor.setCamera({ x: viewport.w / 6, y: viewport.h / 6 - crop.top - crop.h / 2, z: 3 }, { immediate: true })
        editor.run(() => {
            for (const [i, geo] of kinds.entries()) {
                const rotation = i % 2 ? -0.115 : 0.115
                const w = 42.3, h = 52.1
                editor.createShape({ id: ('shape:edge-' + i) as ShapeId, type: 'geo', rotation,
                    x: -120 + i % 5 * 60 - (w * Math.cos(rotation) - h * Math.sin(rotation)) / 2,
                    y: 96 + Math.floor(i / 5) * 64 - (w * Math.sin(rotation) + h * Math.cos(rotation)) / 2,
                    props: { geo, w, h, scale: 1.5, fill: 'pattern', dash: 'none', color: 'blue',
                        flipX: !!(i & 1), flipY: !!(i & 2) } })
            }
        })
        editor.selectNone()
        return { kinds, ink: editor.getCurrentTheme().colors.light.blue.pattern }
    }, crop)
    expect(kinds).toHaveLength(20)
    await expect(page.getByTestId('ready-pattern-fill-defs').first()).toBeAttached()
    const { strokes } = await downloadProjection(page)
    const { native, sdk, width, height, z } = await comparePaint(page, strokes, crop)
    expect(z).toBe(3)
    const raw = test.info().attachments.find(a => a.name === 'Editor crop camera')!.body!
    const camera = JSON.parse(raw.toString()) as { x: number; y: number; scale: number }
    const blue = 0xff000000 + parseInt(ink.slice(1), 16)
    const primary = strokes.filter(s => s.argb !== blue || s.line.points[0]!.width === 12)
    expect(primary).toHaveLength(682)
    expect(strokes).toHaveLength(746)
    const prior = rasterizePaperProInk(primary, { ...camera, width, height })
    const cells = kinds.map(geo => ({ geo, common: 0, gained: 0, lost: 0, before: 0, after: 0 }))
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const cell = cells[Math.floor(y / 192) * 5 + Math.floor(x / 180)]!
        const at = 4 * (y * width + x)
        const a = sdk[at]! < 171, b = native[at]! < 171, p = prior[at]! < 171
        if (a && b && p) cell.common++
        if (b !== p) {
            if (b === a) cell.gained++
            else cell.lost++
        }
        cell.before += Math.abs(sdk[at]! - prior[at]!)
        cell.after += Math.abs(sdk[at]! - native[at]!)
    }
    await test.info().attach('Clipped pattern cells', {
        body: JSON.stringify({ prior: primary.length, strokes: strokes.length, cells }), contentType: 'application/json',
    })
    for (const cell of cells) {
        expect.soft(cell.common, cell.geo).toBeGreaterThan(400)
        if (['rectangle', 'x-box', 'check-box'].includes(cell.geo)) {
            // At these dimensions every rectangular dash already fits.
            expect.soft(cell.gained + cell.lost, cell.geo).toBe(0)
            expect.soft(cell.after, cell.geo).toBe(cell.before)
        } else {
            expect.soft(cell.gained, cell.geo).toBeGreaterThan(cell.lost)
            expect.soft(cell.after, cell.geo).toBeLessThan(cell.before)
        }
    }
})
