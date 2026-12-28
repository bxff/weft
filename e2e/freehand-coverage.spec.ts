import { expect, type Page } from '@playwright/test'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'
import { measure, styles } from './paint-grid'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

// Use the installed SDK codec for input. The reference is its mounted SVG.
const load = createRequire(resolve('apps/web/package.json'))
const { b64Vecs } = load('tldraw') as {
    b64Vecs: { encodePoints(points: { x: number; y: number; z: number }[], dim?: 2 | 3): string }
}
const cols = styles.fill.length, rows = styles.size.length
const w = 112, h = 108
const box = { left: -w * cols / 2, top: 64, w: cols * w, h: rows * h }

function cases() {
    const out = []
    for (const dash of styles.dash) for (const isClosed of [false, true]) for (const isPen of [false, true]) {
        for (const mixed of [false, true]) {
            const name = [dash, isClosed ? 'closed' : 'open', isPen ? 'pen' : 'mouse', mixed ? 'mixed' : 'free'].join('-')
            const cells = styles.size.flatMap((size, row) => styles.fill.map((fill, col) => {
                const i = row * cols + col
                const dim = (col + row + Number(isPen)) % 2 ? 3 as const : 2 as const
                const input = [[-31, -14, 0.24], [-20, -24, 0.34], [-7, -27, 0.84],
                    [30, -21, 0.94], [26, 22, 0.72], [0, 25, 0.42], [-22, 12, 0.18]]
                if (isClosed) input.push(input[0]!)
                else input.push([11, 1, 0.83], [-28, -2, 0.32])
                const points = input.map(([x, y, z]) => ({ x: x!, y: y!, z: z! }))
                const segment = (type: 'free' | 'straight', start: number, end?: number) =>
                    ({ type, dim, path: b64Vecs.encodePoints(points.slice(start, end), dim) })
                const segments = mixed ? [segment('free', 0, 4), segment('straight', 3, 5), segment('free', 4)]
                    : [segment('free', 0)]
                const scale = [1, 0.8, 1.125, 0.93][(row + col) % 4]!
                const props = { size, dash, fill, isClosed, isPen, segments, scale, isComplete: true, color: 'blue' as const }
                return { id: 'shape:pen-' + i, props, x: box.left + w * (col + 0.5), y: box.top + h * (row + 0.5),
                    rotation: [0, -0.23, 0.11][i % 3]!, resize: { x: i & 1 ? -0.85 : 1.04, y: i & 2 ? -1.02 : 0.81 } }
            }))
            out.push({ name, cells })
        }
    }
    return out
}

type Board = ReturnType<typeof cases>[number]

async function collect(page: Page, board: Board, stage: string, reload = false) {
    const state = await page.evaluate(ids => {
        const { editor } = window as unknown as Debug
        const shapes = ids.map(id => {
            const s = editor.getShape(id as ShapeId)
            if (s?.type !== 'draw') throw Error('Lost editable draw ' + id)
            const { props, x, y, rotation, opacity } = s
            return { id, props, x, y, rotation, opacity }
        })
        const { red, blue, solid } = editor.getCurrentTheme().colors.light
        return { shapes, palette: { back: red.fill, stroke: blue.solid, semi: solid, solid: blue.semi,
            fill: blue.fill, 'lined-fill': blue.linedFill, pattern: blue.pattern } }
    }, board.cells.map(c => c.id))
    const at = test.info().attachments.length
    const { bytes, strokes } = await downloadProjection(page)
    const path = (suffix: string) => test.info().outputPath(stage + '.' + suffix)
    const save = process.env.WEFT_SHAPE_ARTIFACTS === '1'
    if (save) await writeFile(path(reload ? 'reload.rm' : 'rm'), bytes)
    if (!reload) {
        const image = await comparePaint(page, strokes, box)
        expect(image.z).toBe(1.25)
        const metrics = state.shapes.map(({ id, props: p }, i) => {
            const x = i % cols * w * image.z, y = Math.floor(i / cols) * h * image.z
            const fill = p.isClosed ? p.fill : 'none'
            const cell = measure(image, { x0: x, x1: x + w * image.z, y0: y, y1: y + h * image.z }, state.palette, fill)
            const f = cell.foreground
            const label = [board.name, stage, id].join(' ')
            const blank = p.dash === 'none' && fill === 'none'
            expect.soft(f.sdkOnRim + f.nativeOnRim, label).toBe(0)
            expect.soft(f.sdk === 0, label + ' SDK support').toBe(blank)
            expect.soft(f.native === 0, label + ' native support').toBe(blank)
            if (!blank) expect.soft(f.shiftedMissing2, label + ' displaced control').toBeGreaterThan(f.missing2)
            // A single cap can disappear in the aggregate. Compare support
            // in both directions, separately for each dotted Chromium cell.
            if (p.dash === 'dotted' && test.info().project.use.browserName === 'chromium')
                expect.soft(f.missing2 + f.extra2, label + ' terminal dots').toBe(0)
            return cell
        })
        const attachments = test.info().attachments.slice(at)
        const camera = JSON.parse(attachments.find(a => a.name === 'Editor crop camera')!.body!.toString())
        if (save) {
            await writeFile(path('sdk.png'), attachments.find(a => a.name === 'Mounted editor')!.body!)
            await writeFile(path('model.rgba.gz'), gzipSync(image.native))
        }
        await writeFile(path('json'), JSON.stringify({ name: board.name, stage, camera, state, metrics }))
    }
    return { state, strokes }
}

for (const board of process.env.WEFT_FREEHAND_COVERAGE === '1' ? cases() : []) {
    test('freehand ' + board.name + ' survives signed resize and two fresh profiles', async ({ page, browser }) => {
        test.setTimeout(240_000)
        const key = await createLibrary(page)
        const name = 'Pen sheet'
        await createItem(page, name)
        await openEditor(page, name)
        const schema = await page.evaluate(({ box, cells }) => {
            const { editor } = window as unknown as Debug
            const { props } = editor.getShapeUtil('draw').constructor as unknown as { props: Record<string, { values: string[] }> }
            editor.run(() => {
                editor.createShape({ type: 'geo', x: box.left - 8, y: box.top - 8, props: { geo: 'rectangle',
                    color: 'red', w: box.w + 16, h: box.h + 16, dash: 'none', fill: 'fill' } })
                for (const { id, x, y, rotation, props } of cells) editor.createShape({ id: id as ShapeId, type: 'draw', props, x, y, rotation })
                editor.selectNone()
            })
            return { dash: [...props.dash!.values], fill: [...props.fill!.values], size: [...props.size!.values] }
        }, { box, cells: board.cells })
        const { dash, fill, size } = styles
        expect(schema).toEqual({ dash, fill, size })
        const initial = await collect(page, board, 'initial')
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, name)).toBeVisible()
        let edited: typeof initial
        await freshEditor(browser, key, name, async next => {
            expect(await collect(next, board, 'initial', true)).toEqual(initial)
            await next.evaluate(cells => {
                const { editor } = window as unknown as Debug
                editor.run(() => {
                    for (const { id, resize, x, y } of cells) {
                        editor.resizeShape(id as ShapeId, resize)
                        editor.rotateShapesBy([id as ShapeId], 0.16, { center: { x, y } })
                    }
                    editor.selectNone()
                })
            }, board.cells)
            edited = await collect(next, board, 'edited')
            for (const [i, shape] of edited.state.shapes.entries()) {
                const { x, y } = board.cells[i]!.resize
                expect(shape.props.scaleX).toBeCloseTo(x, 6)
                expect(shape.props.scaleY).toBeCloseTo(y, 6)
            }
        })
        await freshEditor(browser, key, name, async last => {
            expect(await collect(last, board, 'edited', true)).toEqual(edited)
        })
    })
}

// A one-unit endpoint edit crosses the SDK's sharp-corner threshold.
// The smoothed path turns near x = 38. The sharp path reaches the input at 100.
test('pressure corners follow the mounted cap through an endpoint edit and fresh reload', async ({ page, browser }) => {
    const key = await createLibrary(page)
    const name = 'Pressure corners'
    await createItem(page, name)
    await openEditor(page, name)
    const ids = ['shape:corner-a', 'shape:corner-b']
    const path = (y: number) => b64Vecs.encodePoints([
        { x: 0, y: 0, z: 0.4 }, { x: 100, y: 0, z: 0.5 }, { x: 0, y, z: 0.6 },
    ])
    async function change(target: Page, edit: boolean) {
        const paths = edit ? [path(60), path(59)] : [path(59), path(60)]
        await target.evaluate(({ ids, paths, edit }) => {
            const { editor } = window as unknown as Debug
            editor.run(() => {
                for (const [i, value] of ids.entries()) {
                    const id = value as ShapeId
                    const segments = [{ type: 'free' as const, path: paths[i]! }]
                    if (edit) editor.updateShape({ id, type: 'draw', props: { segments } })
                    else editor.createShape({ id, x: -60, y: 128 + 112 * i, type: 'draw',
                        props: { isPen: true, isComplete: true, size: 's', dash: 'draw', color: 'black', segments } })
                }
                editor.selectNone()
            })
        }, { ids, paths, edit })
        const { strokes } = await downloadProjection(target)
        expect(strokes).toHaveLength(2)
        const image = await comparePaint(target, strokes, { left: -84, top: 104, w: 160, h: 224 })
        for (const [i, id] of ids.entries()) {
            const tip = (rgba: Uint8Array | Uint8ClampedArray) => {
                let right = -1
                for (let y = i * image.height / 2; y < (i + 1) * image.height / 2; y++)
                    for (let x = 0; x < image.width; x++)
                        if (rgba[(y * image.width + x) * 4 + 1]! < 160) right = Math.max(right, x)
                return right
            }
            const sdk = tip(image.sdk)
            expect(sdk).toBeGreaterThan(60)
            expect(sdk > 130, id + ' SDK').toBe(edit === (i === 1))
            expect.soft(Math.abs(tip(image.native) - sdk), id + ' native tip').toBeLessThanOrEqual(2)
        }
        return strokes
    }
    const before = await change(page, false)
    await syncEditor(page)
    await button(page, 'Close').click()
    let after: typeof before
    await freshEditor(browser, key, name, async next => {
        expect((await downloadProjection(next)).strokes).toEqual(before)
        after = await change(next, true)
    })
    await freshEditor(browser, key, name, async last => {
        expect((await downloadProjection(last)).strokes).toEqual(after)
    })
})
