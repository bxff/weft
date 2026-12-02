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
                // Shaped scripts reach Canvas in runs. Give each matching
                // source glyph the injected advance even when the run grows.
                const count = text.split(fakeGlyph).length - 1
                if (count && (this.font.includes('RM Noto Sans') || this.font.includes('Weft Arabic'))) {
                    Object.defineProperty(metrics, 'width', { value: count * (settled ? 320 : 5) })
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
    const bytes = await readFile('fixtures/mako-p1.rm')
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
    insertText(doc, null, 'ب ب ب ب ب ب ', { authorUuid: DEVICE_AUTHOR })
    const id = crypto.randomUUID()
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await delayDeviceFonts(page, 'ب')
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
    const headingY = (rawY + rootY + 63.1875) * RM_SCALE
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

// SVG font-family is a CSS family name. The renderer quotes multi-word
// names so that explicit fallback faces and missing-glyph faces parse alike.
const emojiTspan = "tspan[font-family='\"RM Noto Emoji\"']"

test('native emoji compounds have one SVG position and preserve the following text origin', async ({ page, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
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
    await expect(text.locator(emojiTspan)).toHaveCount(samples.length, { timeout: 30_000 })
    await expect(text).toHaveText(samples.flatMap(emoji => ['A', emoji, 'B']))
    const positions = await text.evaluateAll(nodes => {
        const elements = nodes as SVGTextElement[]
        return elements.filter((_, index) => index % 3 === 1).map((emoji, index) => {
            const following = elements[index * 3 + 2]!
            const x = emoji.x.baseVal
            return {
                positions: x.numberOfItems,
                advance: following.x.baseVal.getItem(0).value - x.getItem(0).value,
                baseline: following.y.baseVal.getItem(0).value - emoji.y.baseVal.getItem(0).value,
                lineY: emoji.y.baseVal.getItem(0).value,
                boundsWidth: emoji.getBBox().width,
            }
        })
    })
    expect(positions.map(position => position.lineY)).toEqual([33.6875, 103.234375, 172.78125, 242.328125, 311.875])
    for (const position of positions) {
        expect(position.positions).toBe(1)
        expect(position.advance).toBeCloseTo(40.625, 3)
        expect(position.baseline).toBe(0)
        expect(position.boundsWidth).toBeGreaterThan(0)
    }
})

test('live editor keeps cumulative native emoji positions across a long line', async ({ page, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const emoji = '👍🏽'
    const count = 48
    const source = 'A' + emoji.repeat(count) + 'B'
    const id = crypto.randomUUID()
    const endpoint = '/api/documents/' + DOC + '/pages/' + id + '/rm'
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc)
    doc.rootTextBlock!.text.width = 2500
    insertText(doc, null, source, { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(endpoint, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column.locator('svg text[data-weft-emoji]')).toHaveCount(count, { timeout: 30_000 })

    await page.evaluate(() => {
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .setEditingShape('shape:device-text' as TLShapeId)
    })
    const editable = column.locator('.ProseMirror p')
    await expect(editable).toHaveText(source)
    const positions = await editable.evaluate((paragraph, emoji) => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const zoom = editor.getZoomLevel()
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
        const origins: { x: number; y: number }[] = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (let offset = 0; offset < node.textContent!.length;) {
                const part = node.textContent!.startsWith(emoji, offset) ? emoji : node.textContent![offset]!
                if (part === emoji || part === 'B') {
                    const range = document.createRange()
                    range.setStart(node, offset)
                    range.setEnd(node, offset + part.length)
                    const { left, top } = range.getBoundingClientRect()
                    origins.push({ x: left, y: top })
                }
                offset += part.length
            }
        }
        return origins.map(({ x, y }) => ({ x: (x - origins[0]!.x) / zoom, y }))
    }, emoji)
    expect(positions).toHaveLength(count + 1)
    const drift = positions.map(({ x }, index) => x - index * 40.625 * RM_SCALE)
    expect(Math.max(...drift.map(Math.abs))).toBeLessThan(0.02)
})

test('wrapped RTL emoji keeps the embedding of the native paragraph', async ({ page, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const source = 'אבג A👍🏽B דהו'
    const id = crypto.randomUUID()
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc, { width: 125 })
    insertText(doc, null, source, { authorUuid: DEVICE_AUTHOR })
    expect((await request.put('/api/documents/' + DOC + '/pages/' + id + '/rm', {
        data: Buffer.from(doc.serialize()),
    })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const rows = page.locator('.tl-shape[data-shape-type="device-text"] svg g[text-rendering] > g')
    const emoji = rows.nth(1).locator(emojiTspan)
    await expect(emoji).toHaveText('👍🏽', { timeout: 30_000 })
    const positions = await rows.nth(1).evaluate((row, selector) => {
        const parts = [...row.querySelectorAll('tspan')] as SVGTSpanElement[]
        const thumb = row.querySelector<SVGTSpanElement>(selector)!
        const following = parts.find(part => part.textContent?.startsWith('B'))!
        return [thumb.getStartPositionOfChar(0).x, following.getStartPositionOfChar(0).x]
    }, emojiTspan)
    expect(positions[1]! - positions[0]!).toBeCloseTo(40.625, 3)
})

test('wrapped mixed-direction numbers retain the previous Arabic context', async ({ page, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const id = crypto.randomUUID()
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc, { width: 210 })
    insertText(doc, null, 'A שלום سلام 123 שלום سلام Z', { authorUuid: DEVICE_AUTHOR })
    expect((await request.put('/api/documents/' + DOC + '/pages/' + id + '/rm', {
        data: Buffer.from(doc.serialize()),
    })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const text = page.locator('.tl-shape[data-shape-type="device-text"] svg text[direction]').nth(1)
    await expect(text).toContainText('123 שלום سلام', { timeout: 30_000 })
    const origin = await text.evaluate(node => {
        const digits = Array.from(node.querySelectorAll('tspan')).find(part =>
            !part.children.length && part.textContent?.startsWith('123')) as SVGTSpanElement
        return digits.getStartPositionOfChar(0).x
    })
    expect(origin).toBeGreaterThan(145)
    expect(origin).toBeLessThan(155)
})

test('a qualified keycap suppresses the primary kern on a wrapped RTL line', async ({ page, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const id = crypto.randomUUID()
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc, { width: 125 })
    insertText(doc, null, 'אבג A*⃣B דהו\nאבג A*️⃣B דהו', { authorUuid: DEVICE_AUTHOR })
    expect((await request.put('/api/documents/' + DOC + '/pages/' + id + '/rm', {
        data: Buffer.from(doc.serialize()),
    })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const texts = page.locator('.tl-shape[data-shape-type="device-text"] svg text[direction]')
    await expect(texts.locator(emojiTspan)).toHaveCount(2, { timeout: 30_000 })
    const origin = (row: number) => texts.nth(row).evaluate(node => {
        const text = node as SVGTextElement
        return text.getStartPositionOfChar(text.textContent!.indexOf('A')).x
    })
    expect(await origin(1)).toBeCloseTo(26.4375, 3)
    expect(await origin(4)).toBeCloseTo(24.90625, 3)
})

test('the editor reserves the native advance of each glyph in a joined emoji', async ({ page, request }) => {
    const { RmDocument, createRootText, insertText, crdtId, setParagraphStyle, encodeStyleExtra } =
        await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const author = { authorUuid: DEVICE_AUTHOR }
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc, { width: 936 })
    insertText(doc, null, 'Q🦊️Q👩‍❤️‍💋‍👨Q🦊Q', author)
    setParagraphStyle(doc, crdtId(0, 0), 1, { ...author, extra: encodeStyleExtra({ size: 3 }) })
    const id = crypto.randomUUID()
    const route = '/api/documents/' + DOC + '/pages/' + id + '/rm'
    expect((await request.put(route, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column.locator('svg text[data-weft-emoji]')).toHaveCount(3)
    await page.evaluate(() => {
        (window as unknown as { __weftEditor: Editor }).__weftEditor.setEditingShape('shape:device-text' as TLShapeId)
    })
    const editable = column.locator('.ProseMirror')
    await expect(editable).toBeVisible()
    await expect.poll(() => editable.evaluate((element, rmScale) => {
        const scale = (window as unknown as { __weftEditor: Editor }).__weftEditor.getZoomLevel() * rmScale
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        const markers: DOMRect[] = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.textContent ?? ''
            for (let i = 0; i < text.length; i++) {
                if (text[i] !== 'Q') continue
                const range = document.createRange()
                range.setStart(node, i)
                range.setEnd(node, i + 1)
                markers.push(range.getBoundingClientRect())
            }
        }
        return markers.slice(1).map((marker, i) => Math.round((marker.left - markers[i]!.right) * 64 / scale))
    }, RM_SCALE)).toEqual([3737, 4 * 3737, 3737])
})

test('stock keycap paint preserves the authored grapheme and neighboring edits', async ({ page, request }) => {
    const { createRootText, insertFormatCode, insertText, linearizeRootText, RmDocument, rootTextCharPositions } =
        await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const keycap = '1️⃣'
    const rainbow = '🏳️‍🌈'
    const source = 'A' + keycap + rainbow + 'B'
    const id = crypto.randomUUID()
    const endpoint = '/api/documents/' + DOC + '/pages/' + id + '/rm'
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    const author = { authorUuid: DEVICE_AUTHOR }
    createRootText(doc)
    insertText(doc, null, source, author)
    const last = rootTextCharPositions(doc.tree().rootText!).at(-1)!.id
    insertFormatCode(doc, null, 1, author)
    insertFormatCode(doc, last, 2, author)
    expect((await request.put(endpoint, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const painted = column.locator('svg text[data-weft-emoji]')
    await expect(painted).toHaveCount(2, { timeout: 30_000 })
    await expect(painted.first().locator('tspan')).toHaveText(['1', '⃣'])
    const svgKeycapAdvance = await painted.first().evaluate(node => {
        const keycap = node as SVGTextElement
        const next = keycap.nextElementSibling as SVGTextElement
        return next.x.baseVal.getItem(0).value - keycap.x.baseVal.getItem(0).value
    })

    await page.evaluate(() => {
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .setEditingShape('shape:device-text' as TLShapeId)
    })
    const editable = column.locator('.ProseMirror p')
    const composites = editable.locator('.weft-emoji-components')
    await expect(composites).toHaveText([keycap, rainbow])
    const keycapStyle = await composites.first().evaluate(node => ({
        width: parseFloat(getComputedStyle(node).width),
        firstWeight: getComputedStyle(node, '::before').fontWeight,
        secondFamily: getComputedStyle(node, '::after').fontFamily,
    }))
    expect(keycapStyle.width).toBeCloseTo(svgKeycapAdvance * RM_SCALE, 1)
    expect(keycapStyle.firstWeight).toBe('700')
    expect(keycapStyle.secondFamily).toContain('RM Noto Emoji')
    await composites.first().evaluate(node => {
        const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()!
        document.getSelection()!.collapse(text, text.textContent!.length)
    })
    await page.keyboard.insertText('X')
    await expect(editable).toHaveText('A' + keycap + 'X' + rainbow + 'B')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect.poll(async () => {
        const restored = RmDocument.parse(await (await request.get(endpoint)).body())
        return linearizeRootText(restored.tree().rootText!)[0]!.spans.map(span => span.text).join('')
    }).toBe('A' + keycap + 'X' + rainbow + 'B')
    await page.reload()
    await expect(painted).toHaveCount(2)
})

test('editable unqualified keycaps and missing glyphs retain native positions and source', async ({ page, request }) => {
    const { createRootText, insertText, linearizeRootText, RmDocument } =
        await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const keycap = '*⃣'
    const missing = '🫩'
    const source = 'A' + keycap + 'Q\nQ' + missing + 'Q'
    const id = crypto.randomUUID()
    const endpoint = '/api/documents/' + DOC + '/pages/' + id + '/rm'
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc)
    insertText(doc, null, source, { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(endpoint, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column.locator('svg text[data-weft-emoji]')).toHaveCount(1, { timeout: 30_000 })
    await expect(column.locator('svg text[data-weft-missing]')).toHaveAttribute('aria-label', missing)
    await page.evaluate(() => {
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .setEditingShape('shape:device-text' as TLShapeId)
    })
    const composite = column.locator('.ProseMirror .weft-emoji-components')
    await expect(composite).toHaveText([keycap, missing])
    const observed = await composite.evaluateAll(elements => {
        const zoom = (window as unknown as { __weftEditor: Editor }).__weftEditor.getZoomLevel()
        const start = document.createRange()
        start.selectNodeContents(elements[0]!.parentElement!.firstChild!)
        const bounds = elements[0]!.getBoundingClientRect()
        const missingBounds = elements[1]!.getBoundingClientRect()
        return [(bounds.left - start.getBoundingClientRect().left) / zoom, missingBounds.width / zoom]
    })
    expect(observed[0]!).toBeCloseTo(19.234375 * RM_SCALE, 2)
    expect(observed[1]!).toBeCloseTo(18.640625 * RM_SCALE, 2)
    await composite.nth(1).evaluate(node => {
        const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()!
        document.getSelection()!.collapse(text, text.textContent!.length)
    })
    await page.keyboard.insertText('X')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect.poll(async () => {
        const restored = RmDocument.parse(await (await request.get(endpoint)).body())
        return linearizeRootText(restored.tree().rootText!).map(p => p.spans.map(span => span.text).join(''))
    }).toEqual(['A' + keycap + 'Q', 'Q' + missing + 'XQ'])
})

test('emoji wrapping preserves native stroke and anchor data across typing and reload', async ({ page, request }) => {
    const { deleteText, insertText, linearizeRootText, RmDocument, rootTextCharPositions } =
        await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const emoji = '👍🏽'
    const inserted = '👩‍💻'
    const firstEmojiTailLength = 2
    const prefix = 'R4 A '
    const source = prefix + emoji.repeat(8) + ' B'
    const { first } = await anchoredReflowPushes()
    const fixture = RmDocument.parse(first as never)
    const root = fixture.rootTextBlock!.text
    deleteText(fixture, rootTextCharPositions(root).map(({ id }) => id))
    root.width = 245
    insertText(fixture, null, source, { authorUuid: DEVICE_AUTHOR })
    const byOffset = (at: number) => rootTextCharPositions(root)
        .find(({ offset, deleted }) => offset === at && !deleted)!
    const boundary = prefix.length + emoji.length
    const left = byOffset(boundary - firstEmojiTailLength).surrogateTail!
    const right = byOffset(boundary).id
    const target = byOffset(prefix.length + 3 * emoji.length)
    const group = fixture.blocks.find(block => block.type === 'treeNode' && block.anchorId)
    if (group?.type !== 'treeNode' || !group.anchorId) throw new Error('missing native anchor')
    group.anchorId.value = target.id

    const id = crypto.randomUUID()
    const endpoint = '/api/documents/' + DOC + '/pages/' + id + '/rm'
    expect((await request.put(endpoint, { data: Buffer.from(fixture.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const status = page.getByTestId('sync-status')
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const lines = () => column.locator('g[text-rendering="geometricPrecision"] > g')
        .allTextContents().then(values => values.map(value => value.trimEnd()))
    const inkY = () => page.evaluate(() =>
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .getCurrentPageShapes().find(shape => shape.type === 'draw')!.y)
    const raw = async () => RmDocument.parse(await (await request.get(endpoint)).body())
    const points = (doc: InstanceType<typeof RmDocument>) => doc.blocks.flatMap(block =>
        block.type === 'sceneLineItem' && block.line && !block.deletedLength ? [block.line.points] : [])

    await expect(column.locator(emojiTspan)).toHaveCount(8)
    await expect.poll(lines).toEqual([prefix + emoji.repeat(4), emoji.repeat(4) + ' B'])
    await expect(status).toHaveText('synced')
    const before = await raw()
    const beforeY = await inkY()
    // The stock Noto Emoji fallback raises the first body baseline by 0.09375 ink.
    const expectedY = (Math.min(...points(before)[0]!.map(point => point.y)) + root.posY + 33.6875) * RM_SCALE
    expect(beforeY).toBeCloseTo(expectedY, 2)

    await page.evaluate(() => {
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .setEditingShape('shape:device-text' as TLShapeId)
    })
    const editable = column.locator('.ProseMirror p')
    await expect(editable).toHaveText(source)
    await editable.evaluate((paragraph, offset) => {
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
        let remaining = offset
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const length = text.textContent!.length
            if (remaining <= length) {
                document.getSelection()!.collapse(text, remaining)
                return
            }
            remaining -= length
        }
        throw new Error('missing editable text position')
    }, boundary)
    await page.keyboard.insertText(inserted)
    await page.keyboard.press('Escape')

    await expect.poll(lines).toEqual([prefix + emoji + inserted + emoji.repeat(2), emoji.repeat(5) + ' B'])
    await expect(status).toHaveText('synced')
    const afterY = await inkY()
    const after = await raw()
    expect(linearizeRootText(after.tree().rootText!).map(p => p.spans.map(s => s.text).join(''))).toEqual([
        prefix + emoji + inserted + emoji.repeat(7) + ' B',
    ])
    expect(after.rootTextBlock!.textItems.find(item => item.value === inserted)).toMatchObject({
        leftId: left,
        rightId: right,
    })
    expect(points(after)).toEqual(points(before))
    expect(after.anchoredGroups()).toEqual(before.anchoredGroups())

    await page.reload()
    await expect.poll(lines).toEqual([prefix + emoji + inserted + emoji.repeat(2), emoji.repeat(5) + ' B'])
    await expect.poll(inkY).toBeCloseTo(afterY, 2)
})

function placeCaretAtEnd(paragraph: Element) {
    const end = document.createRange()
    end.selectNodeContents(paragraph)
    end.collapse(false)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(end)
}

test('discretionary wraps preserve hidden text, native ink, and the stock anchors across edits', async ({ page, request }) => {
    const { deleteText, insertText, linearizeRootText, RmDocument, rootTextCharPositions } =
        await import('../packages/rm-format/src/index')
    const source = 'aaaaaa\u00adbbbbbb\u200bcccccc'
    const { first } = await anchoredReflowPushes()
    const fixture = RmDocument.parse(first as never)
    const root = fixture.rootTextBlock!.text
    deleteText(fixture, rootTextCharPositions(root).map(({ id }) => id))
    root.width = 175
    insertText(fixture, null, source, { authorUuid: DEVICE_AUTHOR })
    const target = rootTextCharPositions(root).find(p => !p.deleted && p.offset === source.indexOf('b'))!
    const group = fixture.blocks.find(block => block.type === 'treeNode' && block.anchorId)
    if (group?.type !== 'treeNode' || !group.anchorId) throw new Error('missing native anchor')
    group.anchorId.value = target.id

    const id = crypto.randomUUID()
    const endpoint = '/api/documents/' + DOC + '/pages/' + id + '/rm'
    expect((await request.put(endpoint, { data: Buffer.from(fixture.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const status = page.getByTestId('sync-status')
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const lines = () => column.locator('g[text-rendering="geometricPrecision"] > g').allTextContents()
    const inkY = () => page.evaluate(() =>
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .getCurrentPageShapes().find(shape => shape.type === 'draw')!.y)
    const raw = async () => RmDocument.parse(await (await request.get(endpoint)).body())
    const ink = (doc: InstanceType<typeof RmDocument>) =>
        doc.blocks.flatMap(block => block.type === 'sceneLineItem' && block.line && !block.deletedLength
            ? [block.line.points] : [])

    await expect.poll(lines).toEqual(['aaaaaa-', 'bbbbbb', 'cccccc'])
    await expect(status).toHaveText('synced')
    const before = await raw()
    const originalInkY = await inkY()

    await page.evaluate(() => {
        (window as unknown as { __weftEditor: Editor }).__weftEditor
            .setEditingShape('shape:device-text' as TLShapeId)
    })
    const editable = column.locator('.ProseMirror p')
    await expect(editable).toHaveText(source)
    await editable.evaluate(placeCaretAtEnd)
    await page.keyboard.insertText('X')
    await page.keyboard.press('Escape')
    await expect.poll(lines).toEqual(['aaaaaa-', 'bbbbbb', 'ccccccX'])
    await expect(status).toHaveText('synced')
    const after = await raw()
    expect(linearizeRootText(after.tree().rootText!)[0]!.spans.map(span => span.text).join('')).toBe(source + 'X')
    expect(after.anchoredGroups()).toEqual(before.anchoredGroups())
    expect(ink(after)).toEqual(ink(before))
    await expect.poll(inkY).toBeCloseTo(originalInkY, 4)
    await page.reload()
    await expect.poll(lines).toEqual(['aaaaaa-', 'bbbbbb', 'ccccccX'])
    await expect.poll(inkY).toBeCloseTo(originalInkY, 4)
})

test.describe('RTL text editing', () => {
    test.use({ serviceWorkers: 'block' })

    test('live native line breaks preserve the embedding of leading neutral symbols', async ({ page, request }) => {
        const { createRootText, insertText, linearizeRootText, RmDocument } = await import('../packages/rm-format/src/index')
        const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
        const text = 'שלום 한＃漢 אבג'
        const id = crypto.randomUUID()
        const path = '/api/documents/' + DOC + '/pages/' + id + '/rm'
        const doc = RmDocument.empty(DEVICE_AUTHOR)
        createRootText(doc, { width: 126 })
        insertText(doc, null, text, { authorUuid: DEVICE_AUTHOR })
        expect((await request.put(path, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
        await page.goto('/app/' + DOC + '/' + id)
        const column = page.locator('.tl-shape[data-shape-type="device-text"]')
        const rows = column.locator('svg text[direction]')
        await expect(rows).toHaveCount(3)
        const glyphs = ['＃', '漢']
        const savedOrigins = await rows.nth(1).evaluate((node, chars) => {
            const text = node as SVGTextElement
            return chars.map(ch => text.getStartPositionOfChar(text.textContent!.indexOf(ch)).x)
        }, glyphs)
        expect(savedOrigins).toEqual([58, 90])

        await page.evaluate(() => {
            (window as unknown as { __weftEditor: Editor }).__weftEditor
                .setEditingShape('shape:device-text' as TLShapeId)
        })
        const p = column.locator('.ProseMirror p')
        await expect(p).toHaveText(text)
        const liveOrigins = () => p.evaluate((node, { chars, rmScale }) => {
            const scale = (window as unknown as { __weftEditor: Editor }).__weftEditor.getZoomLevel() * rmScale
            const left = node.getBoundingClientRect().left
            const origins: Record<string, number> = {}
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
            for (let child = walker.nextNode(); child; child = walker.nextNode()) {
                for (const char of chars) {
                    const start = child.textContent!.indexOf(char)
                    if (start < 0) continue
                    const range = document.createRange()
                    range.setStart(child, start)
                    range.setEnd(child, start + char.length)
                    origins[char] = (range.getBoundingClientRect().left - left) / scale
                }
            }
            return chars.map(char => Math.round(origins[char]! * 64) / 64)
        }, { chars: glyphs, rmScale: RM_SCALE })
        await expect.poll(liveOrigins).toEqual(savedOrigins)

        await p.evaluate(placeCaretAtEnd)
        await page.keyboard.insertText(' ד')
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const saved = RmDocument.parse(await (await request.get(path)).body())
        expect(linearizeRootText(saved.tree().rootText!)[0]!.spans.map(span => span.text).join('')).toBe(text + ' ד')
    })

    test('native RTL stays right-aligned through editing and reload', async ({ page, request }) => {
        const { deleteText, insertText, linearizeRootText, RmDocument, rootTextCharPositions } =
            await import('../packages/rm-format/src/index')
        const source = 'שלום שלום'
        const { first } = await anchoredReflowPushes()
        const fixture = RmDocument.parse(first as never)
        const root = fixture.rootTextBlock!.text
        deleteText(fixture, rootTextCharPositions(root).map(({ id }) => id))
        root.width = 100
        insertText(fixture, null, source, { authorUuid: DEVICE_AUTHOR })
        const anchor = fixture.blocks.find(block => block.type === 'treeNode' && block.anchorId)
        if (anchor?.type !== 'treeNode' || !anchor.anchorId) throw new Error('missing native anchor')
        anchor.anchorId.value = rootTextCharPositions(root).find(p => !p.deleted)!.id

        const id = crypto.randomUUID()
        const path = '/api/documents/' + DOC + '/pages/' + id + '/rm'
        expect((await request.put(path, { data: Buffer.from(fixture.serialize()) })).ok()).toBe(true)
        await page.goto('/app/' + DOC + '/' + id)
        const status = page.getByTestId('sync-status')
        const column = page.locator('.tl-shape[data-shape-type="device-text"]')
        const rows = () => column.locator('g[text-rendering="geometricPrecision"] > g > text')
            .evaluateAll(nodes => nodes.map(node => [node.textContent, node.getAttribute('direction'), Number(node.getAttribute('x'))]))
        const expected = [['שלום', 'rtl', 96], ['שלום', 'rtl', 96]]
        await expect.poll(rows).toEqual(expected)
        await expect(status).toHaveText('synced')
        const inkY = () => page.evaluate(() => (window as unknown as { __weftEditor: Editor }).__weftEditor
            .getCurrentPageShapes().find(shape => shape.type === 'draw')!.y)
        const beforeY = await inkY()
        const before = RmDocument.parse(await (await request.get(path)).body())

        await page.evaluate(() => {
            (window as unknown as { __weftEditor: Editor }).__weftEditor
                .setEditingShape('shape:device-text' as TLShapeId)
        })
        const p = column.locator('.ProseMirror p')
        await expect(p).toHaveCSS('direction', 'rtl')
        await p.evaluate(placeCaretAtEnd)
        await page.keyboard.insertText(' עולם')
        await page.keyboard.press('Escape')

        const withEdit = [...expected, ['עולם', 'rtl', 96]]
        await expect.poll(rows).toEqual(withEdit)
        await expect(status).toHaveText('synced')
        const savedBytes = await (await request.get(path)).body()
        const saved = RmDocument.parse(savedBytes)
        expect(linearizeRootText(saved.tree().rootText!)[0]!.spans.map(s => s.text).join('')).toBe(source + ' עולם')
        expect(saved.anchoredGroups()).toEqual(before.anchoredGroups())
        await expect.poll(inkY).toBeCloseTo(beforeY, 4)
        await page.reload()
        await expect.poll(rows).toEqual(withEdit)
        await expect.poll(inkY).toBeCloseTo(beforeY, 4)
    })
})

test.describe('fallback line geometry', () => {
    test.use({ serviceWorkers: 'block' })

    test('a fallback glyph moves later ink by the same line-box delta through reload', async ({ page, request }) => {
        const { deleteText, insertText, linearizeRootText, RmDocument, rootTextCharPositions } =
            await import('../packages/rm-format/src/index')
        const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
        const source = 'aaaQ bbbQ cccQ'
        const { first } = await anchoredReflowPushes()
        const fixture = RmDocument.parse(first as never)
        const root = fixture.rootTextBlock!.text
        deleteText(fixture, rootTextCharPositions(root).map(p => p.id))
        root.width = 130
        insertText(fixture, null, source, { authorUuid: DEVICE_AUTHOR })
        const target = rootTextCharPositions(root).find(p => !p.deleted && p.offset === source.indexOf('c'))!
        const group = fixture.blocks.find(block => block.type === 'treeNode' && block.anchorId)
        if (group?.type !== 'treeNode' || !group.anchorId) throw new Error('missing native anchor')
        group.anchorId.value = target.id

        const id = crypto.randomUUID()
        const path = '/api/documents/' + DOC + '/pages/' + id + '/rm'
        expect((await request.put(path, { data: Buffer.from(fixture.serialize()) })).ok()).toBe(true)
        await page.goto('/app/' + DOC + '/' + id)
        const column = page.locator('.tl-shape[data-shape-type="device-text"]')
        const rows = () => column.locator('g[text-rendering="geometricPrecision"] > g')
            .allTextContents().then(lines => lines.map(line => line.trimEnd()))
        const inkY = () => page.evaluate(() =>
            (window as unknown as { __weftEditor: Editor }).__weftEditor
                .getCurrentPageShapes().find(shape => shape.type === 'draw')!.y)
        await expect.poll(rows).toEqual(['aaaQ', 'bbbQ', 'cccQ'])
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const beforeY = await inkY()
        const before = RmDocument.parse(await (await request.get(path)).body())

        await page.evaluate(() => {
            (window as unknown as { __weftEditor: Editor }).__weftEditor
                .setEditingShape('shape:device-text' as TLShapeId)
        })
        const edit = column.locator('.ProseMirror p')
        await expect(edit).toHaveText(source)
        await edit.evaluate((paragraph, offset) => {
            const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
            for (let text = walker.nextNode(); text; text = walker.nextNode()) {
                const length = text.textContent!.length
                if (offset < length) {
                    document.getSelection()!.setBaseAndExtent(text, offset, text, offset + 1)
                    return
                }
                offset -= length
            }
            throw new Error('missing editable text position')
        }, source.indexOf('b'))
        await page.keyboard.insertText('ب')
        await page.keyboard.press('Escape')

        const expected = ['aaaQ', 'بbbQ', 'cccQ']
        await expect.poll(rows).toEqual(expected)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const savedBytes = await (await request.get(path)).body()
        const saved = RmDocument.parse(savedBytes)
        expect(linearizeRootText(saved.tree().rootText!)[0]!.spans.map(s => s.text).join('')).toBe(expected.join(' '))
        expect(saved.anchoredGroups()).toEqual(before.anchoredGroups())
        await expect.poll(inkY).toBeCloseTo(beforeY + 30 * RM_SCALE, 4)
        await page.reload()
        await expect.poll(rows).toEqual(expected)
        await expect.poll(inkY).toBeCloseTo(beforeY + 30 * RM_SCALE, 4)
    })
})

for (const separator of [' ', '\n']) {
    const kind = separator === ' ' ? 'soft wraps' : 'paragraph breaks'
    test(`the live editor preserves cumulative body line spacing across 80 ${kind}`, async ({ page, request }) => {
        const { RmDocument, createRootText, insertText } = await import('../packages/rm-format/src/index')
        const doc = RmDocument.empty(DEVICE_AUTHOR)
        createRootText(doc, { width: 100, posX: -360, posY: 240 })
        insertText(doc, null, Array(80).fill('aaQ').join(separator), { authorUuid: DEVICE_AUTHOR })
        const id = crypto.randomUUID()
        const upload = await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })
        expect(upload.ok()).toBe(true)
        await page.goto(`/app/${DOC}/${id}`)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await page.evaluate(() => document.fonts.ready.then(() => undefined))
        const column = page.locator('.tl-shape[data-shape-type="device-text"]')
        const savedRows = column.locator('g[text-rendering="geometricPrecision"] > g')
        await expect(savedRows).toHaveCount(80)
        const baselines = await savedRows.evaluateAll(rows => rows.map(row => {
            const text = row.querySelector('text')!
            const origin = new DOMPoint(0, Number(text.getAttribute('y')))
            return origin.matrixTransform(text.getScreenCTM()!).y
        }))
        await page.evaluate(() => {
            const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
            editor.setEditingShape('shape:device-text' as TLShapeId)
        })
        const editable = column.locator('.ProseMirror')
        await expect(editable).toBeVisible()
        const tops = await editable.evaluate(root => {
            const lines: number[] = []
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                for (const match of node.textContent!.matchAll(/Q/g)) {
                    const range = document.createRange()
                    range.setStart(node, match.index!)
                    range.setEnd(node, match.index! + 1)
                    lines.push(range.getBoundingClientRect().top)
                }
            }
            return lines
        })
        expect(tops).toHaveLength(baselines.length)
        // Identical glyphs isolate cumulative displacement from font ascent.
        const errors = tops.map((top, i) => Math.abs(top - tops[0]! - (baselines[i]! - baselines[0]!)))
        expect(Math.max(...errors)).toBeLessThan(0.001)
    })
}

test('an exactly full native text frame retains its last glyph through projection and reload', async ({ page, request }) => {
    const { RmDocument, createRootText, insertText } = await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    // Seven full-em kana and the two frame insets. A round trip through
    // CSS pixels produces 231.99999999999997 ink units for this width.
    createRootText(doc, { width: 232, posX: -360, posY: 240 })
    insertText(doc, null, 'か'.repeat(10), { authorUuid: DEVICE_AUTHOR })
    const id = crypto.randomUUID()
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const rows = column.locator('g[text-rendering="geometricPrecision"] > g')
    for (const reopen of [false, true]) {
        if (reopen) await page.reload()
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect(rows).toHaveText(['か'.repeat(7), 'か'.repeat(3)])
        await expect.poll(() => page.evaluate(() => {
            const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
            const shape = editor.getShape('shape:device-text' as TLShapeId)
            if (shape?.type !== 'device-text') throw new Error('missing text frame')
            return shape.props.lines.map(line => line.w)
        })).toEqual([7, 3].map(n => n * 32 * RM_SCALE))
    }
})

test('editing preserves alphabetic baselines across native heading transitions', async ({ page, request }) => {
    const { RmDocument, crdtId, createRootText, encodeStyleExtra, insertText, rootTextCharPositions, setParagraphStyle } =
        await import('../packages/rm-format/src/index')
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    const sizes = [3, 1, 0, 2, 3, 0, 1, 3, 2, 0]
    createRootText(doc, { width: 936, posX: -360, posY: 240 })
    insertText(doc, null, sizes.map(() => 'Q').join('\n'), { authorUuid: DEVICE_AUTHOR })
    const starts = [crdtId(0, 0), ...rootTextCharPositions(doc.tree().rootText!)
        .filter(p => p.offset === -1).map(p => p.id)]
    sizes.forEach((size, i) => {
        if (size) setParagraphStyle(doc, starts[i]!, 1, { authorUuid: DEVICE_AUTHOR, extra: encodeStyleExtra({ size }) })
    })

    const id = crypto.randomUUID()
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const rows = column.locator('svg g[text-rendering="geometricPrecision"] > g > text')
    await expect(rows).toHaveCount(sizes.length)
    const saved = await rows.evaluateAll(nodes => nodes.map(t => {
        const baseline = t.getStartPositionOfChar(0)
        return baseline.matrixTransform(t.getScreenCTM()!).y
    }))
    await page.evaluate(() => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        editor.setEditingShape('shape:device-text' as TLShapeId)
    })
    const blocks = column.locator('.ProseMirror > :is(p, h1, h2, h3)')
    await expect(blocks).toHaveCount(sizes.length)
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    const live = await blocks.evaluateAll(nodes => nodes.map(block => {
        // An empty inline block sits with its bottom on the alphabetic baseline.
        const marker = document.createElement('span')
        marker.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline'
        block.append(marker)
        const y = marker.getBoundingClientRect().bottom
        marker.remove()
        return y
    }))
    // Normalize against the column origin in each view. tldraw composites its
    // editing container and SVG independently at the current camera position.
    const offsets = live.map((y, i) => (y - live[0]!) - (saved[i]! - saved[0]!))
    expect(Math.max(...offsets.map(Math.abs))).toBeLessThan(0.001)
})

test('editing across a Japanese soft wrap retains a single native paragraph', async ({ page, request }) => {
    const { RmDocument, createRootText, insertText, linearizeRootText } = await import('../packages/rm-format/src/index')
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    const source = '日本京都大阪東京'
    createRootText(doc, { width: 168 - 1 / 64, posX: -360, posY: 240 })
    insertText(doc, null, source, { authorUuid: DEVICE_AUTHOR })
    const id = crypto.randomUUID()
    const endpoint = `/api/documents/${DOC}/pages/${id}/rm`
    expect((await request.put(endpoint, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    const lines = column.locator('g[text-rendering="geometricPrecision"] > g')
    await expect(lines).toHaveText(['日本京都', '大阪東京'])
    await page.evaluate(() => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        editor.setEditingShape('shape:device-text' as TLShapeId)
    })
    const text = column.locator('.ProseMirror p')
    await expect(text).toBeVisible()
    const liveRows = () => text.evaluate(p => {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
        const rows: string[] = []
        let lastTop = -Infinity
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            for (let i = 0; i < n.textContent!.length; i++) {
                const range = document.createRange()
                range.setStart(n, i)
                range.setEnd(n, i + 1)
                const top = range.getBoundingClientRect().top
                if (Math.abs(top - lastTop) > 1) rows.push('')
                rows[rows.length - 1] += n.textContent![i]
                lastTop = top
            }
        }
        return rows
    })
    await expect.poll(liveRows).toEqual(['日本京都', '大阪東京'])
    const selection = await text.evaluate(p => {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
        const boxes: DOMRect[] = []
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            for (let i = 0; i < n.textContent!.length; i++) {
                const range = document.createRange()
                range.setStart(n, i)
                range.setEnd(n, i + 1)
                boxes.push(range.getBoundingClientRect())
            }
        }
        const from = boxes[3]!, through = boxes[4]!
        return { x1: from.left + from.width / 4, y1: from.top + from.height / 2,
            x2: through.right - through.width / 4, y2: through.top + through.height / 2 }
    })
    await page.mouse.move(selection.x1, selection.y1)
    await page.mouse.down()
    await page.mouse.move(selection.x2, selection.y2, { steps: 8 })
    await page.mouse.up()
    await expect.poll(() => page.evaluate(() => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor.getRichTextEditor()!
        const { doc, selection } = editor.state
        return doc.textBetween(selection.from, selection.to)
    })).toBe('都大')
    await page.keyboard.insertText('山')
    await expect.poll(liveRows).toEqual(['日本京山', '阪東京'])
    await page.keyboard.press('Escape')
    await expect(lines).toHaveText(['日本京山', '阪東京'])
    const storedParagraphs = async () => {
        const saved = RmDocument.parse(await (await request.get(endpoint)).body())
        return linearizeRootText(saved.tree().rootText!).map(p => p.spans.map(s => s.text).join(''))
    }
    await expect.poll(storedParagraphs).toEqual(['日本京山阪東京'])
    await page.reload()
    await expect(lines).toHaveText(['日本京山', '阪東京'])
})

test('an offline Latin notebook can introduce a Japanese glyph and preserve its position on reload', async ({ page, context, request }) => {
    const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
    const id = crypto.randomUUID()
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc)
    insertText(doc, null, 'Q', { authorUuid: DEVICE_AUTHOR })
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    const column = page.locator('[data-shape-type="device-text"]')
    const text = column.locator('g[text-rendering="geometricPrecision"] text')
    await expect(text).toHaveText('Q')
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    const protocol = await context.newCDPSession(page)
    await protocol.send('Network.clearBrowserCache')
    await protocol.detach()
    await context.setOffline(true)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(text).toHaveText('Q')
    await page.evaluate(() => (window as unknown as { __weftEditor: Editor }).__weftEditor.setEditingShape('shape:device-text' as TLShapeId))
    const paragraph = column.locator('.ProseMirror p')
    await expect(paragraph).toHaveText('Q')
    await column.locator('.ProseMirror').focus()
    await page.keyboard.press('End')
    await page.keyboard.insertText('日Q')
    await expect(paragraph).toHaveText('Q日Q')
    await page.keyboard.press('Escape')
    await expect(text).toHaveText('Q日Q')
    const origins = () => text.evaluate(element => {
        const line = element as unknown as SVGTextContentElement
        return Array.from({ length: line.getNumberOfChars() }, (_, i) => line.getStartPositionOfChar(i).x)
    })
    // Body inset 4, primary Q advance 23.671875, and one 32-ink-unit
    // square for 日. Both positions must hold before the paint face settles.
    const expected = [4, 27.671875, 59.671875]
    expect(await origins()).toEqual(expected)
    expect(await page.evaluate(async () => (await document.fonts.load("32px 'RM Noto Japanese'", '日')).length)).toBeGreaterThan(0)
    expect(await origins()).toEqual(expected)
    await page.evaluate(() => (window as unknown as { __weftController: StudioController }).__weftController.flush())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(text).toHaveText('Q日Q')
    expect(await origins()).toEqual(expected)
})

test.describe('table-backed glyph positions before first paint', () => {
    test.use({ serviceWorkers: 'block' })
    for (const reject of [false, true]) {
        test(`Japanese and emoji origins stay fixed when their drawing fonts ${reject ? 'fail' : 'load'}`, async ({ page, request }) => {
            const { createRootText, insertText, RmDocument } = await import('../packages/rm-format/src/index')
            const id = crypto.randomUUID()
            const doc = RmDocument.empty(DEVICE_AUTHOR)
            createRootText(doc)
            insertText(doc, null, 'Q🏽Q\nQ日Q', { authorUuid: DEVICE_AUTHOR })
            expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
            let release!: () => void
            const gate = new Promise<void>(resolve => { release = resolve })
            const requested = new Set<string>()
            await page.route(/\/fonts\/rm\/Noto(?:Emoji|SansJP)\.woff2$/, async route => {
                requested.add(route.request().url())
                await gate
                if (reject) await route.abort('failed')
                else await route.continue()
            })
            try {
                await page.goto(`/app/${DOC}/${id}`, { waitUntil: 'domcontentloaded' })
                const column = page.locator('[data-shape-type="device-text"]')
                const lines = column.locator('g[text-rendering="geometricPrecision"] > g')
                await expect(lines).toHaveText(['Q🏽Q', 'Q日Q'])
                const origins = () => lines.evaluateAll(groups => groups.map(group =>
                    [...group.querySelectorAll('text')].flatMap(el => {
                        let offset = 0
                        return Array.from(el.textContent!, char => {
                            const x = el.getStartPositionOfChar(offset).x
                            offset += char.length
                            return x
                        })
                    })))
                await expect.poll(() => requested.size).toBe(2)
                // From the 4-ink-unit inset, Q advances 23.671875, the
                // standalone modifier 40.625, and 日 one 32-unit em.
                const expected = [[4, 27.671875, 68.296875], [4, 27.671875, 59.671875]]
                const liveOrigins = async () => {
                    await page.evaluate(() => (window as unknown as { __weftEditor: Editor }).__weftEditor
                        .setEditingShape('shape:device-text' as TLShapeId))
                    const blocks = column.locator('.ProseMirror p')
                    await expect(blocks).toHaveCount(2)
                    const x = await blocks.evaluateAll(nodes => nodes.map(node => {
                        const scale = (window as unknown as { __weftEditor: Editor }).__weftEditor.getZoomLevel() * 144 / 226
                        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
                        const range = document.createRange()
                        const points: number[] = []
                        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                            let i = 0
                            for (const c of n.textContent!) {
                                range.setStart(n, i)
                                i += c.length
                                range.setEnd(n, i)
                                points.push(range.getBoundingClientRect().left)
                            }
                        }
                        return points.map(x => 4 + (x - points[0]!) / scale)
                    }))
                    await page.keyboard.press('Escape')
                    await expect(lines).toHaveText(['Q🏽Q', 'Q日Q'])
                    return x
                }
                expect(await origins()).toEqual(expected)
                const checkLive = async () => {
                    const actual = await liveOrigins()
                    for (const [index, row] of actual.entries()) {
                        expect(row).toHaveLength(expected[index]!.length)
                        for (const [i, x] of row.entries()) expect(x).toBeCloseTo(expected[index]![i]!, 3)
                    }
                }
                await checkLive()
                release()
                await page.evaluate(async () => { await document.fonts.ready })
                expect(await origins()).toEqual(expected)
                await checkLive()
            } finally {
                release()
            }
        })
    }
})

test('an unsupported mark in a Devanagari item stays in its selected font', async ({ page, request }) => {
    const { RmDocument, createRootText, insertText } = await import('../packages/rm-format/src/index')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const doc = RmDocument.empty(DEVICE_AUTHOR)
    createRootText(doc, { width: 936, posX: -360, posY: 240 })
    insertText(doc, null, 'Q क⃟ Q ا', { authorUuid: DEVICE_AUTHOR })
    const id = crypto.randomUUID()
    expect((await request.put(`/api/documents/${DOC}/pages/${id}/rm`, { data: Buffer.from(doc.serialize()) })).ok()).toBe(true)
    await page.goto(`/app/${DOC}/${id}`)
    const column = page.locator('[data-shape-type="device-text"]')
    const saved = column.locator('svg tspan').filter({ hasText: 'क⃟' })
    await expect(saved).toHaveCount(1)
    // The bundled regular 32 px face advances 1572/64 for KA and 1228/64
    // for its open .notdef. A platform fallback can take the whole cluster.
    const width = (1572 + 1228) / 64
    const savedWidth = await saved.evaluate(node => (node as SVGTSpanElement).getSubStringLength(0, 2))
    expect(savedWidth).toBeCloseTo(width, 3)
    await page.evaluate(() => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        editor.setEditingShape('shape:device-text' as TLShapeId)
    })
    const run = column.locator('.ProseMirror span').filter({ hasText: 'क⃟' })
    await expect(run).toBeVisible()
    const liveWidth = await run.evaluate((el, scale) => {
        const range = new Range()
        range.setStart(el.firstChild!, 0)
        range.setEnd(el.firstChild!, 2)
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        return range.getBoundingClientRect().width / (editor.getZoomLevel() * scale)
    }, RM_SCALE)
    expect(liveWidth).toBeCloseTo(width, 3)
})
