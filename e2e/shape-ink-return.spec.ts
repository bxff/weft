import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { expect, type Page } from '@playwright/test'
import { crdtIdKey, linearizeRootText, Pen, PenColor, RmDocument, type CrdtId } from '../packages/rm-format/src/index'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import compact from '../fixtures/tldraw-compact/manifest.json' with { type: 'json' }
import words from '../fixtures/tldraw-compact/words.json' with { type: 'json' }
import { button, canvas, createLibrary, test } from './notebook'
import { debugEditor, downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

// Do not publish a tablet's writer UUID. The default control has the same
// block versions, pressure variation and fractional positions. A private
// run can supply the original byte-verified disposable page instead.
async function control() {
    const path = process.env.WEFT_TEST_COLOR_READBACK
    if (path) {
        const buffer = await readFile(path)
        const sha = createHash('sha256').update(buffer).digest('hex')
        // Physical compact lettering page. Its last line of type sits
        // lower than the palette fixture, above the same isolated pen.
        if (sha === '2d5e30bee4e6a48df89bee99a5229e20be6e218a0bd76baa5236c0b55a093cc0')
            return { buffer, count: 157, below: 520 }
        expect(sha).toBe('0f094600520bffb4de98ea65f9edf26c7c32aeb97ca3243f91075e9d02d99707')
        return { buffer, count: 1120, below: 450 }
    }
    return syntheticControl()
}

function syntheticControl() {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    for (const y of [130, 999]) {
        const custom = y === 130
        applyOps(doc, { shapes: [] }, [{
            type: 'paste-ink', ...(custom && { argb: 0xffdb7413 }),
            source: {
                kind: 'line', tool: Pen.FINELINER_2, color: custom ? PenColor.HIGHLIGHT : PenColor.BLACK,
                startingLength: 0, thicknessScale: 1, timestamp: { part1: 0, part2: 0 }, moveId: null,
                points: Array.from({ length: 17 }, (_, i) => ({
                    x: -289.371 + i * 32.15, y: y + 75.314 * Math.sin(i * 0.2), width: 24,
                    pressure: 61 + i * 12, speed: 13 * i, direction: i * 5,
                })),
            },
        }], { authorUuid })
    }
    for (const block of doc.blocks) if (block.type === 'sceneLineItem') block.version = { min: 2, current: 2 }
    return { buffer: Buffer.from(doc.serialize()), count: 2, below: 450 }
}

const saved = (page: Page) => downloadProjection(page, { privatePage: !!process.env.WEFT_TEST_COLOR_READBACK })

// Sync can renumber an author's slot. Compare stable CRDT identities,
// including move origins and timestamps, as well as every point and tag.
function nativeRef(doc: RmDocument) {
    const refs = new RefResolver(doc)
    return (id: CrdtId | null) => {
        if (!id || (id.part1 === 0 && id.part2 === 0)) return id
        const resolved = refs.toRef(id)
        if (!resolved) throw Error('Unresolved native identifier')
        return resolved
    }
}

function portable({ bytes, strokes }: Awaited<ReturnType<typeof downloadProjection>>) {
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    const ref = nativeRef(doc)
    const items = new Map(doc.blocks.flatMap(b => b.type === 'sceneLineItem' ? [[crdtIdKey(b.itemId), b] as const] : []))
    return strokes.map(({ id, line, argb }) => {
        const block = items.get(crdtIdKey(id))!
        return {
            id: ref(id), argb,
            meta: { layer: ref(block.parentId), version: block.version, header: block.headerExtension,
                extra: block.extraData, value: block.extraValueData, tool: line.tool, color: line.color,
                thickness: line.thicknessScale, start: line.startingLength },
            line: { ...line, moveId: ref(line.moveId), timestamp: ref(line.timestamp) },
        }
    })
}

test('native v2 ink imports, moves and syncs without disturbing existing paint', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    const { buffer, count, below } = await control()
    await page.getByLabel('Import files').setInputFiles({ name: 'Return.rm', mimeType: 'application/octet-stream', buffer })
    await openEditor(page, 'Return')
    const first = await saved(page)
    expect(first.bytes.equals(buffer)).toBe(true)
    expect(first.strokes).toHaveLength(count)
    const added = first.strokes.filter(s => s.argb === undefined)
    expect(added).toHaveLength(1)
    expect(added[0]!.line.tool).toBe(Pen.FINELINER_2)
    expect(added[0]!.line.color).toBe(PenColor.BLACK)
    expect(added[0]!.line.points).toHaveLength(17)
    await syncEditor(page)
    await button(page, 'Close').click()
    let moved = first
    await freshEditor(browser, key, 'Return', async other => {
        expect((await saved(other)).bytes.equals(buffer)).toBe(true)
        await other.evaluate(y => {
            const { editor } = window as unknown as Debug
            const all = editor.getCurrentPageShapes()
            const marks = all.filter(s => s.type === 'draw' && s.y > y)
            if (marks.length !== 1 || all.some(s => s.type !== 'draw')) throw Error('Unexpected native ink set ' + marks.length + '/' + all.length)
            const pen = marks[0]!
            editor.markHistoryStoppingPoint('Move the stock pen stroke')
            editor.select(pen.id)
            editor.updateShape({ type: 'draw', id: pen.id, x: pen.x + 32, y: pen.y - 12 })
            editor.selectNone()
        }, below)
        moved = await saved(other)
        const colors = (p: typeof first) => portable(p).filter(s => s.argb !== undefined)
        expect(isDeepStrictEqual(colors(moved), colors(first))).toBe(true)
        const after = moved.strokes.filter(s => s.argb === undefined)
        expect(after).toHaveLength(1)
        expect(after[0]!.line.points).toHaveLength(17)
        const source = portable(first).find(s => s.argb === undefined)!
        const translated = portable(moved).find(s => s.argb === undefined)!
        expect(isDeepStrictEqual(translated.meta, source.meta)).toBe(true)
        expect(isDeepStrictEqual(translated.line.moveId, source.id)).toBe(true)
        for (const [i, point] of added[0]!.line.points.entries()) {
            const p = after[0]!.line.points[i]!
            expect(p.x).toBe(Math.fround(point.x + 32 / RM_SCALE))
            expect(p.y).toBe(Math.fround(point.y - 12 / RM_SCALE))
            expect([p.width, p.pressure, p.direction, p.speed]).toEqual([point.width, point.pressure, point.direction, point.speed])
        }
    })
    await freshEditor(browser, key, 'Return', async other => {
        expect(isDeepStrictEqual(portable(await saved(other)), portable(moved))).toBe(true)
        if (count !== 2) return
        // An ordinary tagged line also takes the native translation path.
        const prior = moved.strokes.find(s => s.argb !== undefined)!
        await other.evaluate(() => {
            const { editor } = window as unknown as Debug
            const target = editor.getCurrentPageShapes().find(s => s.type === 'draw' && s.y < 320)!
            editor.markHistoryStoppingPoint('Move the colored stroke')
            editor.updateShape({ type: 'draw', id: target.id, x: target.x + 12.375 })
        })
        const result = await saved(other)
        const translated = result.strokes.find(s => s.argb === prior.argb)!
        expect(translated.line.points).toEqual(prior.line.points.map(p => ({ ...p, x: Math.fround(p.x + 12.375 / RM_SCALE) })))
        const plain = (p: typeof first) => portable(p).find(s => s.argb === undefined)
        expect(isDeepStrictEqual(plain(result), plain(moved))).toBe(true)
    })
})

test('moving a whole group by pointer preserves pen samples across undo, redo and reload', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    const { buffer } = syntheticControl()
    await page.getByLabel('Import files').setInputFiles({ name: 'Grouped.rm', mimeType: 'application/octet-stream', buffer })
    await openEditor(page, 'Grouped')
    const first = await saved(page)
    await page.keyboard.press('v')
    const start = await page.evaluate(({ x, y }) => {
        const { editor } = window as unknown as Debug
        const marks = editor.getCurrentPageShapes().filter(s => s.type === 'draw')
        if (marks.length !== 2) throw Error('Expected two native strokes')
        editor.markHistoryStoppingPoint('Group strokes')
        editor.groupShapes(marks.map(s => s.id))
        const group = editor.getOnlySelectedShape()!
        const pt = editor.pageToScreen({ x, y })
        return { x: pt.x, y: pt.y, gx: group.x, gy: group.y, zoom: editor.getZoomLevel() }
    // Hit the middle of the stroke, clear of the group resize handles.
    }, { x: first.strokes[0]!.line.points[8]!.x * RM_SCALE, y: first.strokes[0]!.line.points[8]!.y * RM_SCALE })
    const grouped = await saved(page)
    expect(isDeepStrictEqual(portable(first), portable(grouped))).toBe(true)
    await page.mouse.move(start.x + 2, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x + 42, start.y + 25, { steps: 12 })
    const displacement = () => page.evaluate(start => {
        const { editor } = window as unknown as Debug
        const group = editor.getCurrentPageShapes().find(s => s.type === 'group')
        if (!group) throw Error('Missing group')
        return { x: group.x - start.gx, y: group.y - start.gy }
    }, start)
    // tldraw processes pointer moves on the next animation frame.
    await expect.poll(async () => (await displacement()).x, { timeout: 8_000 }).toBeCloseTo(40 / start.zoom, 0)
    await page.mouse.up()
    const delta = await displacement()
    expect(delta.x).toBeCloseTo(40 / start.zoom, 0)
    expect(delta.y).toBeCloseTo(25 / start.zoom, 0)
    let previous = first
    const displaced = async (sign: number) => {
        const current = await saved(page)
        const actual = portable(current)
        const original = portable(first)
        expect(actual).toHaveLength(2)
        for (const [i, mark] of original.entries()) {
            const now = actual[i]!
            expect(now.meta).toEqual(mark.meta)
            expect(now.line.moveId).toEqual(mark.id)
            expect(now.id).not.toEqual(portable(previous)[i]!.id)
            expect(now.line.points).toHaveLength(mark.line.points.length)
            for (const [j, p] of mark.line.points.entries()) {
                const q = now.line.points[j]!
                for (const axis of ['x', 'y'] as const) {
                    const prior = previous.strokes[i]!.line.points[j]!
                    expect(q[axis]).toEqual(Math.fround(prior[axis] + sign * delta[axis] / RM_SCALE))
                }
                expect([q.pressure, q.width, q.direction, q.speed]).toEqual([p.pressure, p.width, p.direction, p.speed])
            }
        }
        previous = current
        return current
    }
    await displaced(1)
    await page.evaluate(() => { (window as unknown as Debug).editor.undo() })
    await displaced(-1)
    await page.evaluate(() => { (window as unknown as Debug).editor.redo() })
    const redone = await displaced(1)
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Grouped', async other => {
        expect(isDeepStrictEqual(portable(await saved(other)), portable(redone))).toBe(true)
        await expect(other.locator('.tl-shape[data-shape-type=group]')).toHaveCount(1)
    })
})

test('rotating the parent and resizing a child still bake the new paths', async ({ page }) => {
    await createLibrary(page)
    const { buffer } = syntheticControl()
    await page.getByLabel('Import files').setInputFiles({ name: 'Rotated.rm', mimeType: 'application/octet-stream', buffer })
    await openEditor(page, 'Rotated')
    const before = await saved(page)
    const ids = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        const ids = editor.getCurrentPageShapes().filter(s => s.type === 'draw').sort((a, b) => a.y - b.y).map(s => s.id)
        editor.groupShapes(ids)
        const group = editor.getOnlySelectedShape()!
        editor.markHistoryStoppingPoint('Turn both strokes')
        editor.updateShape({ type: 'group', id: group.id, rotation: Math.PI / 2 })
        return ids.map(String)
    })
    const turned = await saved(page)
    const colored = (p: typeof before) => p.strokes.find(s => s.argb !== undefined)!.line.points
    const span = (p: typeof before, axis: 'x' | 'y') => colored(p).at(-1)![axis] - colored(p)[0]![axis]
    expect(span(turned, 'y')).toBeCloseTo(span(before, 'x'), 0)
    expect(span(turned, 'x')).toBeCloseTo(-span(before, 'y'), 0)

    // With a quarter turn, +16 in child x cancels -16 in parent y.
    // Both records change in one transaction but no native sample moves.
    await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        const shapes = editor.getCurrentPageShapes()
        const group = shapes.find(s => s.type === 'group')!
        editor.run(() => {
            editor.updateShape({ id: group.id, type: 'group', y: group.y - 16 })
            for (const s of shapes) if (s.type === 'draw') {
                editor.updateShape({ id: s.id, type: 'draw', x: s.x + 16 })
            }
        })
    })
    expect(portable(await saved(page))).toEqual(portable(turned))

    await page.evaluate(key => {
        const { editor } = window as unknown as Debug
        const id = key as ShapeId
        const shape = editor.getShape(id)!
        editor.markHistoryStoppingPoint('Move along local x')
        editor.updateShape({ type: 'draw', id, x: shape.x + 16 })
    }, ids[0]!)
    const moved = await saved(page)
    expect(colored(moved)).toEqual(colored(turned).map(p => ({ ...p, y: Math.fround(p.y + 16 / RM_SCALE) })))
    const other = (p: typeof before) => portable(p).find(s => s.argb === undefined)
    expect(other(moved)).toEqual(other(turned))

    await page.evaluate(key => {
        const { editor } = window as unknown as Debug
        const id = key as ShapeId
        const shape = editor.getShape(id)!
        editor.markHistoryStoppingPoint('Resize and translate')
        editor.updateShape({ type: 'draw', id, x: shape.x + 16, props: { scaleX: 1.5 } })
    }, ids[0]!)
    const resized = await saved(page)
    expect(span(resized, 'y')).toBeCloseTo(span(moved, 'y') * 1.5, 0)
    expect(other(resized)).toEqual(other(moved))
})

// The full sweep opens 37 pages twice per browser. Every book is synthetic.
// The digests in devicePageSha256 came from the stock USB import.
async function archivePage(page: Page, index: number) {
    if (!index) return
    await button(page, 'Next page').click()
    await expect(button(page, 'Page ' + (index + 1))).toBeVisible()
    await expect(canvas(page)).toBeVisible()
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    await debugEditor(page)
}

async function moveImportedMark(page: Page, original: Awaited<ReturnType<typeof saved>>) {
    const selected = await page.evaluate(count => {
        const { editor } = window as unknown as Debug
        const marks = editor.getCurrentPageShapesSorted().filter(s => s.type === 'draw')
        if (marks.length !== count) throw Error(`Expected ${count} marks, found ${marks.length}`)
        const mark = marks[Math.floor(count / 2)]!
        editor.markHistoryStoppingPoint('Move an imported stroke')
        editor.select(mark.id)
        editor.updateShape({ id: mark.id, type: 'draw', x: mark.x + 12.375, y: mark.y - 8 })
        editor.selectNone()
        return mark.id
    }, original.strokes.length)
    const edited = await downloadProjection(page)
    const before = portable(original), after = portable(edited)
    expect(after.length).toBe(before.length)
    const changes = before.flatMap((s, i) => isDeepStrictEqual(s, after[i]) ? [] : [i])
    const i = Math.floor(before.length / 2)
    expect(changes).toEqual([i])
    const a = before[i]!, b = after[i]!
    if (!a.id || !('authorUuid' in a.id)) throw Error('Missing imported mark identity')
    expect(selected).toBe(`shape:native-${a.id.authorUuid}-${a.id.clock}`)
    expect(b.id).not.toEqual(a.id)
    expect(b.argb).toBe(a.argb)
    expect(b.meta).toEqual(a.meta)
    expect(b.line.moveId).toEqual(a.id)
    expect(b.line.points).toEqual(a.line.points.map(p => ({
        ...p, x: Math.fround(p.x + 12.375 / RM_SCALE), y: Math.fround(p.y - 8 / RM_SCALE),
    })))
    return edited.bytes
}

async function editImportedColumn(page: Page, original: Buffer) {
    const rows = (bytes: Buffer) => {
        const doc = RmDocument.parse(bytes, { strictFraming: true })
        const ref = nativeRef(doc)
        return linearizeRootText(doc.rootTextBlock!.text).map(p => ({ ...p, startId: ref(p.startId) }))
    }
    const expected = rows(original)
    expect(expected.map(p => p.spans.map(s => s.text).join(''))).toEqual(
        Array.from({ length: 7 }, (_, i) => 'Row ' + (i + 1)))
    await page.getByTestId('tools.device-text').click()
    await expect(page.locator('[data-shape-type=device-text] .ProseMirror')).toBeFocused()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.insertText(' edit')
    await page.keyboard.press('Escape')
    const edited = await downloadProjection(page)
    expect(edited.strokes).toHaveLength(0)
    expected.at(-1)!.spans.at(-1)!.text += ' edit'
    expect(rows(edited.bytes)).toEqual(expected)
    return edited.bytes
}

for (const book of process.env.WEFT_TEST_COMPACT_RETURN === '1' ? [...compact.books, words.book] : []) {
    test('stock archive imports, edits and reopens every page of ' + book.name, async ({ page, browser }) => {
        test.setTimeout(540_000)
        const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
        const key = await createLibrary(page)
        const name = book.name + '.rmdoc'
        const buffer = await readFile('fixtures/tldraw-compact/' + name)
        expect(digest(buffer)).toBe(book.archive)
        expect(book.pages.map(p => p.sha256)).toEqual(book.devicePageSha256)
        await page.getByLabel('Import files').setInputFiles({ name, mimeType: 'application/zip', buffer })
        await openEditor(page, book.name)
        const hashes: string[] = []
        for (const [i, info] of book.pages.entries()) {
            await test.step('Import and edit ' + info.name, async () => {
                await archivePage(page, i)
                const first = await downloadProjection(page)
                expect(digest(first.bytes)).toBe(info.sha256)
                expect(first.strokes.length).toBe(info.lines)
                expect(first.strokes.reduce((n, s) => n + s.line.points.length, 0)).toBe(info.points)
                const bytes = info.lines ? await moveImportedMark(page, first) : await editImportedColumn(page, first.bytes)
                expect(digest(bytes)).not.toBe(info.sha256)
                hashes.push(digest(bytes))
            })
        }
        await syncEditor(page)
        await button(page, 'Close').click()
        await expect(button(page, book.name)).toBeVisible()
        await freshEditor(browser, key, book.name, async other => {
            for (const [i, info] of book.pages.entries()) {
                await archivePage(other, i)
                expect(digest((await downloadProjection(other)).bytes), info.name).toBe(hashes[i])
            }
        })
    })
}
