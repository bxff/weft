import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import type { Editor, TLDrawShape, TLShapeId } from 'tldraw'
import type { StudioController } from '../apps/web/src/lib/tldraw/controller'
import { useCloudMode } from './cloud-mode'
import { anchoredReflowPushes } from './device-blob'

useCloudMode()

const DOC = '11111111-1111-4111-a111-111111111111'
const DRAFT = 'shape:draft' as TLShapeId
const DEVICE_AUTHOR = 'aaaaaaaa-0000-4000-a000-000000000001'

declare global {
    interface Window {
        releaseDeviceFonts(): Promise<number>
        textLayoutProbe: {
            before: TLDrawShape
            counts: { created: number; deleted: number; updated: number }
            elapsed: number
        }
    }
}

async function delayDeviceFonts(page: Page, fakeGlyph?: string, reject = false) {
    await page.addInitScript(({ fakeGlyph, reject }) => {
        const fonts = document.fonts
        const check = fonts.check.bind(fonts)
        const load = fonts.load.bind(fonts)
        let release!: () => void
        const wait = new Promise<void>((resolve) => { release = resolve })
        let settled = false
        const requests: Promise<FontFace[]>[] = []
        window.releaseDeviceFonts = async () => {
            settled = true
            release()
            await Promise.allSettled(requests)
            return requests.length
        }
        if (fakeGlyph) {
            const measureText = CanvasRenderingContext2D.prototype.measureText
            CanvasRenderingContext2D.prototype.measureText = function (text) {
                const metrics = measureText.call(this, text)
                if (text === fakeGlyph && this.font.includes('RM Noto Sans')) {
                    Object.defineProperty(metrics, 'width', { value: settled ? 320 : 5 })
                }
                return metrics
            }
        }
        fonts.check = (font, text) => !font.includes("'RM ") && check(font, text)
        fonts.load = async (font, text) => {
            if (!font.includes("'RM ")) return load(font, text)
            const request = wait.then(() => {
                if (reject) throw new Error('synthetic font-load failure')
                return [] // deterministic, including CI without device font files
            })
            requests.push(request)
            return request
        }
    }, { fakeGlyph, reject })
}

async function appendToDeviceText(page: Page, text: string) {
    await page.evaluate(async (text) => {
        const { __weftController: controller } = window as unknown as {
            __weftController: StudioController
        }
        const last = controller.rootTextPositions().at(-1)!
        await controller.editRootText({ inserts: [{ afterKey: last.key, text }] })
    }, text)
}

test('font completion keeps the dense ink scene, selection and unfinished stroke', async ({ page, request }) => {
    const id = crypto.randomUUID()
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const dense = RmDocument.parse(await readFile('fixtures/mako-p1.rm'))
    if (!dense.tree().rootText) createRootText(dense)
    insertText(dense, null, 'Native text on a dense ink page', { authorUuid: DEVICE_AUTHOR })
    const bytes = Buffer.from(dense.serialize())
    const uploaded = await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: bytes })
    expect(uploaded.ok()).toBe(true)
    await delayDeviceFonts(page)
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30_000 })

    await page.evaluate((draftId) => {
        const { __weftEditor: ed, __weftController: controller } = window as unknown as {
            __weftEditor: Editor
            __weftController: { layoutGen: number }
        }
        const before = ed.getCurrentPageShapes().find((shape): shape is TLDrawShape => shape.type === 'draw')!
        ed.createShape({ id: draftId, type: 'draw', x: 123, y: 456,
            props: { ...before.props, isComplete: false } })
        ed.select(before.id)
        const counts = { created: 0, deleted: 0, updated: 0 }
        ed.store.sideEffects.registerAfterCreateHandler('shape', (shape) => {
            if (shape.type === 'draw') counts.created++
        })
        ed.store.sideEffects.registerAfterDeleteHandler('shape', (shape) => {
            if (shape.type === 'draw') counts.deleted++
        })
        ed.store.sideEffects.registerAfterChangeHandler('shape', (_, shape) => {
            if (shape.type === 'draw') counts.updated++
        })
        window.textLayoutProbe = { before, counts, elapsed: 0 }
        let layoutGen = controller.layoutGen
        Object.defineProperty(controller, 'layoutGen', {
            get: () => layoutGen,
            set(next: number) {
                layoutGen = next
                const start = performance.now()
                queueMicrotask(() => { window.textLayoutProbe.elapsed = performance.now() - start })
            },
        })
        window.releaseDeviceFonts()
    }, DRAFT)
    await expect.poll(() => page.evaluate(() => window.textLayoutProbe.elapsed)).toBeGreaterThan(0)
    const result = await page.evaluate((draftId) => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const { before, counts, elapsed } = window.textLayoutProbe
        return {
            counts, elapsed, sameSamples: ed.getShape(before.id)?.props === before.props,
            selected: ed.getSelectedShapeIds().includes(before.id),
            draft: ed.getShape(draftId)?.props,
        }
    }, DRAFT)
    if (process.env.WEFT_BENCH_TEXT_LAYOUT) {
        console.log(JSON.stringify({ textLayoutMs: result.elapsed, ...result.counts }))
    }
    expect(result.counts).toMatchObject({ created: 0, deleted: 0, updated: 0 })
    expect(result.sameSamples).toBe(true)
    expect(result.selected).toBe(true)
    expect(result.draft).toMatchObject({ isComplete: false })
})

test('text reflow moves only anchored ink and Undo/Redo retain native coordinates', async ({ page, request }) => {
    const id = crypto.randomUUID()
    const endpoint = `/api/documents/${DOC}/pages/${id}`
    const { first } = await anchoredReflowPushes()
    const { RmDocument } = await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const seeded = RmDocument.parse(first as never)
    const source = [...seeded.tree().walk()].find(([, item]) => item.kind === 'line')?.[1]
    if (source?.kind !== 'line') throw new Error('missing anchored line')
    seeded.appendLine({ ...source, points: source.points.map((point) => ({ ...point, x: point.x + 500 })) },
        { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(`${endpoint}/rm`, { data: Buffer.from(seeded.serialize()) })).ok()).toBe(true)
    await delayDeviceFonts(page)
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30_000 })
    const nativeInk = async () => {
        const doc = RmDocument.parse(new Uint8Array(await (await request.get(`${endpoint}/rm`)).body()) as never)
        const authors = doc.authorTable()
        return [...doc.tree().walk()].flatMap(([id, item]) => item.kind === 'line' ?
            [{ author: authors.get(id.part1), clock: id.part2, points: item.points }] : [],
        ).sort((a, b) => a.points[0]!.x - b.points[0]!.x)
    }
    const points = async () => (await nativeInk()).map((line) => line.points)
    const initial = await points()
    const ink = () => page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        return ed.getCurrentPageShapes().filter(shape => shape.type === 'draw')
            .map(({ id, x, y }) => ({ id, x, y })).sort((a, b) => a.x - b.x)
    })
    const [anchored, fixed] = (await ink())!
    await page.evaluate((id) => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const shape = ed.getShape(id)!
        ed.clearHistory()
        ed.markHistoryStoppingPoint('move ink')
        ed.updateShape({ id, type: 'draw', x: shape.x + 5 })
    }, anchored!.id)
    await expect.poll(async () => (await points())[0]![0]!.x).toBeCloseTo(initial[0]![0]!.x + 5 / RM_SCALE, 1)
    const movedNative = await nativeInk()
    const moved = movedNative.map((line) => line.points)
    const [before] = await ink()
    await page.evaluate((id) => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        ed.run(() => ed.select(id), { history: 'ignore' })
        ed.inputs.setIsPointing(true)
    }, anchored!.id)
    await appendToDeviceText(page, '\nbeta\ngamma')
    expect((await ink())[0]).toEqual(before)
    await page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        ed.inputs.setIsPointing(false)
    })
    await expect.poll(async () => (await ink())[0]!.y).toBeGreaterThan(before!.y)
    const [after, unchanged] = await ink()
    expect(after!.id).toBe(before!.id)
    expect(after!.y).toBeGreaterThan(before!.y)
    expect(unchanged).toEqual(fixed)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    expect(await nativeInk()).toEqual(movedNative)

    const history = (action: 'undo' | 'redo') => page.evaluate(action => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        ed[action]()
    }, action)
    await history('undo')
    await expect.poll(async () => (await points())[0]![0]!.x).toBeCloseTo(initial[0]![0]!.x, 1)
    expect((await points())[0]!.map(({ y }) => y)).toEqual(moved[0]!.map(({ y }) => y))
    expect((await ink())[0]).toMatchObject({ id: anchored!.id, y: after!.y })
    await history('redo')
    await expect.poll(points).toEqual(moved)
    expect(await ink()).toEqual([after, fixed])
})

test('a text edit reapplies visibility to a newly synced overlay on a hidden layer', async ({ page, request }) => {
    const id = crypto.randomUUID()
    const endpoint = `/api/documents/${DOC}/pages/${id}/rm`
    const { first } = await anchoredReflowPushes()
    const { RmDocument } = await import('../packages/rm-format/src/index')
    const doc = RmDocument.parse(first as never)
    const hidden = doc.createLayer('Hidden ink', { authorUuid: DEVICE_AUTHOR })
    doc.setLayerVisible(hidden, false, { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(endpoint, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await delayDeviceFonts(page)
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    const overlayId = 'shape:overlay-probe' as TLShapeId
    await page.evaluate((overlayId) => {
        const { __weftEditor: ed, __weftController: controller } = window as unknown as {
            __weftEditor: Editor; __weftController: StudioController
        }
        const layer = controller.listLayers().find(layer => layer.label === 'Hidden ink')!
        controller.setActiveLayer(layer.ref)
        ed.createShape({ id: overlayId, type: 'geo', x: 20, y: 40, props: { w: 100, h: 100 } })
    }, overlayId)
    await expect.poll(async () => {
        const bytes = new Uint8Array(await (await request.get(endpoint)).body())
        return [...RmDocument.parse(bytes as never).tree().walk()].filter(([, item]) => item.kind === 'line').length
    }).toBeGreaterThan(1)
    await appendToDeviceText(page, 'a')
    const opacity = await page.evaluate((overlayId) => {
        const { __weftEditor: ed } = window as unknown as { __weftEditor: Editor }
        return ed.getShape(overlayId)?.opacity
    }, overlayId)
    expect(opacity).toBe(0)
})

test('reflow moves and retries an anchored photo in place after a transient fetch error', async ({ page, request }) => {
    const id = crypto.randomUUID()
    const endpoint = `/api/documents/${DOC}/pages/${id}`
    const { first } = await anchoredReflowPushes()
    const { RmDocument, crdtId, lww, uuidToBytesLE } = await import('../packages/rm-format/src/index')
    const doc = RmDocument.parse(first as never)
    const anchored = doc.blocks.find(block => block.type === 'sceneLineItem')!
    const uuid = crypto.randomUUID()
    const filename = `${uuid}.png`
    const stamp = crdtId(doc.resolveAuthor(DEVICE_AUTHOR), doc.maxClock() + 1)
    doc.appendImage({
        kind: 'image', uuid: lww(stamp, uuidToBytesLE(uuid)), timestamp: stamp,
        vertices: [10, 20, 0, 0, 110, 20, 1, 0, 110, 100, 1, 1, 10, 100, 0, 1],
        indices: [0, 1, 2, 2, 3, 0], filename: null,
    }, { authorUuid: DEVICE_AUTHOR, parentId: anchored.parentId })
    doc.blocks.push({
        type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: new Uint8Array(),
        images: [{ uuid, filename: lww(stamp, filename), flags: lww(stamp, new Uint8Array([17, 0])) }],
    })
    const path = `${endpoint}/assets/${filename}`
    const photo = await readFile('fixtures/test-photo.png')
    expect((await request.put(path, { data: photo })).ok()).toBe(true)
    expect((await request.put(`${endpoint}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.route(`**${path}`, route => route.fulfill({ status: 503 }), { times: 1 })
    await delayDeviceFonts(page)
    const failed = page.waitForResponse(response => response.url().endsWith(path) && response.status() === 503)
    await page.goto(`/app/${DOC}/${id}`)
    await failed
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const placement = () => page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const shape = ed.getCurrentPageShapes().find(shape => shape.type === 'image')
        return shape?.type === 'image' ? { id: shape.id, asset: shape.props.assetId, x: shape.x, y: shape.y } : null
    })
    const before = (await placement())!
    await appendToDeviceText(page, '\nbeta\ngamma')
    const after = (await placement())!
    expect(after).toMatchObject({ id: before.id, asset: before.asset, x: before.x })
    expect(after.y).toBeGreaterThan(before.y)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const saved = RmDocument.parse(new Uint8Array(await (await request.get(`${endpoint}/rm`)).body()) as never)
    const native = [...saved.tree().walk()].find(([, item]) => item.kind === 'image')?.[1]
    expect(native).toMatchObject({ vertices: [10, 20, 0, 0, 110, 20, 1, 0, 110, 100, 1, 1, 10, 100, 0, 1] })
    await expect.poll(() => page.evaluate(() => {
        const { __weftEditor: ed } = window as unknown as { __weftEditor: Editor }
        const image = ed.getCurrentPageShapes().find(shape => shape.type === 'image')
        return image?.props.assetId ? ed.getAsset(image.props.assetId)?.props.src : null
    })).toBe(`data:image/png;base64,${photo.toString('base64')}`)
})


test('a rotated and locked group receives the reflow in page coordinates', async ({ page, request }) => {
    const id = crypto.randomUUID()
    const { first } = await anchoredReflowPushes()
    const { RmDocument } = await import('../packages/rm-format/src/index')
    const doc = RmDocument.parse(first as never)
    const source = [...doc.tree().walk()].find(([, item]) => item.kind === 'line')?.[1]
    if (source?.kind !== 'line') throw new Error('missing anchored line')
    doc.appendLine({ ...source, points: source.points.map((point) => ({ ...point, x: point.x + 500 })) },
        { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await delayDeviceFonts(page)
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const state = await page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const [anchored, other] = ed.getCurrentPageShapes().filter(s => s.type === 'draw').sort((a, b) => a.x - b.x)
        const ids = [anchored!.id, other!.id]
        ed.store.mergeRemoteChanges(() => {
            ed.groupShapes(ids)
            const group = ed.getShape(ed.getShape(anchored!.id)!.parentId as TLShapeId)!
            ed.updateShapes([
                { id: anchored!.id, type: 'draw', isLocked: true },
                { id: group.id, type: 'group', rotation: Math.PI / 2, isLocked: true },
            ])
        })
        return ids.map(id => {
            const shape = ed.getShape(id)!
            const { e, f } = ed.getShapePageTransform(shape)
            return { id, parent: shape.parentId, x: e, y: f }
        })
    })
    await appendToDeviceText(page, '\nbeta\ngamma')
    const after = await page.evaluate(ids => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        return ids.map(id => {
            const shape = ed.getShape(id)!
            const { e, f } = ed.getShapePageTransform(shape)
            return { id, parent: shape.parentId, x: e, y: f }
        })
    }, state.map(({ id }) => id))
    expect(after[0]).toMatchObject({ id: state[0]!.id, parent: state[0]!.parent })
    expect(after[0]!.x).toBeCloseTo(state[0]!.x)
    expect(after[0]!.y).toBeGreaterThan(state[0]!.y)
    expect(after[1]!.x).toBeCloseTo(state[1]!.x)
    expect(after[1]!.y).toBeCloseTo(state[1]!.y)
})

test('changed fallback glyph widths reflow visible text, hitboxes and anchored ink together', async ({ page, request }) => {
    const { first } = await anchoredReflowPushes()
    const { RmDocument, insertText } = await import('../packages/rm-format/src/index')
    const doc = RmDocument.parse(first as never)
    insertText(doc, null, '漢漢漢漢漢漢', { authorUuid: DEVICE_AUTHOR })
    const id = crypto.randomUUID()
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await delayDeviceFonts(page, '漢')
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const stroke = () => page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const shape = ed.getCurrentPageShapes().find(shape => shape.type === 'draw')!
        return { id: shape.id, x: shape.x, y: shape.y }
    })
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const layout = () => page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const column = ed.getCurrentPageShapes().find((shape) => shape.type === 'device-text')
        const svg = document.querySelectorAll('.tl-shape[data-shape-type="device-text"] svg text')
        return {
            lastBaseline: Math.max(...Array.from(svg, (node) => Number(node.getAttribute('y')))),
            lastHitbox: column?.type === 'device-text' ? column.props.lines.at(-1)?.y ?? 0 : 0,
        }
    })
    await expect.poll(async () => Number.isFinite((await layout()).lastBaseline)).toBe(true)
    const before = await stroke()
    const beforeLayout = await layout()
    await page.evaluate(() => window.releaseDeviceFonts())
    await expect.poll(async () => (await stroke()).y).toBeGreaterThan(before.y)
    await expect.poll(async () => (await layout()).lastBaseline).toBeGreaterThan(beforeLayout.lastBaseline)
    const after = await stroke()
    const afterLayout = await layout()
    expect(after).toMatchObject({ id: before.id, x: before.x })
    const delta = after.y - before.y
    expect((afterLayout.lastBaseline - beforeLayout.lastBaseline) * RM_SCALE).toBeCloseTo(delta, 2)
    expect(afterLayout.lastHitbox - beforeLayout.lastHitbox).toBeCloseTo(delta, 1)
})

for (const reject of [false, true]) {
    test(`table-backed text geometry stays fixed when paint-font loading ${reject ? 'fails' : 'settles'}`, async ({ page, request }) => {
        const { first } = await anchoredReflowPushes()
        const { RmDocument, insertText } = await import('../packages/rm-format/src/index')
        const doc = RmDocument.parse(first as never)
        // Public layout data already covers A. The synthetic Canvas probe returns
        // radically different widths across settlement if it is consulted for A.
        insertText(doc, null, 'AAAAAA', { authorUuid: DEVICE_AUTHOR })
        const id = crypto.randomUUID()
        expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
        await delayDeviceFonts(page, 'A', reject)
        await page.goto(`/app/${DOC}/${id}`)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const layout = () => page.evaluate(() => {
            const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
            const column = ed.getCurrentPageShapes().find(shape => shape.type === 'device-text')!
            const stroke = ed.getCurrentPageShapes().find(shape => shape.type === 'draw')!
            const svg = document.querySelectorAll<SVGTextElement>('.tl-shape[data-shape-type="device-text"] svg text')
            const glyphs = Array.from(svg, node => ({
                text: node.textContent,
                origins: Array.from({ length: node.getNumberOfChars() }, (_, i) => {
                    const { x, y } = node.getStartPositionOfChar(i)
                    return { x, y }
                }),
            }))
            return {
                gen: column.meta.layoutGen,
                geometry: { glyphs, hitboxes: column.props.lines, ink: { id: stroke.id, x: stroke.x, y: stroke.y } },
            }
        })
        await expect.poll(async () => (await layout()).geometry.glyphs.find(run => run.text?.includes('AAAAAA'))?.origins.length).toBeGreaterThanOrEqual(6)
        const before = await layout()
        expect(await page.evaluate(() => window.releaseDeviceFonts())).toBeGreaterThan(0)
        if (!reject) await expect.poll(async () => (await layout()).gen).not.toBe(before.gen)
        expect((await layout()).geometry).toEqual(before.geometry)
    })
}

test('a text edit reapplies native layer visibility without replacing the ink', async ({ page, request }) => {
    const { first } = await anchoredReflowPushes()
    const id = crypto.randomUUID()
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(first) })).ok()).toBe(true)
    await delayDeviceFonts(page)
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const shapeId = await page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const ink = ed.getCurrentPageShapes().find(shape => shape.type === 'draw')!
        ed.updateShape({ id: ink.id, type: 'draw', opacity: 0.5 })
        return ink.id
    })
    await appendToDeviceText(page, 'a')
    const opacity = await page.evaluate((id) => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        return ed.getShape(id)?.opacity
    }, shapeId)
    expect(opacity).toBe(1)
})

test('a tablet END-anchor follows the last explicit line without rewriting ink', async ({ page, request }) => {
    const { RmDocument, crdtId, linearizeRootText, setParagraphStyle } = await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const id = crypto.randomUUID()
    const endpoint = `/api/documents/${DOC}/pages/${id}/rm`
    const { first } = await anchoredReflowPushes()
    const seeded = RmDocument.parse(first as never)
    setParagraphStyle(seeded, crdtId(0, 0), 2, { authorUuid: DEVICE_AUTHOR })
    const native = (doc: InstanceType<typeof RmDocument>) => doc.blocks.flatMap(b =>
        b.type === 'sceneLineItem' && b.line && b.deletedLength === 0 ? [b.line.points] : [])
    const initial = native(seeded)
    const rawY = Math.min(...initial[0]!.map(p => p.y))
    const rootY = seeded.tree().rootText!.posY
    expect((await request.put(endpoint, { data: Buffer.from(seeded.serialize()) })).ok()).toBe(true)
    const y = () => page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        return ed?.getCurrentPageShapes().find(shape => shape.type === 'draw')?.y
    })
    const open = async () => {
        await page.goto(`/app/${DOC}/${id}`)
        await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 30_000 })
    }
    const readWire = async () => RmDocument.parse(new Uint8Array(await (await request.get(endpoint)).body()) as never)
    const paragraphs = async () => linearizeRootText((await readWire()).tree().rootText!).length
    const headingY = (rawY + rootY + 63.203125) * RM_SCALE
    const firstBlankY = (rawY + rootY + 100 + 33.59375) * RM_SCALE
    await open()
    await expect.poll(y).toBeCloseTo(headingY, 1)
    await appendToDeviceText(page, '\n')
    await expect.poll(paragraphs).toBe(2)
    await expect.poll(y).toBeCloseTo(headingY, 1)
    await appendToDeviceText(page, '\n')
    await expect.poll(paragraphs).toBe(3)
    await expect.poll(y).toBeCloseTo(firstBlankY, 1)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const after = await readWire()
    expect(native(after)).toEqual(initial)
    expect(after.anchoredGroups()).toEqual(seeded.anchoredGroups())
    await open()
    await expect.poll(y).toBeCloseTo(firstBlankY, 1)
})

test('layer visibility reaches native ink and images below a nested group', async ({ page, request }) => {
    await page.setViewportSize({ width: 1600, height: 900 })
    const { RmDocument, crdtId, crdtIdEquals, lww, uuidToBytesLE } = await import('../packages/rm-format/src/index')
    const opts = { authorUuid: DEVICE_AUTHOR }
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    const layer = doc.layers()[0]!.nodeId
    const group = doc.createLayer('Nested group', opts)
    const link = doc.blocks.find(block =>
        block.type === 'sceneGroupItem' && block.nodeId && crdtIdEquals(block.nodeId, group))
    if (link?.type !== 'sceneGroupItem') throw new Error('missing nested group link')
    link.parentId = layer
    const { first } = await anchoredReflowPushes()
    const stroke = RmDocument.parse(first as never).blocks.find(block => block.type === 'sceneLineItem')
    if (stroke?.type !== 'sceneLineItem' || !stroke.line) throw new Error('missing stroke')
    doc.appendLine(stroke.line, { ...opts, parentId: group })
    const uuid = crypto.randomUUID()
    const filename = `${uuid}.png`
    const stamp = crdtId(doc.resolveAuthor(DEVICE_AUTHOR), doc.maxClock() + 1)
    doc.appendImage({
        kind: 'image', uuid: lww(stamp, uuidToBytesLE(uuid)), timestamp: stamp,
        vertices: [10, 20, 0, 0, 110, 20, 1, 0, 110, 100, 1, 1, 10, 100, 0, 1],
        indices: [0, 1, 2, 2, 3, 0], filename: null,
    }, { ...opts, parentId: group })
    doc.blocks.push({
        type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: new Uint8Array(),
        images: [{ uuid, filename: lww(stamp, filename), flags: lww(stamp, new Uint8Array([17, 0])) }],
    })
    const id = crypto.randomUUID()
    const endpoint = `/api/documents/${DOC}/pages/${id}`
    expect((await request.put(`${endpoint}/assets/${filename}`, { data: await readFile('fixtures/test-photo.png') })).ok()).toBe(true)
    expect((await request.put(`${endpoint}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const opacities = () => page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor: Editor }).__weftEditor
        return Object.fromEntries(ed.getCurrentPageShapes()
            .filter(shape => shape.type === 'draw' || shape.type === 'image')
            .map(shape => [shape.type, shape.opacity]))
    })
    await expect.poll(opacities).toEqual({ draw: 1, image: 1 })
    await page.getByTestId('layers-toggle').click()
    const eye = page.getByTestId('layer-eye-Layer 1')
    await eye.click()
    await expect.poll(opacities).toEqual({ draw: 0, image: 0 })
    await expect.poll(async () => {
        const saved = await request.get(`${endpoint}/rm`)
        return RmDocument.parse(new Uint8Array(await saved.body()) as never).layers()[0]?.visible
    }).toBe(false)
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect.poll(opacities).toEqual({ draw: 0, image: 0 })
    await page.getByTestId('layers-toggle').click()
    await eye.click()
    await expect.poll(opacities).toEqual({ draw: 1, image: 1 })
})

test('native emoji compounds have one SVG position and preserve the following text origin', async ({ page, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const samples = ['😀', '❤️', '👍🏽', '👩‍💻', '🇮🇳']
    const id = crypto.randomUUID()
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc)
    insertText(doc, null, samples.map(emoji => 'A' + emoji + 'B').join('\n'), { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, {
        data: Buffer.from(doc.serialize()),
    })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    const text = page.locator('.tl-shape[data-shape-type="device-text"] svg text')
    await expect(text).toHaveText(samples.flatMap(emoji => ['A', emoji, 'B']), { timeout: 30_000 })
    await page.evaluate(() => document.fonts.ready)
    const positions = await text.evaluateAll((nodes, scale) => {
        const canvas = document.createElement('canvas').getContext('2d')!
        const elements = nodes as SVGTextElement[]
        return elements.filter((_, index) => index % 3 === 1).map((emoji, index) => {
            const following = elements[index * 3 + 2]!
            const fontSize = Number(emoji.getAttribute('font-size'))
            const family = emoji.getAttribute('font-family')
            canvas.font = `${emoji.getAttribute('font-weight') ?? 400} ${fontSize * scale}px ${family}`
            const x = emoji.x.baseVal
            return {
                positions: x.numberOfItems,
                width: canvas.measureText(emoji.textContent!).width / scale,
                advance: following.x.baseVal.getItem(0).value - x.getItem(0).value,
                baseline: following.y.baseVal.getItem(0).value - emoji.y.baseVal.getItem(0).value,
                boundsWidth: emoji.getBBox().width,
            }
        })
    }, RM_SCALE)
    for (const position of positions) {
        expect(position.positions).toBe(1)
        expect(position.advance).toBeCloseTo(position.width, 3)
        expect(position.baseline).toBe(0)
        expect(position.boundsWidth).toBeGreaterThan(0)
    }
})
