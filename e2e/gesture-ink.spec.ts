import { expect, type Page } from '@playwright/test'
import { crdtIdKey, Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { button, createItem, createLibrary, test } from './notebook'
import { directoryId, notebookAppend } from './v3'
import { downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

type File = Awaited<ReturnType<typeof downloadProjection>>
const count = (file: File) => RmDocument.parse(file.bytes, { strictFraming: true }).blocks.filter(b => b.type === 'sceneLineItem').length
const id = 'shape:dense'

async function cancelTransform(page: Page) {
    // The SDK ignores Escape while a menu is open or the canvas has
    // lost keyboard focus. Verify the actual cancellation before lifting
    // the pointer, which otherwise completes a still-active transform.
    await expect.poll(() => page.evaluate(() => {
        const { editor } = window as unknown as Debug
        return editor.getIsFocused() && !editor.menus.getOpenMenus().length && !editor.inputs.keys.has('Escape')
    })).toBe(true)
    await page.keyboard.down('Escape')
    try {
        await expect.poll(() => page.evaluate(() => (window as unknown as Debug).editor.getPath())).toBe('select.idle')
        const selected = () => page.evaluate(() => (window as unknown as Debug).editor.getSelectedShapeIds())
        const once = await selected()
        await page.keyboard.down('Escape')
        expect(await selected()).toEqual(once)
    } finally {
        await page.keyboard.up('Escape')
    }
    await expect.poll(() => page.evaluate(() => (window as unknown as Debug).editor.inputs.keys.has('Escape'))).toBe(false)
}

async function loseFocusDuringDrag(page: Page, state: string) {
    const probe = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        const press = (event: KeyboardEventInit = {}, target = document.body) =>
            target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...event }))
        const input = document.createElement('input')
        const dialog = document.createElement('dialog')
        document.body.append(input, dialog)
        try {
            const ignored = [press({ repeat: true }), press({ isComposing: true }), press({}, input), press({ key: 'F13' })]
            const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            editor.markEventAsHandled(handled)
            ignored.push(document.body.dispatchEvent(handled))
            const blocked = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            blocked.preventDefault()
            document.body.dispatchEvent(blocked)
            dialog.open = true
            ignored.push(press())
            dialog.open = false
            editor.menus.addOpenMenu('gesture-test')
            try {
                ignored.push(press())
            } finally {
                editor.menus.deleteOpenMenu('gesture-test')
            }
            return { ignored, body: document.activeElement === document.body, path: editor.getPath() }
        } finally {
            input.remove()
            dialog.remove()
        }
    })
    expect(probe).toEqual({ ignored: Array(7).fill(true), body: true, path: 'select.' + state })
}

async function slowMove(page: Page, finish: 'release' | 'escape' | 'escape-from-body') {
    const start = await page.evaluate(id => {
        const { editor } = window as unknown as Debug
        editor.setCurrentTool('select')
        editor.select(id as ShapeId)
        const { x, y } = editor.pageToScreen(editor.getShapePageBounds(id as ShapeId)!.center)
        return { x, y }
    }, id)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    let save: Promise<unknown> | undefined
    try {
        // The automatic save delay is 180 ms. Stop mid-drag several times.
        for (const dx of [20, 55, 100]) {
            await page.mouse.move(start.x + dx, start.y + dx / 2, { steps: 3 })
            await page.waitForTimeout(480)
            expect(await page.evaluate(() => (window as unknown as Debug).editor.getPath())).toBe('select.translating')
        }
        if (finish !== 'release') {
            if (finish === 'escape-from-body') await loseFocusDuringDrag(page, 'translating')
            await cancelTransform(page)
            expect(await page.evaluate(id => {
                const { editor } = window as unknown as Debug
                const shape = editor.getShape(id as ShapeId)
                return [shape?.x, shape?.y, document.activeElement === editor.getContainer(), editor.getSelectedShapeIds()]
            }, id)).toEqual([-150, 120, true, [id]])
        } else {
            // No earlier append can satisfy this waiter. Pointer-up must
            // trigger the automatic retry without another document event.
            const directory = directoryId(page)
            save = page.waitForRequest(r => notebookAppend(r, directory), { timeout: 15_000 })
        }
    } finally {
        await page.mouse.up()
    }
    await save
}

test('pausing a patterned drag saves only the settled position and Escape leaves the accepted marks intact', async ({ page, browser }) => {
    const key = await createLibrary(page)
    const name = 'Slow drag'
    await createItem(page, name)
    await openEditor(page, name)
    await page.evaluate(id => {
        const { editor } = window as unknown as Debug
        editor.createShape({ id: id as ShapeId, type: 'geo', x: -150, y: 120, props: {
            geo: 'rectangle', w: 160, h: 120, fill: 'pattern', dash: 'none', color: 'blue',
        } })
    }, id)
    const first = await downloadProjection(page)
    const n = first.strokes.length
    expect(n).toBeGreaterThan(800)
    expect(count(first)).toBe(n)
    await slowMove(page, 'escape')
    const canceled = await downloadProjection(page)
    await syncEditor(page)
    await slowMove(page, 'escape-from-body')
    const restored = await downloadProjection(page)
    expect(count(restored)).toBe(n)
    expect(restored.strokes).toEqual(first.strokes)
    await syncEditor(page)
    await slowMove(page, 'release')
    const moved = await downloadProjection(page)
    console.log('Accepted and retired marks', [first, canceled, restored, moved].map(file => [file.strokes.length, count(file), file.bytes.length]))
    expect(count(canceled)).toBe(n)
    expect(canceled.strokes).toEqual(first.strokes)
    expect(count(moved)).toBe(2 * n)
    expect(moved.strokes).toHaveLength(n)
    const point = first.strokes[0]!.line.points[0]!
    const translated = moved.strokes[0]!.line.points[0]!
    expect(Math.abs(translated.x - point.x - 80 / RM_SCALE)).toBeLessThan(0.011)
    expect(Math.abs(translated.y - point.y - 40 / RM_SCALE)).toBeLessThan(0.011)
    const accepted = await page.evaluate(id => (window as unknown as Debug).editor.getShape(id as ShapeId), id)
    expect(accepted).toMatchObject({ type: 'geo', x: expect.closeTo(-70, 10), y: expect.closeTo(160, 10),
        props: { fill: 'pattern' } })
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, name, async other => {
        const source = await other.evaluate(id => (window as unknown as Debug).editor.getShape(id as ShapeId), id)
        // The reload adds ownership metadata to the freshly authored shape.
        expect(source).toEqual({ ...accepted, meta: { weft: true, detached: false, weftHistory: null } })
        const again = await downloadProjection(other)
        expect(count(again)).toBe(2 * n)
        expect(again.strokes).toEqual(moved.strokes)
    })
})

test('label and outline edits reuse the pattern, paused resize, rotation and handle drags each save once', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'Shape handles')
    await openEditor(page, 'Shape handles')
    await page.evaluate(id => {
        const { editor } = window as unknown as Debug
        editor.createShape({ id: id as ShapeId, type: 'geo', x: -175, y: 140, props: {
            geo: 'rectangle', w: 120, h: 104, fill: 'pattern', dash: 'none', color: 'blue',
        } })
    }, id)
    const plain = await downloadProjection(page)
    expect(plain.strokes.length).toBeGreaterThan(500)
    for (const outline of [false, true]) {
        await page.evaluate(({ id, outline }) => {
            const { editor } = window as unknown as Debug
            editor.updateShape({ id: id as ShapeId, type: 'geo', props: outline ? { dash: 'solid' } : {
                richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B8' }] }] },
            } })
        }, { id, outline })
        const styled = await downloadProjection(page)
        expect(styled.strokes.length).toBeGreaterThan(plain.strokes.length)
        expect(styled.strokes.slice(0, plain.strokes.length)).toEqual(plain.strokes)
    }
    const line = 'shape:line'
    await page.evaluate(line => {
        const { editor } = window as unknown as Debug
        editor.createShape({ id: line as ShapeId, type: 'arrow', x: 100, y: 250, props: {
            start: { x: 0, y: 0 }, end: { x: 200, y: 0 }, dash: 'solid', color: 'red',
            richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B8' }] }] },
        } })
    }, line)
    let saved = await downloadProjection(page)
    for (const state of ['resizing', 'rotating', 'pointing_arrow_label', 'dragging_handle'] as const) {
        for (const cancel of [true, false]) {
            const start = await page.evaluate(({ id, line, state }) => {
                const { editor } = window as unknown as Debug
                editor.setCurrentTool('select')
                const label = state === 'pointing_arrow_label'
                const handle = state === 'dragging_handle'
                if (label) editor.selectNone()
                else editor.select((handle ? line : id) as ShapeId)
                const bounds = editor.getShapePageBounds(id as ShapeId)!
                const { x, y } = editor.pageToScreen(label || handle
                    ? { x: label ? 200 : 300, y: 250 } : { x: bounds.maxX, y: bounds.maxY })
                const offset = state === 'rotating' ? 9 : 0
                return { x: x + offset, y: y + offset }
            }, { id, line, state })
            await page.mouse.move(start.x, start.y)
            await page.mouse.down()
            try {
                for (const dx of [30, 60]) {
                    await page.mouse.move(start.x + dx, start.y - dx / 2, { steps: 4 })
                    await page.waitForTimeout(450)
                    expect(await page.evaluate(() => (window as unknown as Debug).editor.getPath())).toBe('select.' + state)
                }
                if (cancel) {
                    await loseFocusDuringDrag(page, state)
                    await cancelTransform(page)
                }
            } finally {
                await page.mouse.up()
            }
            if (cancel) {
                const restored = await downloadProjection(page)
                expect(count(restored)).toBe(count(saved))
                expect(restored.strokes).toEqual(saved.strokes)
            }
        }
        const final = await downloadProjection(page)
        const keys = new Set(saved.strokes.map(s => crdtIdKey(s.id)))
        const added = final.strokes.filter(s => !keys.has(crdtIdKey(s.id)))
        expect(added.length).toBeGreaterThan(0)
        expect(count(final) - count(saved)).toBe(added.length)
        saved = final
    }
})

test('an earlier edit saves during a paused group move without splitting native ink and bound shapes', async ({ page, browser }) => {
    const key = await createLibrary(page)
    const authorUuid = 'be3bcc38-0fd6-4141-889d-4487e07f2322'
    const doc = RmDocument.empty(authorUuid)
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.MAGENTA,
        timestamp: { part1: 0, part2: 0 }, startingLength: 0, thicknessScale: 1, moveId: null,
        points: [0, 1, 2].map(i => ({ x: -170 + i * 23, y: 165 + i * 7, width: 12 + i,
            pressure: 48 + i * 25, speed: i * 4, direction: 13 })),
    }, { authorUuid })
    await page.getByLabel('Import files').setInputFiles({
        name: 'Together.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openEditor(page, 'Together')
    const start = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        const native = editor.getCurrentPageShapes().find(s => s.type === 'draw')!
        const box = 'shape:box' as ShapeId, arrow = 'shape:connector' as ShapeId
        editor.createShape({ id: box, x: -155, y: 145, type: 'geo', props: {
            geo: 'rectangle', w: 104, h: 80, fill: 'pattern', dash: 'none', color: 'blue',
        } })
        editor.groupShapes([native.id, box])
        editor.createShape({ id: arrow, type: 'arrow', props: {
            start: { x: -103, y: 185 }, end: { x: 165, y: 260 }, color: 'red', dash: 'solid',
        } })
        editor.createBinding({ type: 'arrow', fromId: arrow, toId: box, props: {
            terminal: 'start', normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: true, isPrecise: true, snap: 'none',
        } })
        editor.select(editor.getShape(box)!.parentId as ShapeId)
        const { x, y } = editor.pageToScreen({ x: -130, y: 180 })
        return { x, y }
    })
    const first = await downloadProjection(page)
    await syncEditor(page)
    await page.mouse.move(start.x, start.y)
    const directory = directoryId(page)
    const earlier = page.waitForRequest(r => notebookAppend(r, directory), { timeout: 12_000 })
    await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        editor.markHistoryStoppingPoint('Independent shape')
        editor.createShape({ type: 'geo', x: 80, y: 66, props: { w: 91, h: 63, color: 'green', dash: 'solid' } })
    })
    await page.mouse.down()
    try {
        await page.mouse.move(start.x + 32, start.y + 21, { steps: 4 })
        await page.waitForTimeout(450)
        expect(await page.evaluate(() => (window as unknown as Debug).editor.getPath())).toBe('select.translating')
        await earlier
        await cancelTransform(page)
    } finally {
        await page.mouse.up()
    }
    const canceled = await downloadProjection(page)
    expect(canceled.strokes.filter(s => s.argb !== 0xff099268)).toEqual(first.strokes)
    expect(count(canceled)).toBe(count(first) + 1)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    try {
        for (const dx of [25, 60]) {
            await page.mouse.move(start.x + dx, start.y + 25, { steps: 4 })
            await page.waitForTimeout(450)
        }
    } finally {
        await page.mouse.up()
    }
    const moved = await downloadProjection(page)
    expect(count(moved) - count(canceled)).toBe(first.strokes.length)
    const pen = (file: File) => file.strokes.find(s => s.line.color === PenColor.MAGENTA)!
    expect(pen(moved).line.moveId).toEqual(pen(first).id)
    const anchor = (file: File) => file.strokes.find(s => s.argb === 0xffe03131)!.line.points[0]!
    expect(anchor(moved).x).toBeCloseTo((-103 + 48) / RM_SCALE, 1)
    expect(anchor(moved).y).toBeCloseTo((185 + 20) / RM_SCALE, 1)
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    const undone = await downloadProjection(page)
    expect(anchor(undone)).toEqual(anchor(canceled))
    // Each translation keeps the first native origin, even after Undo.
    expect(pen(undone).line.moveId).toEqual(pen(first).id)
    expect(pen(undone).id).not.toEqual(pen(moved).id)
    expect(pen(undone).line.points).toEqual(pen(first).line.points)
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Together', async other => {
        const link = await other.evaluate(() => {
            const { editor } = window as unknown as Debug
            const binding = editor.getBindingsFromShape('shape:connector' as ShapeId, 'arrow')[0]!
            return [binding.toId, editor.getShape(editor.getShape(binding.toId)!.parentId as ShapeId)?.type]
        })
        expect(link).toEqual(['shape:box', 'group'])
        expect((await downloadProjection(other)).strokes).toEqual(undone.strokes)
    })
})
