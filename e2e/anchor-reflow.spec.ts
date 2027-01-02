import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { ANCHOR_TEXT_END, createRootText, crdtId, insertText, linearizeRootText, lww, Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'

const name = 'End anchor'
const column = (page: Page) => page.locator('[data-shape-type=device-text]')
const stroke = (page: Page) => page.locator('.tl-shape[data-shape-type=draw]')
const synced = (page: Page) => expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()

function anchoredPage() {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    insertText(doc, null, 'One', { authorUuid })
    // 113 native units are exactly 72 canvas units. No point compression
    // error is needed to distinguish a keyboard nudge from a text reflow.
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, thicknessScale: 1,
        startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
        points: [-113, 0, 113].map(x => ({ x, y: 250, speed: 1, direction: 2, width: 40, pressure: 128 })),
    }, { authorUuid })
    const layer = doc.blocks.find(b => b.type === 'treeNode' && b.nodeId.part2 === 11)
    if (layer?.type !== 'treeNode') throw Error('Missing native layer')
    const stamp = crdtId(1, 1000)
    layer.anchorId = lww(stamp, ANCHOR_TEXT_END)
    layer.anchorType = lww(stamp, 2)
    layer.anchorThreshold = lww(stamp, 35.74803161621094)
    layer.anchorOriginX = lww(stamp, 0)
    return Buffer.from(doc.serialize())
}

async function publish(page: Page, edit: () => Promise<unknown>) {
    const directory = directoryId(page)
    await Promise.all([page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok(), { timeout: 12000 }), edit()])
    await synced(page)
}

async function paragraph(page: Page, text: string) {
    await page.getByTestId('tools.device-text').click()
    const input = column(page).locator('.ProseMirror')
    await expect(input).toBeFocused()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.keyboard.type(text)
    await publish(page, () => page.keyboard.press('Escape'))
    await expect(column(page)).toContainText(text)
}

async function download(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const file = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFile(await (await file).path())
}

// Keep the original immutable records in Chromium. Comparing serialized
// properties would miss the invalidation of tldraw's geometry and paint.
async function observe(page: Page) {
    await expect(stroke(page)).toHaveCount(1)
    if (!await page.evaluate(() => 'editor' in window)) {
        await page.keyboard.press('ControlOrMeta+k')
        await page.getByText('Toggle debug mode', { exact: true }).click()
        await page.waitForFunction(() => 'editor' in window)
    }
    const probe = await page.evaluateHandle(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        const { editor } = window as unknown as { editor: Editor }
        const pens = () => editor.getCurrentPageShapes().filter(s => s.type === 'draw')
        const first = pens()[0]!
        return () => pens().map(s => ({
            x: s.x, y: s.y, dash: s.props.dash,
            sameProps: s.props === first.props, sameMeta: s.meta === first.meta,
        }))
    })
    return () => probe.evaluate(read => read())
}

test('Escape finishes a native edit when the previous Escape release reached a text field', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({
        name: name + '.rm', mimeType: 'application/octet-stream', buffer: anchoredPage(),
    })
    await openNotebook(page, name)
    await synced(page)
    const input = column(page).locator('.ProseMirror')
    await observe(page)
    const held = () => page.evaluate(() => {
        type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
        return (window as unknown as { editor: Editor }).editor.inputs.keys.has('Escape')
    })
    // Real browser key sequence. Leave the canvas while Escape is down.
    await page.locator('.tl-container').first().focus()
    await page.keyboard.down('Escape')
    expect(await held()).toBe(true)
    await page.getByTestId('tools.device-text').click()
    await expect(input).toBeFocused()
    await page.keyboard.up('Escape')
    await page.keyboard.press('End')
    await page.keyboard.type('notea')
    await expect(input).toHaveText('Onenotea')
    expect(await held()).toBe(true)
    const writes: number[] = []
    const directory = directoryId(page)
    page.on('request', r => { if (notebookAppend(r, directory)) writes.push(1) })
    await page.keyboard.press('Escape')
    await expect(input).toHaveCount(0)
    await synced(page)
    const fresh = await browser.newPage()
    try {
        await login(fresh)
        await unlock(fresh, code)
        await openNotebook(fresh, name)
        const doc = RmDocument.parse(await download(fresh))
        expect(linearizeRootText(doc.tree().rootText!).map(p => p.spans.map(s => s.text).join('')))
            .toEqual(['Onenotea'])
        expect(writes).toHaveLength(1)
    } finally { await fresh.close() }
})

test('END reflow translates a native stroke without invalidating its content or rebasing local history twice',
    async ({ page, browser }) => {
        const code = await createLibrary(page)
        await page.getByLabel('Import files').setInputFiles({
            name: name + '.rm', mimeType: 'application/octet-stream', buffer: anchoredPage(),
        })
        await openNotebook(page, name)
        await synced(page)
        const read = await observe(page)
        const initial = (await read())[0]!
        await paragraph(page, 'Two')
        await expect.poll(async () => (await read())[0]?.y).toBeGreaterThan(initial.y + 15)
        const second = (await read())[0]!
        expect.soft(second).toMatchObject({ x: initial.x, sameProps: true, sameMeta: true })
        const step = second.y - initial.y
        const moved = initial.x + 10
        const pose = (x: number, y: number) => ({ x: expect.closeTo(x, 3), y: expect.closeTo(y, 3) })

        await page.keyboard.press('v')
        const select = async (editor: Page) => {
            const box = (await stroke(editor).boundingBox())!
            await editor.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
            await expect.poll(() => editor.evaluate(() => {
                const { editor } = window as unknown as { editor: { getSelectedShapeIds(): string[] } }
                return editor.getSelectedShapeIds()
            })).toEqual([await stroke(editor).getAttribute('data-shape-id')])
        }
        await select(page)
        await publish(page, () => page.keyboard.press('Shift+ArrowRight'))
        await expect.poll(read).toMatchObject([pose(moved, second.y)])
        // Dash is local SDK history on a native pen. It must not rewrite
        // native samples or steal the anchor of the preceding move.
        await page.getByTestId('style.dash.dashed').click()
        await expect.poll(read).toMatchObject([{ dash: 'dashed' }])

        // A second signed writer shifts the baseline without placing a
        // column edit above the move and style on this editor's Undo stack.
        const nextParagraph = async (text: string) => {
            const peer = await browser.newPage()
            try {
                await login(peer)
                await unlock(peer, code)
                await openNotebook(peer, name)
                await paragraph(peer, text)
            } finally { await peer.close() }
            await page.bringToFront()
            await expect(column(page)).toContainText(text, { timeout: 12000 })
        }
        await nextParagraph('Three')
        const y = second.y + step
        await expect.poll(read).toMatchObject([{ ...pose(moved, y), dash: 'dashed' }])
        const undo = () => page.keyboard.press('ControlOrMeta+z')
        const redo = () => page.keyboard.press('ControlOrMeta+Shift+z')
        await undo()
        await expect.poll(read).toMatchObject([{ ...pose(moved, y), dash: 'draw' }])
        await publish(page, undo)
        await expect.poll(read).toMatchObject([pose(initial.x, y)])
        await publish(page, redo)
        await expect.poll(read).toMatchObject([pose(moved, y)])
        await redo()
        await expect.poll(read).toMatchObject([{ ...pose(moved, y), dash: 'dashed' }])
        await select(page)
        await publish(page, () => page.keyboard.press('Delete'))
        await expect.poll(read).toEqual([])
        // Restoring an absent pen goes through the SDK's create path.
        // Its old position must follow text that moved while it was absent.
        await nextParagraph('Four')
        const fourth = y + step
        await publish(page, undo)
        await expect.poll(read).toMatchObject([pose(moved, fourth)])
        // A further paragraph shifts the restored ink, without giving
        // the other writer ownership of the pen itself.
        await nextParagraph('Five')
        const restoredY = fourth + step
        await expect.poll(read).toMatchObject([pose(moved, restoredY)])
        await publish(page, redo)
        await expect.poll(read).toEqual([])
        await publish(page, undo)
        await expect.poll(read).toMatchObject([pose(moved, restoredY)])

        const bytes = await download(page)
        const doc = RmDocument.parse(bytes)
        expect(linearizeRootText(doc.tree().rootText!).map(p => p.spans.map(s => s.text).join('')))
            .toEqual(['One', 'Two', 'Three', 'Four', 'Five'])
        expect(doc.anchoredGroups()).toMatchObject([{ anchorId: ANCHOR_TEXT_END, anchorType: 2 }])
        const lines = [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item] : [])
        expect(lines).toMatchObject([{ tool: Pen.FINELINER_2, color: PenColor.BLUE,
            points: [-113, 0, 113].map(x => ({ x: expect.closeTo(x + 10 / RM_SCALE, 3), y: 250,
                speed: 1, direction: 2, width: 40, pressure: 128 })) }])
        const fresh = await browser.newPage()
        try {
            await login(fresh)
            await unlock(fresh, code)
            await openNotebook(fresh, name)
            await expect.poll(await observe(fresh)).toMatchObject([pose(moved, restoredY)])
            expect((await download(fresh)).equals(bytes)).toBe(true)
            // A peer moving the actual pen must stop a stale Redo
            // from deleting it. Return focus from the File menu first.
            await fresh.keyboard.press('Escape')
            const box = (await stroke(fresh).boundingBox())!
            await fresh.mouse.click(box.x + box.width + 40, box.y + 35)
            await fresh.keyboard.press('v')
            await select(fresh)
            await publish(fresh, () => fresh.keyboard.press('Shift+ArrowLeft'))
            const peerBytes = await download(fresh)
            await page.bringToFront()
            await expect.poll(read, { timeout: 12000 }).toMatchObject([pose(initial.x, restoredY)])
            await redo()
            await expect.poll(read).toMatchObject([pose(initial.x, restoredY)])
            expect((await download(page)).equals(peerBytes)).toBe(true)
        } finally { await fresh.close() }
    })
