import { expect, test, type Page } from '@playwright/test'
import type { Editor, TLShapeId } from 'tldraw'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import type { StudioController } from '../apps/web/src/lib/tldraw/controller'
import { deleteText, insertText, linearizeRootText, RmDocument, rootTextCharPositions, writeBlocks } from '../packages/rm-format/src/index'
import { anchoredReflowPushes } from './device-blob'
import { useCloudMode } from './cloud-mode'

useCloudMode({ managedHosted: true })
test.use({ serviceWorkers: 'block' })

const AUTHOR = 'aaaaaaaa-0000-4000-a000-000000000001'
const DOC = '11111111-1111-4111-a111-111111111111'
const source = 'A سلام سلام سلام Z'
const arabicFont = '/fonts/weft-fallback/WeftArabic-32-400.woff2'
const inkSelector = '.tl-shape[data-shape-type="draw"]'

function endpoint(id: string) {
    return '/api/documents/' + DOC + '/pages/' + id + '/rm'
}

async function anchoredText(text: string, width = 224, anchor = 'سلام') {
    const { first } = await anchoredReflowPushes()
    const doc = RmDocument.parse(first)
    const root = doc.rootTextBlock!.text
    deleteText(doc, rootTextCharPositions(root).map(char => char.id))
    root.width = width
    root.posX = -360
    root.posY = 240
    insertText(doc, null, text, { authorUuid: AUTHOR })
    const target = rootTextCharPositions(root).find(char => !char.deleted && char.offset === text.lastIndexOf(anchor))
    const group = doc.blocks.find(block => block.type === 'treeNode' && block.anchorId)
    if (target && group?.type === 'treeNode' && group.anchorId) group.anchorId.value = target.id
    return doc
}

async function holdFont(page: Page, path = arabicFont) {
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    await page.route('**' + path, async route => {
        await ready
        await route.continue().catch(() => {})
    })
    return { release, started: page.waitForRequest(request => new URL(request.url()).pathname === path) }
}

async function projection(page: Page) {
    return page.evaluate(() => {
        const { __weftEditor: editor, __weftController: controller } = window as unknown as {
            __weftEditor?: Editor
            __weftController?: StudioController
        }
        const column = editor?.getCurrentPageShapes().find(shape => shape.type === 'device-text')
        const stroke = editor?.getCurrentPageShapes().find(shape => shape.type === 'draw')
        if (!column || !stroke) return null
        const rows = Array.from(document.querySelectorAll(
            '.tl-shape[data-shape-type="device-text"] g[text-rendering="geometricPrecision"] > g',
        ), item => item.textContent!.trimEnd())
        return { rows, offset: stroke.meta.weftAnchorY, editable: controller?.canEditDeviceText }
    })
}

const paint = (doc: RmDocument) => writeBlocks(doc.blocks.filter(block =>
    block.type === 'sceneLineItem' || (block.type === 'treeNode' && block.anchorId),
))

test('editing preserves fractional glyph origins across a body line', async ({ page, request }) => {
    const id = crypto.randomUUID()
    const text = 'Wiii AV Wiii 1234 Q金金Q↖Q丆训Q'
    const initial = await anchoredText(text, 936)
    expect((await request.put(endpoint(id), { data: Buffer.from(initial.serialize()) })).ok()).toBe(true)
    await page.goto('/app/' + DOC + '/' + id)
    const column = page.locator('[data-shape-type="device-text"]')
    const saved = column.locator('g[text-rendering="geometricPrecision"]')
    await expect(saved).toHaveText(text)
    await page.evaluate(() => document.fonts.ready)
    const expected = await saved.evaluate(node => {
        const positions = Array.from(node.querySelectorAll('text')).flatMap(svg =>
            Array.from(svg.textContent!, (_, i) => svg.getStartPositionOfChar(i).x))
        return positions.map(x => x - positions[0]!)
    })
    await page.waitForFunction(() => {
        const editor = window.__weftEditor
        if (!editor) return false
        if (editor.getEditingShapeId() !== 'shape:device-text') editor.setEditingShape('shape:device-text' as TLShapeId)
        return !!document.querySelector('[data-shape-type="device-text"] .ProseMirror')?.getClientRects().length
    })
    const paragraph = column.locator('.ProseMirror p').first()
    await expect(paragraph).toHaveText(text)
    await page.evaluate(() => document.fonts.ready)
    const actual = await paragraph.evaluate((p, inkScale) => {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
        const range = new Range()
        const positions: number[] = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (let i = 0; i < node.textContent!.length; i++) {
                range.setStart(node, i)
                range.setEnd(node, i + 1)
                positions.push(range.getBoundingClientRect().left)
            }
        }
        const scale = window.__weftEditor.getZoomLevel() * inkScale
        return positions.map(x => (x - positions[0]!) / scale)
    }, RM_SCALE)
    expect(actual).toHaveLength(expected.length)
    expect(Math.max(...actual.map((x, i) => Math.abs(x - expected[i]!)))).toBeLessThan(0.001)
})

test('cold contextual text projects its native wrap and anchor only after its local face is ready', async ({ page, request }) => {
    const initial = await anchoredText(source)
    const id = crypto.randomUUID()
    expect((await request.put(endpoint(id), { data: Buffer.from(initial.serialize()) })).ok()).toBe(true)
    const held = await holdFont(page)
    try {
        await page.goto('/app/' + DOC + '/' + id, { waitUntil: 'domcontentloaded' })
        await held.started
        await expect(page.locator(inkSelector)).toHaveCount(0)
        expect(await projection(page)).toBeNull()
        held.release()

        await expect.poll(() => projection(page)).toEqual({
            rows: ['A سلام سلام', 'سلام Z'], offset: 363.5, editable: true,
        })
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect.poll(() => projection(page)).toEqual({
            rows: ['A سلام سلام', 'سلام Z'], offset: 363.5, editable: true,
        })
        expect(paint(RmDocument.parse(await (await request.get(endpoint(id))).body()))).toEqual(paint(initial))
    } finally {
        held.release()
    }
})

test('cold mixed RTL text waits for the selected Korean symbol face before projecting anchored ink', async ({ page, request }) => {
    const initial = await anchoredText('שלום 한＃漢 אבג', 126, '＃')
    const id = crypto.randomUUID()
    expect((await request.put(endpoint(id), { data: Buffer.from(initial.serialize()) })).ok()).toBe(true)
    const held = await holdFont(page, '/fonts/weft-fallback/WeftKoreanSymbols-32-400.woff2')
    try {
        const url = '/app/' + DOC + '/' + id
        await page.goto(url, { waitUntil: 'domcontentloaded' })
        await held.started
        await expect(page.locator(inkSelector)).toHaveCount(0)
        expect(await projection(page)).toBeNull()
        held.release()

        await expect.poll(async () => (await projection(page))?.rows.map(row => row.replace(/[\u061c\u200e\u200f]/g, '').trimEnd()))
            .toEqual(['שלום 한', '＃漢', 'אבג'])
        const accepted = (await projection(page))!
        expect(accepted.editable).toBe(true)
        expect(typeof accepted.offset).toBe('number')
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect.poll(() => projection(page)).toEqual(accepted)
        expect(paint(RmDocument.parse(await (await request.get(endpoint(id))).body()))).toEqual(paint(initial))
    } finally {
        held.release()
    }
})

for (const change of ['local edit', 'remote resync'] as const) {
    test('Latin remains available while Arabic loads for a ' + change, async ({ page, request }) => {
        const initial = await anchoredText('A')
        const id = crypto.randomUUID()
        expect((await request.put(endpoint(id), { data: Buffer.from(initial.serialize()) })).ok()).toBe(true)
        const held = await holdFont(page)
        const read = async () => RmDocument.parse(await (await request.get(endpoint(id))).body())
        const content = (doc: RmDocument) => linearizeRootText(doc.tree().rootText!)
            .flatMap(p => p.spans.map(span => span.text)).join('')
        try {
            await page.goto('/app/' + DOC + '/' + id, { waitUntil: 'domcontentloaded' })
            await held.started
            await expect.poll(async () => (await projection(page))?.rows).toEqual(['A'])
            const accepted = (await projection(page))!
            if (change === 'local edit') {
                await page.evaluate(() => {
                    const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
                    editor.setEditingShape('shape:device-text' as TLShapeId)
                })
                const paragraph = page.locator('.ProseMirror p')
                await expect(paragraph).toHaveText('A')
                await paragraph.evaluate(el => {
                    const range = document.createRange()
                    range.selectNodeContents(el)
                    range.collapse(false)
                    const selection = document.getSelection()!
                    selection.removeAllRanges()
                    selection.addRange(range)
                })
                await page.keyboard.insertText(source.slice(1))
                await expect(paragraph).toHaveText(source)
                await page.keyboard.press('Escape')
                await expect(paragraph).toHaveCount(0)
            } else {
                const incoming = await anchoredText(source)
                expect((await request.put(endpoint(id), { data: Buffer.from(incoming.serialize()) })).ok()).toBe(true)
                await page.evaluate(async () => {
                    const controller = (window as unknown as {
                        __weftController: { session: { reconcile(): Promise<void> } }
                    }).__weftController
                    await controller.session.reconcile()
                })
            }
            await expect.poll(() => projection(page)).toEqual({ ...accepted, editable: false })
            if (change === 'local edit') expect(content(await read())).toBe('A')
            held.release()
            await expect.poll(async () => (await projection(page))?.rows).toEqual(['A سلام سلام', 'سلام Z'])
            await expect.poll(async () => content(await read())).toBe(source)
            if (change === 'local edit') expect(paint(await read())).toEqual(paint(initial))
        } finally {
            held.release()
        }
    })
}

test('a failed contextual face leaves no provisional page and reload can retry', async ({ page, request }) => {
    const initial = await anchoredText(source)
    const id = crypto.randomUUID()
    expect((await request.put(endpoint(id), { data: Buffer.from(initial.serialize()) })).ok()).toBe(true)
    const path = '**' + arabicFont
    const url = '/app/' + DOC + '/' + id
    await page.route(path, route => route.abort('failed'))
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(/Native text layout fonts are unavailable/)).toBeVisible()
    expect(await projection(page)).toBeNull()
    await expect(page.locator(inkSelector)).toHaveCount(0)

    await page.unroute(path)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect.poll(() => projection(page)).toEqual({
        rows: ['A سلام سلام', 'سلام Z'], offset: 363.5, editable: true,
    })
})
