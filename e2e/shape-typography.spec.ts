import { expect, type Page } from '@playwright/test'
import { Pen, RmDocument } from '../packages/rm-format/src/index'
import { itemRefKey } from '../packages/sync-engine/src/types'
import { tabletFixture } from './v3'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, download, downloadProjection, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

type Box = { left: number; top: number; w: number; h: number }

async function compareLabels(page: Page, strokes: Awaited<ReturnType<typeof download>>, box: Box, rows: number, columns: number) {
    const { sdk, native, width, height } = await comparePaint(page, strokes, box)
    const cells = Array.from({ length: rows * columns }, () => ({
        browser: 0, tabletModel: 0, missing: 0, extra: 0, overlap: 0, shifted: 0,
    }))
    const dark = (data: Uint8Array | Uint8ClampedArray, x: number, y: number) =>
        x >= 0 && x < width && y >= 0 && y < height && data[(x + width * y) * 4 + 1]! < 170
    const near = (data: Uint8Array | Uint8ClampedArray, x: number, y: number) => {
        for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) if (dark(data, x + i, y + j)) return true
        return false
    }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const cell = cells[Math.floor(y * rows / height) * columns + Math.floor(x * columns / width)]!
        if (dark(sdk, x, y)) {
            cell.browser++
            if (dark(native, x, y)) cell.overlap++
            if (!near(native, x, y)) cell.missing++
            if (!near(native, x + 16, y + 12)) cell.shifted++
        }
        if (dark(native, x, y)) {
            cell.tabletModel++
            if (!near(sdk, x, y)) cell.extra++
        }
    }
    await test.info().attach('Browser labels and modeled native ink', {
        body: JSON.stringify(cells), contentType: 'application/json',
    })
    for (const cell of cells) {
        expect(cell.browser).toBeGreaterThan(25)
        expect(cell.tabletModel).toBeGreaterThan(25)
        expect(cell.missing / cell.browser).toBeLessThan(0.05)
        expect(cell.extra / cell.tabletModel).toBeLessThan(0.05)
        expect(cell.missing).toBeLessThan(cell.shifted)
    }
    return cells
}

test('cold rich labels use all sixteen faces and survive a native download and fresh edit', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Type')
    await openEditor(page, 'Type')
    const id = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const fonts = ['draw', 'sans', 'serif', 'mono'] as const
        const inline = (text: string, ...marks: string[]) => ({ type: 'text', text, marks: marks.map(type => ({ type })) })
        for (const [col, font] of fonts.entries()) {
            for (let row = 0; row < 4; row++) {
                const sample = [
                    { type: 'heading', attrs: { level: 1 }, content: [inline('Ag', 'italic')] },
                    { type: 'heading', attrs: { level: 2 }, content: [inline('code', 'code')] },
                    { type: 'heading', attrs: { level: 3 }, content: [inline('Proof')] },
                    { type: 'paragraph', content: [inline('Ink', 'bold', 'italic'), inline(' W', 'strike', 'underline')] },
                ][row]!
                editor.createShape({ type: 'text', x: -272 + col * 140, y: 72 + 124 * row,
                    props: {
                        font, size: 's', autoSize: false, w: 124, textAlign: row === 2 ? 'end' : row === 3 ? 'middle' : 'start',
                        richText: { type: 'doc', content: [sample, {
                            type: 'paragraph', content: [inline('a '), inline('b ', 'bold'), inline('c ', 'italic'), inline('d', 'highlight')],
                        }] },
                    },
                })
            }
        }
        editor.selectNone()
        return editor.getCurrentPageShapes().find(s => s.type === 'text' && s.props.font === 'serif' && s.y === 72)!.id
    })
    const headings = page.locator('[data-shape-type=text] .tl-text-content h1')
    await expect(headings).toHaveCount(4)
    await expect(headings.first()).toHaveCSS('font-size', '36px')
    await expect(headings.first()).toHaveCSS('font-weight', '700')
    const downloaded = await download(page)
    expect(downloaded.filter(s => s.line.tool === Pen.HIGHLIGHTER_2 && s.argb === 0xfffddd00)).toHaveLength(16)
    await compareLabels(page, downloaded, { left: -280, top: 66, w: 560, h: 496 }, 4, 4)
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Type', async other => {
        expect(await download(other)).toEqual(downloaded)
        const heading = other.locator(`[data-shape-id="${id}"] .tl-text-content h1`)
        await expect(heading).toHaveText('Ag')
        await heading.dblclick()
        const editing = other.locator(`[data-shape-id="${id}"] .ProseMirror`)
        await expect(editing).toBeFocused()
        // Place the caret after the actual second glyph. The heading's
        // hit box can span the full paragraph, including empty space.
        const title = editing.locator('h1')
        const end = await title.evaluate(h => {
            const range = document.createRange()
            range.selectNodeContents(h)
            const rect = range.getBoundingClientRect()
            return { x: rect.right - 1, y: rect.top + rect.height / 2 }
        })
        await other.mouse.click(end.x, end.y)
        await expect.poll(() => title.evaluate(h => {
            const s = document.getSelection()
            return s?.isCollapsed && h.contains(s.anchorNode) && s.anchorOffset === 2
        })).toBe(true)
        await other.keyboard.type('e')
        await expect(title).toHaveText('Age')
        await other.keyboard.press('Escape')
        await expect(heading).toHaveText('Age')
        expect(await download(other)).not.toEqual(downloaded)
    })
    await freshEditor(browser, key, 'Type', async other => {
        await expect(other.locator(`[data-shape-id="${id}"] .tl-text-content h1`)).toHaveText('Age')
    })
})

async function toggleTopTask(page: Page, id: ShapeId, checked: boolean) {
    const task = page.locator(`[data-shape-id="${id}"] .tl-text-content li[data-type=taskItem]`).first()
    await expect(task).toHaveAttribute('data-checked', String(!checked))
    const box = await task.locator('label > span').first().boundingBox()
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await expect(task).toHaveAttribute('data-checked', String(checked))
}

// A fresh writer can renumber the file's author table. Compare portable
// identities as well as paint, so unrelated strokes cannot be replaced.
function taskPage({ bytes, strokes }: Awaited<ReturnType<typeof downloadProjection>>) {
    const refs = new RefResolver(RmDocument.parse(bytes))
    return strokes.map(({ id, line: { timestamp, ...line }, argb }) => {
        const item = refs.toRef(id)
        if (!item || !refs.toRef(timestamp)) throw Error('Unknown native author')
        return { item, written: refs.toRef(timestamp), line, argb }
    })
}

test('list markers include empty items, nested shapes and editable task boxes after a fresh sync', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Tasks')
    await openEditor(page, 'Tasks')
    const ids = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const p = (text = '') => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] })
        const item = (text = '', child?: object) => ({ type: 'listItem', content: [p(text), ...child ? [child] : []] })
        const bullet = (child?: object) => ({ type: 'bulletList', content: [item('', child)] })
        const tasks = Array.from({ length: 6 }, (_, i) => ({
            type: 'taskItem', attrs: { checked: i % 2 === 1 }, content: [p(i ? 'Ink' : '')],
        }))
        for (const [column, font] of (['draw', 'sans', 'mono', 'serif'] as const).entries()) {
            editor.createShape({ type: 'text', x: -268 + 140 * column, y: 84, props: {
                font, size: 'm', w: 126, autoSize: false,
                richText: { type: 'doc', content: [
                    { type: 'taskList', content: tasks },
                    bullet(bullet(bullet())),
                    { type: 'orderedList', attrs: { start: 12 }, content: [item('B'), item()] },
                ] },
            } })
        }
        editor.selectNone()
        return editor.getCurrentPageShapes().filter(s => s.type === 'text').sort((a, b) => a.x - b.x).map(s => s.id)
    })
    await expect(page.locator('.tl-text-content li[data-type=taskItem]')).toHaveCount(24)
    const initial = await downloadProjection(page)
    const before = taskPage(initial)
    const cells = await compareLabels(page, initial.strokes, { left: -280, top: 84, w: 560, h: 352 }, 11, 4)
    // A blank bullet, hollow circle and square must each contribute a
    // visible native mark, independent of any nearby text.
    expect(cells.slice(24, 36).every(c => c.overlap > 15)).toBe(true)
    await syncEditor(page)
    await button(page, 'Close').click()
    const ticks = (strokes: typeof before) => strokes.filter(s => s.line.points.length === 3)
    let checked = before
    const toggle = async (target: Page, prior: typeof before, on: boolean) => {
        const marks = taskPage(await downloadProjection(target))
        expect(marks.length).toBe(before.length + Number(on))
        expect(ticks(marks).length).toBe(ticks(before).length + Number(on))
        if (on) {
            const old = new Set(prior.map(mark => itemRefKey(mark.item)))
            expect(marks.filter(mark => old.has(itemRefKey(mark.item)))).toEqual(prior)
        } else {
            // Removing the first tick may retire the three following
            // ticks of this label. Every letter, box and other list stays.
            const body = (a: typeof before) => a.filter(({ line }) =>
                line.points.length !== 3 || line.points[0]!.x * RM_SCALE > -140)
            expect(body(before)).toHaveLength(before.length - 3)
            expect(body(marks)).toEqual(body(before))
            const paint = (a: typeof before) => a.map(({ line, argb }) => ({ line, argb }))
            expect(paint(marks)).toEqual(paint(before))
        }
        return marks
    }
    await freshEditor(browser, key, 'Tasks', async other => {
        expect(taskPage(await downloadProjection(other))).toEqual(before)
        await toggleTopTask(other, ids[0]!, true)
        checked = await toggle(other, before, true)
        await other.keyboard.press('ControlOrMeta+z')
        const undone = await toggle(other, checked, false)
        await other.keyboard.press('ControlOrMeta+Shift+z')
        checked = await toggle(other, undone, true)
    })
    await freshEditor(browser, key, 'Tasks', async other => {
        expect(taskPage(await downloadProjection(other))).toEqual(checked)
        await toggleTopTask(other, ids[0]!, false)
        await toggle(other, checked, false)
    })
})

test('changing paragraph direction moves the native text and preserves marks through reload', async ({ page, browser }) => {
    const key = await createLibrary(page)
    await createItem(page, 'Direction')
    await openEditor(page, 'Direction')
    const id = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const paragraph = { type: 'paragraph', attrs: { dir: 'ltr' }, content: [
            { type: 'text', text: 'Ab', marks: [{ type: 'italic' }] },
            { type: 'text', text: 'CD', marks: [{ type: 'link', attrs: { href: 'https://example.invalid/' } }] },
        ] }
        editor.createShape({ type: 'text', x: -196, y: 110, props: {
            font: 'serif', autoSize: false, size: 'm', w: 392, textAlign: 'start',
            richText: { type: 'doc', content: [paragraph] },
        } })
        return String(editor.getCurrentPageShapes().find(s => s.type === 'text')!.id)
    })
    const before = await download(page)
    expect(before.length).toBeGreaterThan(4)
    expect(before.some(s => s.argb === 0xff3182ed)).toBe(true)
    expect(before.every(s => s.line.points.every(p => p.x < 0))).toBe(true)
    await page.evaluate((id: string) => {
        const editor = (window as unknown as Debug).editor
        const shape = editor.getShape(id as ShapeId)
        if (shape?.type !== 'text') throw Error('Text missing')
        editor.updateShape({ id: shape.id, type: shape.type, props: { richText: {
            type: 'doc', content: [{ ...shape.props.richText.content[0] as object, attrs: { dir: 'rtl' } }],
        } } })
    }, id)
    await expect(page.locator('.tl-text-content p')).toHaveAttribute('dir', 'rtl')
    const rtl = await download(page)
    expect(rtl.length).toBe(before.length)
    expect(rtl.every(s => s.line.points.every(p => p.x > 0))).toBe(true)
    await compareLabels(page, rtl, { left: -210, top: 100, w: 420, h: 60 }, 1, 1)
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Direction', async other => {
        await expect(other.locator('.tl-text-content p')).toHaveAttribute('dir', 'rtl')
        await expect(other.locator('.tl-text-content a')).toHaveAttribute('href', 'https://example.invalid/')
        expect(await download(other)).toEqual(rtl)
        await other.evaluate((id: string) => {
            const editor = (window as unknown as Debug).editor
            editor.updateShape({ id: id as ShapeId, type: 'text', x: -162 })
        }, id)
        const shifted = await download(other)
        expect(shifted.length).toBe(rtl.length)
        for (const [i, entry] of shifted.entries()) {
            expect(entry.argb).toBe(rtl[i]!.argb)
            const x = entry.line.points[0]!.x
            expect(Math.abs((x - rtl[i]!.line.points[0]!.x) * RM_SCALE - 34)).toBeLessThan(0.01)
        }
    })
})

test('scaled labels keep markers, fallback runs and a rounded arrow gap in a rotated nested group', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Annotations')
    await openEditor(page, 'Annotations')
    const group = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const word = (text: string) => ({ type: 'text', text })
        const p = (text: string) => ({ type: 'paragraph', content: text ? [word(text)] : [] })
        const tasks = (text: string) => ({ type: 'doc', content: [{ type: 'taskList', content: [{
            type: 'taskItem', attrs: { checked: true }, content: [p(text)],
        }] }] })
        editor.createShape({ type: 'text', x: -246, y: 130, rotation: 0.12, props: {
            scale: 1.25, w: 165, autoSize: false, size: 's', font: 'sans',
            richText: { type: 'doc', content: [
                { type: 'paragraph', content: [word('A\tB'), { type: 'hardBreak' }, word('cafe\u0301')] },
                p('مرحبا'), p('שלום'),
            ] },
        } })
        editor.createShape({ type: 'geo', x: 32, y: 115, props: {
            geo: 'ellipse', w: 203.5, h: 124.2, size: 'l', dash: 'none', fill: 'none', scale: 1.2,
            font: 'mono', align: 'end', verticalAlign: 'end', richText: tasks(''),
        } })
        editor.createShape({ type: 'note', x: -221, y: 365, rotation: -0.09, props: {
            scale: 0.93, color: 'yellow', size: 'm', font: 'draw', align: 'middle', verticalAlign: 'start',
            richText: { type: 'doc', content: [
                { type: 'heading', attrs: { level: 3 }, content: [word('Brief')] },
                { type: 'orderedList', attrs: { start: 9 }, content: [
                    { type: 'listItem', content: [p('Read')] },
                    { type: 'listItem', content: [p('Write')] },
                ] },
            ] },
        } })
        editor.createShape({ type: 'arrow', x: 40, y: 375, props: {
            start: { x: 0, y: 0 }, end: { x: 203, y: 102 }, bend: 32, scale: 1.125,
            size: 'm', dash: 'solid', font: 'serif', richText: tasks('Next'),
        } })
        const ids = editor.getCurrentPageShapes().filter(s => ['geo', 'text', 'note', 'arrow'].includes(s.type))
            .sort((a, b) => a.y - b.y).map(s => s.id)
        editor.groupShapes(ids.slice(0, 2))
        editor.groupShapes([...editor.getSelectedShapeIds(), ...ids.slice(2)])
        const parent = editor.getOnlySelectedShape()!
        editor.rotateShapesBy([parent.id], 0.06)
        editor.selectNone()
        return String(parent.id)
    })
    await expect(page.locator('[data-shape-type=group]')).toHaveCount(2)
    await expect(page.locator('.tl-text-content input:checked')).toHaveCount(2)
    const first = await download(page)
    await compareLabels(page, first, { left: -280, top: 72, w: 560, h: 520 }, 2, 2)
    await syncEditor(page)
    await button(page, 'Close').click()
    let moved = first
    await freshEditor(browser, key, 'Annotations', async other => {
        expect(await download(other)).toEqual(first)
        await other.evaluate((group: string) => {
            const editor = (window as unknown as Debug).editor
            const target = editor.getShape(group as ShapeId)
            if (target?.type !== 'group') throw Error('Missing parent')
            editor.updateShape({ id: target.id, type: 'group', x: target.x + 16, y: target.y - 9 })
        }, group)
        moved = await download(other)
        expect(moved.length).toBe(first.length)
        let worst = 0
        for (const [i, { line, argb }] of moved.entries()) {
            expect(argb).toBe(first[i]!.argb)
            const original = first[i]!.line
            expect(line.tool).toBe(original.tool)
            expect(line.points.length).toBe(original.points.length)
            for (const [j, point] of line.points.entries()) {
                const p = original.points[j]!
                worst = Math.max(worst, Math.abs((point.x - p.x) * RM_SCALE - 16), Math.abs((point.y - p.y) * RM_SCALE + 9))
            }
        }
        expect(worst).toBeLessThan(0.01)
    })
    await freshEditor(browser, key, 'Annotations', async other => {
        await expect(other.locator('.tl-text-content input:checked')).toHaveCount(2)
        expect(await download(other)).toEqual(moved)
    })
})

test('blank arrow labels cut the rotated shaft only while the SDK shows the box', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    await createItem(page, 'Spaces')
    await openEditor(page, 'Spaces')
    const ids = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const p = (content: object[] = []) => ({ type: 'paragraph', content })
        const rows = [
            [p([{ type: 'text', text: '      ' }])],
            [p(), p()], [p([{ type: 'hardBreak' }])], [p()],
        ]
        for (const [i, content] of rows.entries()) editor.createShape({
            type: 'arrow', x: -185, y: 105 + i * 96, rotation: 0.09,
            props: { start: { x: 0, y: 0 }, end: { x: 370, y: 0 }, size: 'l', dash: 'solid', font: 'mono',
                richText: { type: 'doc', content } },
        })
        return editor.getCurrentPageShapes().filter(s => s.type === 'arrow').sort((a, b) => a.y - b.y).map(s => String(s.id))
    })
    const before = await download(page)
    const box = { left: -216, top: 72, w: 432, h: 384 }
    await compareLabels(page, before, box, 4, 1)
    const shaftLengths = (strokes: typeof before) => strokes.flatMap(({ line }) => {
        const a = line.points.at(0)!, b = line.points.at(-1)!
        const d = Math.hypot(a.x - b.x, a.y - b.y) * RM_SCALE
        return d > 80 ? [d] : []
    })
    expect(shaftLengths(before).filter(d => d > 300)).toHaveLength(1)
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Spaces', async other => {
        expect(await download(other)).toEqual(before)
        await other.evaluate((ids: string[]) => {
            const editor = (window as unknown as Debug).editor
            for (const id of ids) editor.updateShape({ id: id as ShapeId, type: 'arrow', props: {
                richText: { type: 'doc', content: [{ type: 'paragraph' }] },
            } })
        }, ids)
        const cleared = await download(other)
        expect(shaftLengths(cleared).filter(d => d > 300)).toHaveLength(4)
        await compareLabels(other, cleared, box, 4, 1)
    })
})

test('empty and directional markers follow mounted list layout including a narrow geo', async ({ page }) => {
    test.setTimeout(180_000)
    await createLibrary(page)
    await createItem(page, 'Narrow')
    await openEditor(page, 'Narrow')
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const item = (text: string, dir: string) => ({ type: 'listItem', attrs: { dir }, content: [
            { type: 'paragraph', attrs: { dir }, content: [{ type: 'text', text }] },
        ] })
        editor.createShape({ type: 'geo', x: -139, y: 130, rotation: 0.1, props: {
            geo: 'rectangle', w: 32, h: 90, size: 'xl', dash: 'none', fill: 'none', font: 'sans',
            align: 'start', verticalAlign: 'start',
            richText: { type: 'doc', content: [{ type: 'paragraph', content: [
                { type: 'text', text: 'W', marks: [{ type: 'underline' }, { type: 'highlight' }] },
            ] }] },
        } })
        for (const [i, dir] of ['ltr', 'rtl'].entries()) editor.createShape({
            type: 'text', x: i ? -246 : 48, y: i ? 337 : 125, props: {
                font: 'draw', size: 'm', autoSize: false, w: 218, textAlign: 'start',
                richText: { type: 'doc', content: [
                    { type: 'orderedList', attrs: { dir, start: 12, type: i ? '1' : 'i' }, content: [
                        item(i ? 'אבג' : 'First', dir), item(i ? 'דהו' : 'Second', dir),
                    ] },
                ] },
            },
        })
        editor.createShape({ type: 'text', x: 45, y: 337, props: {
            font: 'mono', size: 'm', autoSize: false, w: 180,
            richText: { type: 'doc', content: [
                { type: 'orderedList', content: [item('\u200b', 'ltr'), item('OK', 'ltr')] },
            ] },
        } })
    })
    await expect(page.locator('.tl-text-content ol')).toHaveCount(3)
    // A late font can remount the list between resolving Playwright's
    // element handles and reading their styles. WebKit then returns empty
    // strings for the detached nodes. Query and measure in the same turn.
    const listStyles = await page.evaluate(async () => {
        await document.fonts.ready
        return Array.from(document.querySelectorAll('.tl-text-content ol > li:first-child'), item => {
            const style = getComputedStyle(item)
            return { type: style.listStyleType, dir: style.direction }
        })
    })
    await test.info().attach('Mounted list styles', { body: JSON.stringify(listStyles), contentType: 'application/json' })
    const strokes = await download(page)
    expect(listStyles.map(s => s.dir).sort()).toEqual(['ltr', 'ltr', 'rtl'])
    expect(listStyles.map(s => s.type)).toEqual(['decimal', 'decimal', 'decimal'])
    const first = strokes.flatMap(s => s.line.points).filter(p => p.x < 0 && p.y * RM_SCALE < 265)
    expect(first.length).toBeGreaterThan(2)
    const local = first.map(p => Math.cos(0.1) * (p.x * RM_SCALE + 139) + Math.sin(0.1) * (p.y * RM_SCALE - 130))
    expect(Math.max(...local)).toBeLessThan(32.01)
    expect(local.some(x => Math.abs(x - 32) < 0.01)).toBe(true)
    await compareLabels(page, strokes, { left: -268, top: 80, w: 536, h: 420 }, 2, 2)
    await syncEditor(page)
})

test('ending an ordinary task edit with no text follows SDK removal and retires its native ink', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    await createItem(page, 'Blank')
    await openEditor(page, 'Blank')
    await checkedLetter(page)
    const task = page.locator('.tl-text-content li[data-checked=true] p')
    await expect(task).toHaveText('A')
    expect((await download(page)).length).toBeGreaterThan(2)
    await task.dblclick()
    const input = page.locator('.ProseMirror')
    await expect(input).toBeFocused()
    await page.keyboard.press('End')
    await page.keyboard.press('Backspace')
    await expect(input).toHaveText('')
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-shape-type=text]')).toHaveCount(0)
    expect(await download(page)).toEqual([])
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Blank', async other => {
        await expect(other.locator('[data-shape-type=text]')).toHaveCount(0)
        expect(await download(other)).toEqual([])
    })
})

async function checkedLetter(page: Page) {
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        editor.createShape({ type: 'text', x: -140, y: 130, props: { font: 'mono', w: 260, autoSize: false,
            richText: { type: 'doc', content: [{ type: 'taskList', content: [
                { type: 'taskItem', attrs: { checked: true }, content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'A' }] },
                ] },
            ] }] },
        } })
    })
}

test('erasing the sole task letter in a native revision keeps the original box and tick as ink', async ({ page, baseURL, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!, true)
    await page.goto('/library')
    await createItem(page, 'Last glyph')
    await openEditor(page, 'Last glyph')
    await syncEditor(page)
    await checkedLetter(page)
    const before = taskPage(await downloadProjection(page))
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Last glyph')).toBeVisible()
    // A separate client writes only a v6 native tombstone revision.
    const receipt: { erased: Record<number, string[]> } = JSON.parse(await tablet('erase-glyphs', 0))
    const removed = new Set(receipt.erased[0])
    const survivors = before.filter(mark => !removed.has(itemRefKey(mark.item)))
    expect(removed.size).toBeGreaterThan(0)
    expect(survivors.length).toBeGreaterThanOrEqual(2)
    expect(survivors.length + removed.size).toBe(before.length)
    await freshEditor(browser, key, 'Last glyph', async other => {
        await syncEditor(other)
        expect(taskPage(await downloadProjection(other))).toEqual(survivors)
        // The native revision engine retires an ordinary text association
        // after all its letters have gone. Never resurrect the erased A.
        await expect(other.locator('[data-shape-type=text]')).toHaveCount(0)
        await expect(other.getByTestId('detached-actions')).toHaveCount(0)
    })
})

test('line controls, invisible text and mixed fallback keep browser layout and original erase indices', async ({ page, baseURL, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    const tablet = await tabletFixture(page, baseURL!, true)
    await page.goto('/library')
    await createItem(page, 'Controls')
    await openEditor(page, 'Controls')
    await syncEditor(page)
    await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        editor.createShape({ type: 'text', x: -90, y: 120, props: { font: 'mono', w: 180, autoSize: false,
            richText: { type: 'doc', content: [{ type: 'paragraph', content: [
                { type: 'text', text: 'AB\r\nאב\r\u200bC\u2060D' },
            ] }] },
        } })
    })
    const download1 = await downloadProjection(page)
    const before = taskPage(download1)
    await compareLabels(page, download1.strokes, { left: -100, top: 100, w: 200, h: 145 }, 1, 1)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Controls')).toBeVisible()
    const receipt: { erased: Record<number, string[]> } = JSON.parse(await tablet('erase-glyphs', 10))
    const removed = new Set(receipt.erased[10])
    expect(removed.size).toBeGreaterThan(0)
    const survivors = before.filter(mark => !removed.has(itemRefKey(mark.item)))
    expect(survivors.length + removed.size).toBe(before.length)
    await freshEditor(browser, key, 'Controls', async other => {
        await syncEditor(other)
        expect(taskPage(await downloadProjection(other))).toEqual(survivors)
    })
})

test('a new fill stays below the original dots and letters through undo, redo and reload', async ({ page, browser }) => {
    const name = 'Dotted label'
    const key = await createLibrary(page)
    await createItem(page, name)
    await openEditor(page, name)
    const id = 'shape:dots'
    const label = (first: string) => ({ type: 'doc', content: [first, '80808080'].map(text =>
        ({ type: 'paragraph', content: [{ type: 'text', text }] })) })
    await page.evaluate(({ id, richText }) => {
        const { editor } = window as unknown as Debug
        editor.createShape({ id: id as ShapeId, type: 'geo', x: -112, y: 180, props: {
            geo: 'rectangle', w: 224, h: 132, dash: 'dotted', size: 's', fill: 'none', color: 'blue',
            font: 'mono', labelColor: 'black', richText,
        } })
    }, { id, richText: label('B8080808') })
    const read = async (target: Page) => taskPage(await downloadProjection(target))
    const initial = await read(page)
    expect(initial.length).toBeGreaterThan(70)
    const paint = (marks: typeof initial) => marks.map(({ line, argb }) => ({ line, argb }))
    const fill = (target: Page, fill: 'none' | 'solid' | 'pattern') => target.evaluate(({ id, fill }) => {
        const { editor } = window as unknown as Debug
        editor.markHistoryStoppingPoint()
        editor.updateShape({ id: id as ShapeId, type: 'geo', props: { fill } })
    }, { id, fill })
    await fill(page, 'solid')
    const solid = await read(page)
    expect(solid).toHaveLength(initial.length + 1)
    expect(solid.slice(1)).toEqual(initial)
    await page.keyboard.press('ControlOrMeta+z')
    const undone = await read(page)
    expect(paint(undone)).toEqual(paint(initial))
    await page.keyboard.press('ControlOrMeta+Shift+z')
    const redone = await read(page)
    expect(paint(redone)).toEqual(paint(solid))
    expect(redone.slice(1)).toEqual(undone)
    await syncEditor(page)
    await button(page, 'Close').click()
    let patterned = redone
    await freshEditor(browser, key, name, async other => {
        expect(await read(other)).toEqual(redone)
        await fill(other, 'none')
        const clear = await read(other)
        expect(paint(clear)).toEqual(paint(initial))
        await fill(other, 'pattern')
        patterned = await read(other)
        expect(patterned.length).toBeGreaterThan(initial.length + 1000)
        expect(patterned.slice(-clear.length)).toEqual(clear)
    })
    await freshEditor(browser, key, name, async other => {
        expect(await read(other)).toEqual(patterned)
        await other.evaluate(({ id, richText }) => {
            const { editor } = window as unknown as Debug
            const [shape] = editor.getCurrentPageShapes()
            if (shape?.type !== 'geo' || shape.id !== id || shape.props.fill !== 'pattern') throw Error('Expected editable rectangle')
            editor.updateShape({ id: shape.id, type: 'geo', props: { richText } })
        }, { id, richText: label('88080808') })
        const edited = await read(other)
        expect(edited).toHaveLength(patterned.length)
        // A replacement can invalidate later letters when concurrent
        // writers change different parts. The preceding pattern and dots
        // are still an unchanged prefix.
        const start = edited.findIndex((mark, i) => itemRefKey(mark.item) !== itemRefKey(patterned[i]!.item))
        expect(start).toBeGreaterThan(patterned.length - initial.length)
        expect(start).toBeLessThan(patterned.length - 10)
        expect(edited[start]!.line.points).not.toEqual(patterned[start]!.line.points)
        expect(edited.slice(0, start)).toEqual(patterned.slice(0, start))
        expect(paint(edited.slice(start + 1))).toEqual(paint(patterned.slice(start + 1)))
    })
})

test('fallback words reach native lines and preserve the original characters', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Scripts')
    await openEditor(page, 'Scripts')
    const words = ['שלום', 'مرحبا', '日本語', 'हिन्दी', 'شكراً', '測試', '가을', 'हैदराबाद', 'מכתב', 'กรุงเทพ', '请稍等', 'മലയാളം']
    const ids = await page.evaluate(words => {
        const editor = (window as unknown as Debug).editor
        for (const [i, text] of words.entries()) {
            const x = -250 + 262 * (i % 2)
            const y = 89 + 71 * Math.floor(i / 2)
            editor.createShape({ type: 'text', x, y, props: {
                font: 'sans', size: 'm', w: 218, autoSize: false,
                richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
            } })
        }
        editor.selectNone()
        return editor.getCurrentPageShapes().filter(s => s.type === 'text').map(s => String(s.id))
    }, words)
    expect(ids).toHaveLength(words.length)
    const current = await downloadProjection(page)
    // Even an isolated mask pixel needs a nonzero native segment.
    expect(current.strokes.every(({ line: { points } }) =>
        points.some(p => p.x !== points[0]!.x || p.y !== points[0]!.y))).toBe(true)
    const cells = await compareLabels(page, current.strokes, { left: -262, top: 78, w: 524, h: 426 }, 6, 2)
    let common = 0, union = 0
    for (const cell of cells) {
        common += cell.overlap
        union += cell.browser + cell.tabletModel - cell.overlap
    }
    // At the fixed camera the old Firefox board measured 55% because
    // several faces used a different baseline from the bundled font.
    expect(common / union).toBeGreaterThan(0.70)
    await syncEditor(page)
    await button(page, 'Close').click()
    let committed = current
    await freshEditor(browser, key, 'Scripts', async other => {
        expect((await downloadProjection(other)).bytes.equals(current.bytes)).toBe(true)
        for (const [i, id] of ids.entries())
            await expect(other.locator(`[data-shape-id="${id}"] .tl-text-content`)).toHaveText(words[i]!)
        await other.evaluate(id => {
            const { editor } = window as unknown as Debug
            editor.markHistoryStoppingPoint()
            editor.updateShape({ id: id as ShapeId, type: 'text', rotation: 0.14, props: { color: 'blue', scale: 1.1 } })
        }, ids[2]!)
        const edited = await downloadProjection(other)
        expect(edited.strokes.some(s => s.argb === 0xff4465e9)).toBe(true)
        const paint = (page: typeof current) => taskPage(page).map(({ line, argb }) => ({ line, argb }))
        await other.evaluate(() => { (window as unknown as Debug).editor.undo() })
        expect(paint(await downloadProjection(other))).toEqual(paint(current))
        await other.evaluate(() => { (window as unknown as Debug).editor.redo() })
        committed = await downloadProjection(other)
        expect(paint(committed)).toEqual(paint(edited))
    })
    await freshEditor(browser, key, 'Scripts', async other => {
        expect(taskPage(await downloadProjection(other))).toEqual(taskPage(committed))
        await expect(other.locator(`[data-shape-id="${ids[2]}"] .tl-text-content`)).toHaveText(words[2]!)
    })
})

test('File and preview explain single-color canvas ink without changing emoji after reload', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    await createItem(page, 'Color glyphs')
    await openEditor(page, 'Color glyphs')
    const notice = /Color emoji and symbols use one ink color/
    async function check(tab: Page, visible: boolean) {
        await tab.getByTestId('main-menu.button').click()
        await tab.getByRole('menuitem', { name: 'File', exact: true }).hover()
        const item = tab.getByRole('menuitem', { name: 'Download .rm (reMarkable)' })
        await expect(item).toBeVisible()
        if (visible) {
            await expect(item).toHaveAccessibleDescription(notice)
            await expect(tab.getByRole('note').filter({ hasText: notice })).toBeVisible()
        } else {
            await expect(item).not.toHaveAccessibleDescription(notice)
            await expect(tab.getByRole('note').filter({ hasText: notice })).toHaveCount(0)
        }
        await tab.getByRole('menuitem', { name: 'Paper Pro preview', exact: true }).click()
        const dialog = tab.getByRole('dialog', { name: 'Paper Pro preview' })
        await expect(dialog.getByRole('img', { name: 'Saved Paper Pro page' })).toBeVisible()
        if (visible) await expect(dialog.getByRole('status')).toContainText(notice)
        else await expect(dialog.getByRole('status')).not.toContainText(notice)
        await dialog.getByTestId('dialog.close').click()
        await expect(dialog).toBeHidden()
    }
    await check(page, false)
    const text = '日本語🌎'
    await page.evaluate(text => {
        const editor = (window as unknown as Debug).editor
        editor.createShape({ type: 'text', x: -120, y: 95, props: {
            font: 'sans', color: 'blue', size: 'm', w: 215, autoSize: false,
            richText: { type: 'doc', content: [{ type: 'paragraph', content: [{
                type: 'text', text, marks: [{ type: 'underline' }, { type: 'strike' }],
            }] }] },
        } })
        editor.selectNone()
    }, text)
    await check(page, true)
    const before = await downloadProjection(page)
    expect(before.strokes.length).toBeGreaterThan(8)
    expect(before.strokes.every(s => s.argb === 0xff4465e9)).toBe(true)
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Color glyphs', async other => {
        await expect(other.locator('[data-shape-type=text] .tl-text-content')).toHaveText(text)
        await check(other, true)
        expect((await downloadProjection(other)).bytes.equals(before.bytes)).toBe(true)
    })
})
