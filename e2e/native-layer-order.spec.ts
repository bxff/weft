import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { crdtId, Pen, PenColor, RmDocument, type CrdtId } from '../packages/rm-format/src/index'
import { canvas, createLibrary, expectPagePhoto, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'

const name = 'Native layer order'

function layeredPage() {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const upper = doc.createLayer('Upper', { authorUuid })
    for (let i = 0; i <= 6; i++) {
        doc.appendLine({
            kind: 'line', tool: Pen.FINELINER_2, color: i ? PenColor.RED : PenColor.BLUE,
            thicknessScale: 1, startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
            points: [-125, 0, 125].map(x => ({ x, y: 350 + i * 45, speed: 2, direction: 1, width: 32, pressure: 120 + i })),
        }, { authorUuid, parentId: i ? upper : doc.defaultLayerId()! })
    }
    return Buffer.from(doc.serialize())
}

function layers(bytes: Buffer) {
    const doc = RmDocument.parse(bytes)
    const tree = doc.tree()
    const authors = doc.authorTable()
    // Signed replay can reorder author slots. Compare stable identities
    // and every native pen sample, including the original timestamps.
    const key = (id: CrdtId) => 'shape:native-' + authors.get(id.part1) + '-' + id.part2
    return doc.layers().map(layer => [...tree.walk(tree.get(layer.nodeId)!)].flatMap(([id, item]) =>
        item.kind === 'line' ? [{ id: key(id), ...item, timestamp: key(item.timestamp) }] : []))
}

async function download(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const file = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFile(await (await file).path())
}

async function observe(page: Page) {
    if (!await page.evaluate(() => 'editor' in window)) {
        await page.keyboard.press('ControlOrMeta+k')
        await page.getByText('Toggle debug mode', { exact: true }).click()
        await page.waitForFunction(() => 'editor' in window)
    }
    return page.evaluateHandle(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const { editor } = window as unknown as { editor: Editor }
        const ids = () => editor.getCurrentPageShapesSorted().map(s => s.id)
        // Fresh native placements can have new SDK ids after Undo. Compare
        // their paint order by type, retaining the original loose pen ids.
        const stack = () => editor.getCurrentPageShapesSorted().map(s =>
            s.type === 'draw' && s.meta.rmBrush ? s.id : s.type)
        const rewrites = new Set<string>()
        const stop = editor.sideEffects.registerAfterChangeHandler('shape', (from, to) => {
            if (from.meta.rmBrush && from.index !== to.index) rewrites.add(from.id)
        })
        return { ids, stack, rewrites, stop }
    })
}

async function openLayers(page: Page) {
    const code = await createLibrary(page)
    const buffer = layeredPage()
    const original = layers(buffer)
    expect(original.map(layer => layer.length)).toEqual([1, 6])
    const [bottom, ...upper] = original.flat().map(pen => pen.id)
    await page.getByLabel('Import files').setInputFiles({ name: name + '.rm', mimeType: 'application/octet-stream', buffer })
    await openNotebook(page, name)
    const watch = await observe(page)
    const ids = () => watch.evaluate(view => view.ids())
    await expect.poll(ids).toEqual([bottom, ...upper])
    const directory = directoryId(page)
    async function publish(edit: () => Promise<unknown>) {
        await Promise.all([page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()), edit()])
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    }
    return { code, original, bottom, upper, watch, ids, publish }
}

test('returning from interleaved shapes keeps the exact ink pixels only for the same view and ink', async ({ page }) => {
    const { publish } = await openLayers(page)
    const ink = page.locator('[data-retained-page-ink] canvas[data-camera]')
    await expect(ink).toBeVisible()
    const probe = await ink.evaluateHandle((node: HTMLCanvasElement) => {
        const gl = node.getContext('webgl2')!
        if (!gl.getContextAttributes()?.preserveDrawingBuffer) throw Error('Missing preserved surface')
        const clear = gl.clear.bind(gl)
        let clears = 0
        gl.clear = mask => { clears++; clear(mask) }
        return { read: async () => {
            const pixels = new Uint8Array(node.width * node.height * 4)
            gl.readPixels(0, 0, node.width, node.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
            if (!pixels.some(Boolean)) throw Error('Missing native strokes')
            const digest = await crypto.subtle.digest('SHA-256', pixels)
            return { clears, camera: node.dataset.camera, pixels: [...new Uint8Array(digest)] }
        } }
    })
    const snapshot = () => probe.evaluate(p => p.read())
    const before = await snapshot()
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2, y = box.y + 280
    await publish(async () => {
        await page.keyboard.press('d')
        await page.mouse.move(x - 65, y)
        await page.mouse.down()
        await page.mouse.move(x + 65, y, { steps: 10 })
        await page.mouse.up()
    })
    await expect(ink).toHaveCount(0)
    await publish(() => page.keyboard.press('ControlOrMeta+z'))
    await expect(ink).toBeVisible()
    expect(await snapshot()).toEqual(before)

    await publish(() => page.keyboard.press('ControlOrMeta+Shift+z'))
    await expect(ink).toHaveCount(0)
    await page.evaluate(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const { editor } = window as unknown as { editor: Editor }
        const { x, y, z } = editor.getCamera()
        editor.setCamera({ x: x + 25, y, z: z * 1.1 }, { immediate: true })
    })
    await publish(() => page.keyboard.press('ControlOrMeta+z'))
    await expect(ink).toBeVisible()
    const moved = await snapshot()
    expect(moved.clears).toBeGreaterThan(before.clears)
    expect(moved.camera).not.toBe(before.camera)
    expect(moved.pixels).not.toEqual(before.pixels)

    // Keep the camera fixed, but change one original native stroke while the
    // SDK is drawing the interleaved page. Its previous pixels are now stale.
    await publish(() => page.keyboard.press('ControlOrMeta+Shift+z'))
    await expect(ink).toHaveCount(0)
    const scene = await page.evaluateHandle(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const { editor } = window as unknown as { editor: Editor }
        const lines = editor.getCurrentPageShapesSorted().filter(s => s.type === 'draw')
        const native = lines.find(s => s.meta.rmBrush)!
        const added = lines.find(s => !s.meta.rmBrush)!
        const { x, y, z } = editor.getCamera()
        return {
            move: () => { editor.updateShape({ id: native.id, type: 'draw', x: native.x + 90 }) },
            remove: () => { editor.deleteShape(added.id) },
            pan: (dx: number) => { editor.setCamera({ x: x + dx, y, z }, { immediate: true }) },
        }
    })
    await publish(() => scene.evaluate(s => s.move()))
    await expect(ink).toHaveCount(0)
    await publish(() => scene.evaluate(s => s.remove()))
    await expect(ink).toBeVisible()
    const changed = await snapshot()
    expect(changed.camera).toBe(moved.camera)
    expect(changed.clears).toBeGreaterThan(moved.clears)
    expect(changed.pixels).not.toEqual(moved.pixels)
    await scene.evaluate(s => s.pan(50))
    await expect(ink).not.toHaveAttribute('data-camera', changed.camera!)
    await scene.evaluate(s => s.pan(0))
    await expect(ink).toHaveAttribute('data-camera', changed.camera!)
    expect((await snapshot()).pixels).toEqual(changed.pixels)
})

test('drawing on a lower layer preserves upper native keys through a layer switch, Undo and Redo',
    async ({ page, browser }) => {
        const { code, original, bottom, upper, watch, ids, publish } = await openLayers(page)
        async function draw(tool: string, dy: number) {
            const box = (await canvas(page).boundingBox())!
            const x = box.x + box.width / 2, y = box.y + dy
            await page.keyboard.press(tool)
            await page.mouse.move(x - 65, y)
            await page.mouse.down()
            await page.mouse.move(x + 65, y, { steps: 10 })
            await page.mouse.up()
        }
        await publish(() => draw('d', 280))
        const lower = (await ids()).find(id => id !== bottom && !upper.includes(id))
        expect(lower).toBeTruthy()
        await expect.poll(ids).toEqual([bottom, lower, ...upper])
        await page.getByTestId('layers-toggle').click()
        await page.getByTestId('layer-row-Upper').click()
        await publish(() => page.keyboard.press('ControlOrMeta+z'))
        await expect.poll(ids).toEqual([bottom, ...upper])
        await publish(() => page.keyboard.press('ControlOrMeta+Shift+z'))
        await expect.poll(ids).toEqual([bottom, lower, ...upper])
        await publish(() => draw('Shift+d', 370))
        const final = await ids()
        expect(final).toEqual([bottom, lower, ...upper, expect.any(String)])
        expect(new Set(final).size).toBe(final.length)
        // Rewriting the keys back before the last observation also fails.
        expect.soft(await watch.evaluate(view => { view.stop(); return [...view.rewrites] })).toEqual([])
        const saved = await download(page)
        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, name)
            const reader = await observe(fresh)
            expect(await reader.evaluate(view => { view.stop(); return view.ids() })).toEqual(final)
            const bytes = await download(fresh)
            expect(bytes.equals(saved)).toBe(true)
            const reopened = layers(bytes)
            expect(reopened.map(layer => layer.slice(0, -1))).toEqual(original)
            expect(reopened[0]!.at(-1)!.tool).not.toBe(Pen.HIGHLIGHTER_2)
            expect(reopened[1]!.at(-1)!.tool).toBe(Pen.HIGHLIGHTER_2)
        } finally { await fresh.close() }
    })

// Redo allocates new native clocks. Compare the rendered marks in layer order
// independently of those clocks and check the unchanged pens with layers().
function placements(bytes: Buffer) {
    const doc = RmDocument.parse(bytes), tree = doc.tree()
    return doc.layers().map(layer => [...tree.walk(tree.get(layer.nodeId)!)].map(([, item]) =>
        item.kind === 'line' ? { kind: item.kind, points: item.points, color: item.color, tool: item.tool } :
            item.kind === 'image' ? { kind: item.kind, vertices: item.vertices } : { kind: item.kind }))
}

for (const mixed of [false, true]) test(
    'a lower text paste stays below an upper ' + (mixed ? 'grouped drawing and PNG' : 'PNG') + ' through two Undos and Redos',
    async ({ page, context, browser, browserName }) => {
        test.skip(browserName !== 'chromium', 'Clipboard permissions require Chromium')
        await context.grantPermissions(['clipboard-read', 'clipboard-write'])
        const { code, original, bottom, upper, watch, publish } = await openLayers(page)
        const stack = () => watch.evaluate(view => view.stack())
        const before = [bottom, ...upper]
        const label = (p: Page) => p.locator('.tl-shape[data-shape-type=text]').filter({ hasText: 'Lower note' })
        const png = (await readFile('fixtures/test-photo.png')).toString('base64')
        const html = mixed ? (await readFile('fixtures/tldraw-office.html', 'utf8')).replace('{{test-photo.png}}', png) : ''
        await page.bringToFront()
        await page.getByTestId('layers-toggle').click()
        await page.getByTestId('layer-row-Upper').click()
        await page.evaluate(async ({ png, html }) => {
            const data: Record<string, Blob> = {
                'image/png': new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], { type: 'image/png' }),
            }
            if (html) data['text/html'] = new Blob([html], { type: 'text/html' })
            await navigator.clipboard.write([new ClipboardItem(data)])
        }, { png, html })
        await publish(() => page.keyboard.press('ControlOrMeta+v'))
        // Chromium may transcode a PNG when writing it to the OS clipboard.
        const photo = await expectPagePhoto(page, 58, 96)
        const src = await photo.evaluate(node => (node as HTMLImageElement).src)
        const pasted = await stack()
        expect(pasted.slice(0, before.length)).toEqual(before)
        expect(pasted.slice(before.length).sort()).toEqual(mixed
            ? ['arrow', 'draw', 'geo', 'geo', 'group', 'image', 'line', 'text'] : ['image'])
        const first = await download(page)
        const marks = placements(first)
        expect(layers(first)[0]).toEqual(original[0])
        expect(marks[0]).toHaveLength(1)
        expect(marks[1]!.filter(m => m.kind === 'image')).toHaveLength(1)
        expect(marks[1]!.slice(0, upper.length).every(m => m.kind === 'line')).toBe(true)

        await page.getByTestId('layers-toggle').click()
        await page.getByTestId('layer-row-Layer 1').click()
        await page.evaluate(() => navigator.clipboard.writeText('Lower note'))
        await publish(() => page.keyboard.press('ControlOrMeta+v'))
        const both = [bottom, 'text', ...pasted.slice(1)]
        await expect(label(page)).toHaveText('Lower note')
        await expect.poll(stack).toEqual(both)
        const pair = placements(await download(page))
        expect(pair[1]).toEqual(marks[1])
        expect(pair[0]!.length).toBeGreaterThan(1)
        expect(pair[0]!.every(m => m.kind === 'line')).toBe(true)
        for (const [key, expected] of [
            ['z', pasted], ['z', before], ['Shift+z', pasted], ['Shift+z', both],
        ] as const) {
            await publish(() => page.keyboard.press('ControlOrMeta+' + key))
            await expect.poll(stack).toEqual(expected)
        }
        await expect(label(page)).toHaveText('Lower note')
        await expectPagePhoto(page, 58, 96, src)
        const rewritten = await watch.evaluate(view => { view.stop(); return [...view.rewrites] })
        expect.soft(rewritten.filter(id => before.includes(id))).toEqual([])
        const saved = await download(page)
        expect(placements(saved)).toEqual(pair)
        expect(layers(saved).map((layer, i) => layer.slice(0, original[i]!.length))).toEqual(original)

        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, name)
            await expect(label(fresh)).toHaveText('Lower note')
            await expectPagePhoto(fresh, 58, 96, src)
            const reader = await observe(fresh)
            expect(await reader.evaluate(view => { view.stop(); return view.stack() })).toEqual(both)
            expect((await download(fresh)).equals(saved)).toBe(true)
        } finally { await fresh.close() }
    },
)
