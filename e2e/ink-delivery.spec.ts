import { expect, type Page } from '@playwright/test'
import { Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { polylineToPoints } from '../packages/rm-ink/src/pure'
import { createLibrary, openNotebook, test } from './notebook'
import { directoryId, notebookAppend } from './v3'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]

// Exercise the software path with the actual worker and its transferred bitmaps.
test.use({ launchOptions: { args: ['--disable-webgl'] } })

async function holdPaint(page: Page, count: number) {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    doc.appendLines(Array.from({ length: count }, (_, i) => {
        const x = i < 2 ? 10 + i * 190 : (i % 22) * 24
        const y = i < 2 ? 10 : 240 + Math.floor(i / 22) * 42
        return {
            kind: 'line' as const, color: PenColor.BLACK, tool: Pen.PENCIL_2,
            points: polylineToPoints([{ x, y }, { x: x + 80, y: y + 110 }], { width: 40 }),
            thicknessScale: 1, startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        }
    }), { authorUuid })
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: 'Ink.rm', mimeType: 'application/octet-stream', buffer: Buffer.from(doc.serialize()),
    })
    await openNotebook(page, 'Ink')
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByText('Toggle debug mode', { exact: true }).click()
    await page.waitForFunction(() => 'editor' in window)
    const detail = page.locator('[data-weft-ink-ready] canvas[data-weft-paper-pro-ink][data-camera]')
    await expect(detail).toBeVisible()
    // The first move gets a new native line ID on save. Hold its bitmap
    // across that boundary before checking the next dense-page edit.
    const directory = directoryId(page)
    const saved = count >= 160
        ? page.waitForResponse(r => r.ok() && notebookAppend(r.request(), directory))
        : undefined
    const burst = await detail.evaluateHandle((canvas: HTMLCanvasElement) => {
        const editor = (window as unknown as { editor: Editor }).editor
        const lines = editor.getCurrentPageShapesSorted().filter(s => s.type === 'draw')
        const move = (which: number, dx: number) => {
            const { id, x } = lines[which]!
            editor.updateShape({ id, type: 'draw', x: x + dx })
        }
        const original = Worker.prototype.postMessage
        const frames: number[] = []
        let resume: (() => void) | undefined
        let paused = false
        Worker.prototype.postMessage = function (this: Worker, message) {
            if (message?.order && message.insert) frames.push(message.insert.length)
            if (message?.camera && message.liveInk && !paused && frames.length) {
                paused = true
                const onFrame = this.onmessage!
                this.onmessage = event => {
                    if (event.data.id !== message.id) return onFrame.call(this, event)
                    this.onmessage = onFrame
                    resume = () => onFrame.call(this, event)
                }
            }
            Reflect.apply(original, this, arguments)
        }
        const start = canvas.toDataURL()
        move(0, 20)
        return {
            held: () => !!resume,
            remove: () => editor.deleteShape(lines[1]!.id),
            reorder: () => editor.bringToFront([lines[0]!.id]),
            move, frames,
            release: () => resume!(),
            same: () => canvas.toDataURL() === start,
            pixels: () => canvas.toDataURL(),
            place: (a: number, b: number) => editor.run(() => { move(0, a); move(1, b) }),
            restore: () => { Worker.prototype.postMessage = original },
        }
    })
    await Promise.all([saved, expect.poll(() => burst.evaluate(b => b.held())).toBe(true)])
    return { burst, detail }
}

test('a busy ink worker gets the latest strokes at the next paint', async ({ page }) => {
    const { burst, detail } = await holdPaint(page, 2)
    await burst.evaluate(async b => {
        for (let i = 0; i < 6; i++) {
            b.move(i % 2, 40 + i * 4)
            await new Promise(requestAnimationFrame)
        }
    })
    const during = await burst.evaluate(b => b.frames.slice())
    await burst.evaluate(b => b.release())
    await expect(detail).toBeVisible()
    expect(await burst.evaluate(b => b.same())).toBe(false)
    const result = await burst.evaluate(b => b.pixels())
    const after = await burst.evaluate(b => b.frames.slice())
    // Render the same final positions without an intermediate frame in flight.
    await burst.evaluate(b => { b.restore(); b.place(0, 0) })
    await expect.poll(() => burst.evaluate(b => b.same())).toBe(true)
    await burst.evaluate(b => { b.place(56, 60) })
    await expect.poll(() => burst.evaluate((b, expected) => b.pixels() === expected, result)).toBe(true)
    expect(during).toEqual([1])
    expect(after).toEqual([1, 2])
})

for (const change of ['erase', 'reorder', 'drag'] as const) {
    test(`a dense sheet only presents an intermediate drag if the strokes still match (${change})`, async ({ page }) => {
        const { burst, detail } = await holdPaint(page, 161)
        const intermediate = await burst.evaluate(async (b, change) => {
            if (change === 'erase') b.remove()
            else if (change === 'reorder') b.reorder()
            else b.move(0, 40)
            await new Promise(requestAnimationFrame)
            await new Promise(requestAnimationFrame)
            b.restore()
            b.release()
            // Publishing the held bitmap is synchronous. The new one
            // cannot arrive until the next worker event.
            return { pixels: b.pixels(), changed: !b.same() }
        }, change)
        expect(intermediate.changed).toBe(change === 'drag')
        await expect(detail).toBeVisible()
        await expect.poll(() => burst.evaluate((b, old) => b.pixels() !== old, intermediate.pixels)).toBe(true)
    })
}
