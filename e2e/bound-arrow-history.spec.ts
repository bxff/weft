import { expect, type Page } from '@playwright/test'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, download, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', video: 'off', screenshot: 'off' })

const ids = {
    start: 'shape:start', end: 'shape:end', arrow: 'shape:arrow', card: 'shape:card',
    extra: 'shape:extra', left: 'shape:left', right: 'shape:right', outer: 'shape:outer',
} as const
type Ids = Record<keyof typeof ids, ShapeId>
const paint = (ink: Awaited<ReturnType<typeof download>>) =>
    ink.map(({ line: { tool, color, thicknessScale, points }, argb }) => ({ tool, color, thicknessScale, points, argb }))

async function diagram(page: Page, layout: 'plain' | 'split' | 'nested' | 'both') {
    const key = await createLibrary(page)
    await createItem(page, 'Diagram')
    await openEditor(page, 'Diagram')
    await page.evaluate(({ ids: names, layout }) => {
        const ids = names as Ids
        const e = (window as unknown as Debug).editor
        const { start, end, arrow, card, left, right, extra, outer } = ids
        e.createShapes([
            { type: 'geo', id: start, x: 30, y: 50, props: { w: 70, h: 45, dash: 'solid', color: 'red' } },
            { type: 'geo', id: end, x: 180, y: 80, props: { w: 70, h: 45, dash: 'solid', color: 'blue' } },
            { type: 'arrow', id: arrow, x: 0, y: 0, props: {
                start: { x: 30, y: 50 }, end: { x: 200, y: 100 }, dash: 'solid', color: 'green',
            } },
        ])
        e.createBinding({ type: 'arrow', fromId: arrow, toId: start, props: { terminal: 'start' } })
        e.createBinding({ type: 'arrow', fromId: arrow, toId: end, props: { terminal: 'end' } })
        e.createShape({ type: 'geo', id: card, x: 115, y: 57,
            props: { w: 34, h: 68, fill: 'fill', dash: 'solid', color: 'orange' } })
        if (layout === 'split') e.groupShapes([start, card], { groupId: left })
        if (layout === 'both') {
            e.createShape({ type: 'geo', id: extra, x: 10, y: 175, props: { dash: 'solid' } })
            e.groupShapes([start, extra], { groupId: left })
        }
        if (layout === 'nested' || layout === 'both') {
            e.groupShapes([end, card], { groupId: right })
            e.groupShapes([layout === 'both' ? left : start, right], { groupId: outer })
        }
        e.selectNone()
    }, { ids, layout })
    const first = await download(page)
    expect(first.length).toBeGreaterThan(4)
    return { first, key }
}

async function covered(page: Page, ink: Awaited<ReturnType<typeof download>>) {
    // The green shaft crosses the orange card. Compare an inset rectangle
    // spanning the crossing, excluding the antialiased border.
    const { sdk, native } = await comparePaint(page, ink, { left: 120, top: 62, w: 24, h: 54 })
    const hex = await page.evaluate(() =>
        (window as unknown as Debug).editor.getCurrentTheme().colors.light.orange.fill)
    const rgb = Buffer.from(hex.slice(1), 'hex')
    expect(rgb).toHaveLength(3)
    for (const pixels of [sdk, native]) {
        let misses = 0
        for (let i = 0; i < pixels.length; i += 4) {
            if (rgb.some((c, k) => Math.abs(c - pixels[i + k]!) > 1)) misses++
        }
        expect(misses).toBe(0)
    }
}

async function close(page: Page) {
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Diagram')).toBeVisible()
}

async function read(page: Page) {
    return page.evaluate(names => {
        const { arrow } = names as Ids
        const e = (window as unknown as Debug).editor
        return {
            parent: e.getShape(arrow)?.parentId,
            links: e.getBindingsFromShape(arrow, 'arrow').map(b => b.toId).sort(),
            groups: e.getCurrentPageShapes().filter(s => s.type === 'group').map(s => s.id).sort(),
            stack: e.getCurrentPageShapesSorted().filter(s => s.type !== 'group').map(s => s.id),
        }
    }, ids)
}

test('Undo restores a bound arrow below the covering card after the shaft disappears', async ({ page, browser }) => {
    const { key, first } = await diagram(page, 'plain')
    const original = await read(page)
    expect(original.stack).toEqual([ids.start, ids.end, ids.arrow, ids.card])
    await page.evaluate(names => {
        const { start } = names as Ids
        const e = (window as unknown as Debug).editor
        e.markHistoryStoppingPoint()
        e.updateShape({ id: start, type: 'geo', x: 180, y: 80 })
    }, ids)
    const collapsed = await download(page)
    expect(collapsed.length).toBeLessThan(first.length)
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).hover()
    await page.getByRole('menuitem', { name: /^Undo\b/ }).click()
    expect(await read(page)).toEqual(original)
    const after = await download(page)
    await covered(page, after)
    expect(paint(after)).toEqual(paint(first))
    await close(page)
    await freshEditor(browser, key, 'Diagram', async other => {
        expect(await read(other)).toEqual(original)
        const reopened = await download(other)
        await covered(other, reopened)
        expect(paint(reopened)).toEqual(paint(first))
    })
})

for (const layout of ['nested', 'split', 'both'] as const)
test('single-ended arrow keeps its group and paint order across a fresh profile · ' + layout, async ({ page, browser }) => {
    const { key } = await diagram(page, layout)
    await page.evaluate(({ ids: names, layout }) => {
        const ids = names as Ids
        const e = (window as unknown as Debug).editor
        if (layout === 'both') e.deleteShapes([ids.left])
        else {
            const link = e.getBindingsFromShape(ids.arrow, 'arrow').find(b => b.toId === ids.start)!
            e.deleteBinding(link.id, { isolateShapes: true })
        }
    }, { ids, layout })
    const saved = await download(page)
    const before = await read(page)
    expect(before.links).toEqual([ids.end])
    if (layout === 'split') expect(before.stack).toEqual([ids.end, ids.start, ids.card, ids.arrow])
    else expect(before.parent).toBe(ids.outer)
    await close(page)
    await freshEditor(browser, key, 'Diagram', async other => {
        expect(await download(other)).toEqual(saved)
        expect(await read(other)).toEqual(before)
        if (layout === 'split') return
        if (layout === 'nested') {
            await other.evaluate(names => {
                const { arrow, card } = names as Ids
                const { editor } = window as unknown as Debug
                editor.markHistoryStoppingPoint()
                editor.createBinding({ type: 'arrow', fromId: arrow, toId: card, props: { terminal: 'start' } })
            }, ids)
            expect((await read(other)).parent).toBe(ids.right)
            await download(other)
            await other.keyboard.press('ControlOrMeta+z')
            expect(await read(other)).toEqual(before)
            expect(paint(await download(other))).toEqual(paint(saved))
        }
        if (layout === 'both') {
            // A revision-only journal refresh must not dissolve the outer group.
            await button(other, 'Page 1').click()
            await button(other, 'Actions for Page 1').click()
            await other.getByRole('menuitem', { name: 'Rename page' }).click()
            await other.getByLabel('Page name').fill('After')
            await other.getByLabel('Page name').press('Enter')
            await expect(button(other, 'After')).toBeVisible()
            expect(await read(other)).toEqual(before)
            expect(await download(other)).toEqual(saved)
        }
        // Fill scanlines lie on a two-unit native grid. Preserve their phase
        // so every individual point is subject to the same translation.
        const dx = 68, dy = 28
        await other.evaluate(({ ids: names, x, y }) => {
            const { outer } = names as Ids
            const e = (window as unknown as Debug).editor
            const group = e.getShape(outer)!
            e.updateShape({ id: outer, type: 'group', x: group.x + x, y: group.y + y })
        }, { ids, x: dx * RM_SCALE, y: dy * RM_SCALE })
        const moved = await download(other)
        expect(moved).toHaveLength(saved.length)
        // Every mark, including the disconnected shaft end, belongs to the
        // moving outer group. Compare all native coordinates in tree order.
        let worst = 0
        for (const [i, { line, argb }] of moved.entries()) {
            const prior = saved[i]!
            expect(argb).toBe(prior.argb)
            expect(line.points).toHaveLength(prior.line.points.length)
            for (const [j, p] of line.points.entries()) {
                const q = prior.line.points[j]!
                worst = Math.max(worst, Math.abs(p.x - q.x - dx), Math.abs(p.y - q.y - dy))
            }
        }
        expect(worst).toBeLessThan(0.012)
    })
})

test('Undo after a peer ungroups a drawing keeps the arrow visible and the accepted bindings intact', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const { key } = await diagram(page, 'nested')
    await page.evaluate(names => {
        const { start, arrow } = names as Ids
        const { editor } = window as unknown as Debug
        const old = editor.getBindingsFromShape(arrow, 'arrow').find(b => b.toId === start)!
        editor.deleteBinding(old.id, { isolateShapes: true })
    }, ids)
    await syncEditor(page)
    expect((await read(page)).parent).toBe(ids.outer)
    await page.evaluate(names => {
        const { arrow, card } = names as Ids
        const { editor } = window as unknown as Debug
        editor.markHistoryStoppingPoint()
        editor.createBinding({ type: 'arrow', fromId: arrow, toId: card, props: { terminal: 'start' } })
    }, ids)
    await syncEditor(page)
    expect((await read(page)).parent).toBe(ids.right)
    const accepted = await download(page)
    await freshEditor(browser, key, 'Diagram', async peer => {
        expect((await read(peer)).parent).toBe(ids.right)
        await peer.evaluate(names => {
            const { editor } = window as unknown as Debug
            editor.ungroupShapes([(names as Ids).outer])
        }, ids)
        expect((await read(peer)).groups).toEqual([ids.right])
    })
    await page.bringToFront()
    await syncEditor(page)
    await expect.poll(async () => (await read(page)).groups).toEqual([ids.right])
    const before = await read(page)
    expect(before.parent).toBe(ids.right)
    expect(before.stack).toContain(ids.arrow)
    expect(before.links).toEqual([ids.card, ids.end])
    const received = await download(page)
    expect(paint(received)).toEqual(paint(accepted))
    for (const shortcut of ['ControlOrMeta+z', 'ControlOrMeta+Shift+z']) {
        await page.keyboard.press(shortcut)
        expect(await read(page)).toEqual(before)
        expect(await download(page)).toEqual(received)
    }
    await close(page)
    await freshEditor(browser, key, 'Diagram', async other => {
        expect(await read(other)).toEqual(before)
        expect(await download(other)).toEqual(received)
    })
})
