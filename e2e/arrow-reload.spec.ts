import { expect, test } from '@playwright/test'
import type { Editor, TLShapeId } from 'tldraw'
const auth = { authorization: 'Bearer dev:e2e' }
test('arrow attached to two shapes keeps its span when page reloads', async ({ page, request }) => {
    await page.addInitScript(() => {
        localStorage.setItem('weft-server-url', location.origin)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', 'e2e')
    })
    const d = crypto.randomUUID(), p = crypto.randomUUID()
    const arrowId = 'shape:regression-arrow' as TLShapeId
    await page.goto(`/app/${d}/${p}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.evaluate((arrowId) => {
        const e = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const left = 'shape:regression-left' as TLShapeId, right = 'shape:regression-right' as TLShapeId
        e.createShapes([
            { id: left, type: 'geo', x: 70, y: 125, props: { geo: 'rectangle', w: 90, h: 80 } },
            { id: right, type: 'geo', x: 405, y: 150, props: { geo: 'rectangle', w: 90, h: 80 } },
            { id: arrowId, type: 'arrow', x: 100, y: 150,
              props: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } } },
        ])
        e.createBindings(['start', 'end'].map((terminal, i) => ({
            type: 'arrow', fromId: arrowId, toId: i ? right : left,
            props: { terminal: terminal as 'start' | 'end', normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false },
        })))
    }, arrowId)
    const collect = () => page.evaluate(arrowId => {
        const e = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const s = e.getShape(arrowId)
        return s && { w: e.getShapeGeometry(s).bounds.w, bindings: e.getBindingsFromShape(s, 'arrow').length,
            props: s.props }
    }, arrowId)
    const before = await collect()
    expect(before?.w).toBeGreaterThan(200)
    await expect.poll(async () => {
        const r = await request.get(`/api/documents/${d}/pages/${p}/overlay`, { headers: auth })
        if (!r.ok()) return false
        return ((await r.json()).shapes as { shapeId: string }[]).some(x => x.shapeId === arrowId)
    }).toBeTruthy()
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const after = await collect()
    expect(after?.bindings).toBe(2)
    expect(after?.w).toBeCloseTo(before!.w, 5)

    await page.evaluate(() => {
        const e = (window as unknown as { __weftEditor: Editor }).__weftEditor
        e.updateShape({ id: 'shape:regression-right' as TLShapeId, type: 'geo', x: 510 })
    })
    const moved = await collect()
    expect(moved!.w).toBeGreaterThan(after!.w + 90)
    const overlay = async () => {
        const r = await request.get(`/api/documents/${d}/pages/${p}/overlay`, { headers: auth })
        return ((await r.json()).shapes as { shapeId: string; props: { end?: { x: number }; weftArrowLinks?: unknown[] } }[])
            .find(x => x.shapeId === arrowId)?.props
    }
    await expect.poll(async () => (await overlay())?.end?.x).toBeGreaterThan(360)
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    expect((await collect())?.w).toBeCloseTo(moved!.w, 5)

    await page.evaluate((id) => {
        const e = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const links = e.getBindingsFromShape(id, 'arrow')
        e.deleteBindings(links, { isolateShapes: true })
    }, arrowId)
    await expect.poll(async () => (await overlay())?.weftArrowLinks).toEqual([])
    await page.reload()
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    expect((await collect())?.bindings).toBe(0)
    expect((await collect())?.w).toBeGreaterThan(200)
})

test('bound frame children keep their page geometry across peer edits and reload', async ({ page, browser, baseURL, request }) => {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const url = `/app/${doc}/${sheet}`
    const frame = 'shape:local-frame' as TLShapeId
    const left = 'shape:framed-left' as TLShapeId
    const right = 'shape:framed-right' as TLShapeId
    const arrow = 'shape:framed-arrow' as TLShapeId
    const ids = [left, right, arrow]
    const open = async (tab: typeof page) => {
        await tab.addInitScript(() => {
            localStorage.setItem('weft-server-url', location.origin)
            localStorage.setItem('weft-clerk-pk', '')
            localStorage.setItem('weft-dev-user', 'e2e')
        })
        await tab.goto(url)
        await expect(tab.getByTestId('sync-status')).toHaveText('synced')
    }
    const read = (tab: typeof page) => tab.evaluate(ids => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        const rounded = (value: number) => Math.round(value * 100_000) / 100_000
        return ids.map(id => {
            const shape = editor.getShape(id)!
            const transform = editor.getShapePageTransform(shape)
            const bounds = editor.getShapePageBounds(shape)!
            return {
                parentId: shape.parentId,
                geometry: [transform.e, transform.f, transform.rotation(), bounds.x, bounds.y, bounds.w, bounds.h].map(rounded),
                targets: editor.getBindingsFromShape(shape, 'arrow').map(binding => binding.toId).sort(),
            }
        })
    }, ids)
    const pose = async (tab: typeof page) => (await read(tab)).map(({ geometry, targets }) => ({ geometry, targets }))
    await open(page)
    await page.evaluate(({ frame, left, right, arrow }) => {
        const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
        editor.createShape({ id: frame, type: 'frame', x: 600, y: 300, rotation: 0.35, props: { w: 500, h: 250 } })
        editor.createShapes([
            { id: left, parentId: frame, type: 'geo', x: 60, y: 45, props: { geo: 'rectangle', w: 60, h: 60 } },
            { id: right, parentId: frame, type: 'geo', x: 350, y: 100, props: { geo: 'rectangle', w: 60, h: 60 } },
            { id: arrow, parentId: frame, type: 'arrow', x: 60, y: 45 },
        ])
        editor.createBindings((['start', 'end'] as const).map((terminal, i) => ({
            type: 'arrow', fromId: arrow, toId: i ? right : left,
            props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false },
        })))
    }, { frame, left, right, arrow })
    const before = await pose(page)
    expect(before[2]!.targets).toEqual([left, right])
    await expect.poll(async () => {
        const r = await request.get(`/api/documents/${doc}/pages/${sheet}/overlay`, { headers: auth })
        if (!r.ok()) return []
        return ((await r.json()).shapes as { shapeId: string }[]).map(x => x.shapeId).sort()
    }).toEqual([...ids].sort())

    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
    try {
        const peer = await context.newPage()
        await open(peer)
        expect(await pose(peer)).toEqual(before)
        await peer.evaluate(id => {
            const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
            const shape = editor.getShape(id)!
            editor.updateShape({ id, type: 'geo', x: shape.x + 45, y: shape.y + 20, rotation: shape.rotation + 0.2 })
        }, right)
        const moved = await pose(peer)
        await expect.poll(() => pose(page)).toEqual(moved)
        expect((await read(page)).map(shape => shape.parentId)).toEqual([frame, frame, frame])

        const overlap = 'shape:peer-overlap' as TLShapeId
        await peer.evaluate(({ left, overlap }) => {
            const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
            const shape = editor.getShape(left)!
            editor.createShape({ id: overlap, type: 'geo', x: shape.x + 10, y: shape.y + 10 })
        }, { left, overlap })
        await expect.poll(() => page.evaluate(id => {
            const editor = (window as unknown as { __weftEditor: Editor }).__weftEditor
            return editor.getShape(id)?.parentId
        }, overlap)).toMatch(/^page:/)

        await page.reload()
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        expect(await pose(page)).toEqual(moved)
        expect((await read(page)).every(shape => shape.parentId.startsWith('page:'))).toBe(true)
    } finally {
        await context.close()
    }
})
