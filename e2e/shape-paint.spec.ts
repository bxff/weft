import { expect } from '@playwright/test'
import { Pen, PenColor } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { button, createItem, createLibrary, test } from './notebook'
import { comparePaint, download, freshEditor, openEditor, profile, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ ...profile, trace: 'off', screenshot: 'off', video: 'off' })

test('the light editor palette and all six fill roles survive download, reload and real style picker edits', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Color')
    await openEditor(page, 'Color')
    const { columns, id } = await page.evaluate(() => {
        const editor = (window as unknown as Debug).editor
        const theme = editor.getCurrentTheme().colors.light
        type Geo = Extract<ReturnType<typeof editor.getCurrentPageShapes>[number], { type: 'geo' }>
        const columns = (Object.keys(theme) as (keyof typeof theme)[]).filter(key =>
            typeof theme[key] === 'object' && 'solid' in theme[key]) as Geo['props']['color'][]
        editor.createShape({ type: 'geo', x: -308, y: 72, props: {
            geo: 'rectangle', color: 'black', w: 616, h: 324, dash: 'none', fill: 'fill',
        } })
        const fills = ['none', 'semi', 'solid', 'fill', 'lined-fill', 'pattern'] as const
        for (const [col, color] of columns.entries()) {
            for (const [row, fill] of fills.entries()) {
                editor.createShape({ type: 'geo', x: -302 + 47 * col, y: 83 + 53 * row, props: {
                    geo: 'rectangle', color, fill, dash: 'solid', size: 'm', w: 40, h: 40,
                } })
            }
        }
        const target = editor.getCurrentPageShapes().find(s => s.type === 'geo' && s.props.color === 'red' && s.props.fill === 'solid')
        if (!target) throw Error('Missing red swatch')
        editor.selectNone()
        return { id: String(target.id), columns }
    })
    expect(columns).toHaveLength(13)
    await expect(page.locator('.tl-shape[data-shape-type=geo]')).toHaveCount(79)
    const strokes = await download(page)
    expect(strokes.every(s => s.line.tool === Pen.FINELINER_2 && s.line.color === PenColor.HIGHLIGHT && s.argb !== undefined)).toBe(true)
    const { sdk, native, offset } = await comparePaint(page, strokes, { left: -312, top: 60, w: 624, h: 350 })
    const cells: { name: string; values: string[]; peak: number; outline: number; pattern: number[] }[] = []
    for (const [index, name] of columns.entries()) {
        const x = -302 + 47 * index
        const values = []
        let peak = 0, outline = 0
        for (let row = 0; row < 5; row++) {
            const y = 83 + 53 * row
            const center = offset(x + 20, y + 20)
            values.push(sdk.subarray(center, center + 3).toString('hex'))
            for (let v = 6; v < 34; v++) for (let u = 6; u < 34; u++) {
                const at = offset(x + u, y + v)
                for (let c = at; c < at + 3; c++) peak = Math.max(peak, Math.abs(sdk[c]! - native[c]!))
            }
            const side = offset(x, y + 20)
            for (let c = side; c < side + 3; c++) outline = Math.max(outline, Math.abs(sdk[c]! - native[c]!))
        }
        // The canvas texture is rasterized at zoom/DPR-dependent resolution.
        // Compare its channel means in the central 3 × 3 tiles, separately.
        const sums = [0, 0, 0]
        for (let v = 8; v < 32; v++) for (let u = 8; u < 32; u++) {
            const i = offset(x + u, 83 + 53 * 5 + v)
            for (let c = 0; c < 3; c++) sums[c] = sums[c]! + sdk[i + c]! - native[i + c]!
        }
        cells.push({ name, values, peak, outline, pattern: sums.map(n => n / 576) })
    }
    await test.info().attach('Palette on black', { body: JSON.stringify(cells), contentType: 'application/json' })
    for (const cell of cells) {
        expect(cell.peak, cell.name + ' interior').toBeLessThanOrEqual(1)
        expect(cell.outline, cell.name + ' outline').toBe(0)
        expect(cell.values[0]).toBe('1d1d1d')
        expect(cell.values[1]).toBe('fcfffe')
        expect(Math.max(...cell.pattern.map(Math.abs)), cell.name + ' tile mean').toBeLessThan(16)
    }
    const painted = (name: string) => cells.find(cell => cell.name === name)!.values[3]
    expect(painted('orange')).not.toEqual(painted('red'))
    expect(painted('violet')).not.toEqual(painted('light-violet'))
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Color')).toBeVisible()
    await freshEditor(browser, key, 'Color', async other => {
        expect(await download(other)).toEqual(strokes)
        await other.evaluate(id => (window as unknown as Debug).editor.select(id as ShapeId).getSelectedShapeIds().length, id)
        for (const color of ['orange', 'light-violet']) {
            await other.getByTestId('style.color.' + color).click()
            const next = await download(other)
            expect(await other.evaluate(id => {
                const s = (window as unknown as Debug).editor.getShape(id as ShapeId)
                return s?.type === 'geo' && s.props.color
            }, id)).toBe(color)
            const argb = Number.parseInt('ff' + (color === 'orange' ? 'e16919' : 'e085f4'), 16)
            expect(next.filter(s => s.argb === argb).length).toBe(strokes.filter(s => s.argb === argb).length + 1)
        }
    })
    await freshEditor(browser, key, 'Color', async other => {
        expect(await other.evaluate(id => {
            const s = (window as unknown as Debug).editor.getShape(id as ShapeId)
            return s?.type === 'geo' && s.props.color
        }, id)).toBe('light-violet')
    })
})

test('drawn taps and sweeps stay visible at every size after download and fresh reload', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Marks')
    await openEditor(page, 'Marks')
    const first = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        const { x, y } = editor.pageToScreen({ x: -280, y: 120 })
        return { x, y }
    })
    for (const [i, tool] of ['d', 'Shift+d'].entries()) {
        await page.keyboard.press(tool!)
        await page.getByTestId('style.color.blue').click()
        const y = first.y + i * 125
        await page.mouse.click(first.x, y)
        await page.mouse.move(first.x + 50, y)
        await page.mouse.down()
        await page.mouse.move(first.x + 145, y, { steps: 12 })
        await page.mouse.up()
    }
    await page.keyboard.press('v')
    const ids = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        const sources = editor.getCurrentPageShapes().filter(s => s.type === 'draw' || s.type === 'highlight')
        if (sources.length !== 4) throw Error('Expected two real taps and two real sweeps')
        editor.run(() => {
            editor.deleteShapes(sources.map(s => s.id))
            const styles = ['draw', 'solid', 'dashed', 'dotted', 'highlight'] as const
            for (const [row, style] of styles.entries()) {
                const shapes = sources.filter(s => s.type === (style === 'highlight' ? 'highlight' : 'draw'))
                    .sort((a, b) => a.x - b.x)
                for (const [column, size] of (['s', 'm', 'l', 'xl'] as const).entries()) {
                    for (const [i, shape] of shapes.entries()) {
                        const x = -280 + column * 156 + i * 40, y = 98 + row * 95
                        if (shape.type === 'highlight') editor.createShape({ type: 'highlight', x, y, props: { ...shape.props, size } })
                        else if (style !== 'highlight') editor.createShape({ type: 'draw', x, y, props: { ...shape.props, size, dash: style } })
                    }
                }
            }
        })
        editor.selectNone()
        return editor.getCurrentPageShapes().map(shape => String(shape.id)).sort()
    })
    expect(ids).toHaveLength(40)
    const strokes = await download(page)
    const highlights = strokes.filter(s => s.line.tool === Pen.HIGHLIGHTER_2)
    expect(highlights).toHaveLength(8)
    for (const { line } of highlights) {
        // The stock PDF path uses the first sample's width throughout.
        expect(line.points[0]!.width).toBe(Math.max(...line.points.map(p => p.width)))
        expect(line.points[0]!.width).toBeGreaterThan(96)
    }
    expect(strokes.every(s => s.argb !== undefined)).toBe(true)
    const { sdk, native, offset, z } = await comparePaint(page, strokes, { left: -320, top: 50, w: 640, h: 486 })
    const cells = []
    for (let row = 0; row < 5; row++) for (let column = 0; column < 4; column++) {
        const cx = -280 + column * 156, cy = 98 + row * 95
        let browser = 0, model = 0, both = 0
        let tapSdk = 0, tapModel = 0
        const top = row === 4 ? -34 : -22
        for (let y = top; y < -top; y += 1 / z) for (let x = -34; x < 121; x += 1 / z) {
            const k = offset(cx + x, cy + y)
            const a = sdk[k]! < 171, b = native[k]! < 171
            if (a) browser++
            if (b) model++
            if (a && b) both++
            if (Math.abs(x) < 10 && Math.abs(y) < 10) {
                if (a) tapSdk++
                if (b) tapModel++
            }
        }
        cells.push({ row, column, browser, model, tapSdk, tapModel, iou: both / (browser + model - both) })
    }
    await test.info().attach('Draw and highlight paint', { body: JSON.stringify(cells), contentType: 'application/json' })
    for (const c of cells) {
        const label = 'brush row ' + c.row + ', size ' + c.column
        expect(c.tapSdk, label).toBeGreaterThan(2)
        expect(c.tapModel, label).toBeGreaterThan(2)
        expect(c.iou, label).toBeGreaterThan(0.68)
    }
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Marks')).toBeVisible()
    await freshEditor(browser, key, 'Marks', async other => {
        expect(await download(other)).toEqual(strokes)
        expect(await other.evaluate(() => (window as unknown as Debug).editor.getCurrentPageShapes()
            .map(shape => String(shape.id)).sort())).toEqual(ids)
    })
})

test('a fill that exceeds page capacity stays visibly unsaved until corrected without losing adjacent edits', async ({ page, browser }) => {
    test.setTimeout(180_000)
    const key = await createLibrary(page)
    await createItem(page, 'Density')
    await openEditor(page, 'Density')
    const id = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        editor.createShape({ type: 'geo', x: -200, y: 90, props: { color: 'orange', dash: 'solid', w: 40, h: 40 } })
        return String(editor.getCurrentPageShapes()[0]!.id)
    })
    const first = await download(page)
    expect(first.length).toBe(1)
    const blocked = await page.evaluate(id => {
        const { editor } = window as unknown as Debug
        editor.run(() => {
            editor.updateShape({ type: 'geo', id: id as ShapeId, x: -140 })
            editor.createShape({ type: 'geo', x: 0, y: 90,
                props: { color: 'blue', dash: 'solid', fill: 'pattern', w: 840, h: 840 } })
        })
        return String(editor.getCurrentPageShapes().find(s => s.id !== id)!.id)
    }, id)
    const warning = page.getByText(/Edits are still unsaved.*Too many native marks/)
    await expect(warning).toBeVisible({ timeout: 30_000 })
    const downloads: string[] = []
    page.on('download', item => downloads.push(item.suggestedFilename()))
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    await page.getByText('Download .rm (reMarkable)').click()
    await expect(page.getByText(/Couldn’t save the current page for download|Couldn’t download this file/)).toBeVisible()
    expect(downloads).toEqual([])
    await page.evaluate(id => {
        const { editor } = window as unknown as Debug
        editor.updateShape({ type: 'geo', id: id as ShapeId, props: { w: 40, h: 24 } })
    }, blocked)
    const fixed = await download(page)
    expect(downloads.length).toBe(1)
    expect(fixed).toHaveLength(48)
    expect(fixed[0]!.line.points[0]!.x - first[0]!.line.points[0]!.x).toBeCloseTo(60 / RM_SCALE, 1)
    await expect(warning).toBeHidden()
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Density')).toBeVisible()
    await freshEditor(browser, key, 'Density', async other => {
        expect(await download(other)).toEqual(fixed)
        expect(await other.evaluate(([a, b]) => {
            const { editor } = window as unknown as Debug
            const shape = editor.getShape(b as ShapeId)
            return [editor.getShape(a as ShapeId)?.x, shape?.type === 'geo' && shape.props.h]
        }, [id, blocked])).toEqual([-140, 24])
    })
})

test('every mounted geometry keeps its borderless interior through a rotated resize and reflection', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Silhouettes')
    await openEditor(page, 'Silhouettes')
    const kinds = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        type Geo = Extract<ReturnType<typeof editor.getCurrentPageShapes>[number], { type: 'geo' }>
        const util = editor.getShapeUtil('geo')
        const schema = util.constructor as unknown as { props: { geo: { values: Geo['props']['geo'][] } } }
        const kinds = [...schema.props.geo.values]
        for (const [i, geo] of kinds.entries()) {
            const angle = (i % 2 ? -1 : 1) * 0.18
            const x = -248 + i % 5 * 124, y = 130 + Math.floor(i / 5) * 112
            editor.createShape({ type: 'geo', x: x - 42 * Math.cos(angle) + 29 * Math.sin(angle),
                y: y - 42 * Math.sin(angle) - 29 * Math.cos(angle), rotation: angle,
                props: { geo, w: 84, h: 58, fill: 'fill', dash: 'none', color: 'black', scale: 0.85,
                    flipX: !!(i & 1), flipY: !!(i & 2) } })
        }
        return kinds
    })
    expect(kinds).toHaveLength(20)
    const compare = async (p: typeof page) => {
        const strokes = await download(p)
        const { sdk, native, offset, z } = await comparePaint(p, strokes, { left: -310, top: 74, w: 620, h: 448 })
        const counts = kinds.map((geo, i) => {
            const x = -248 + i % 5 * 124, y = 130 + Math.floor(i / 5) * 112
            let either = 0, both = 0
            for (let u = -58; u < 58; u += 1 / z) for (let v = -53; v < 53; v += 1 / z) {
                const at = offset(x + u, y + v)
                if (sdk[at]! < 140 || native[at]! < 140) either++
                if (sdk[at]! < 140 && native[at]! < 140) both++
            }
            return { geo, both, either, iou: both / either }
        })
        await test.info().attach('Filled geometries', { body: JSON.stringify(counts), contentType: 'application/json' })
        for (const cell of counts) {
            expect(cell.both, cell.geo).toBeGreaterThan(500)
            expect(cell.iou, cell.geo).toBeGreaterThan(0.94)
        }
        return strokes
    }
    const before = await compare(page)
    await syncEditor(page)
    await button(page, 'Close').click()
    await expect(button(page, 'Silhouettes')).toBeVisible()
    await freshEditor(browser, key, 'Silhouettes', async other => {
        expect(await download(other)).toEqual(before)
        await other.evaluate(() => {
            const { editor } = window as unknown as Debug
            editor.run(() => {
                for (const s of editor.getCurrentPageShapes()) {
                    if (s.type !== 'geo') throw Error('Expected all original shapes')
                    const a = s.rotation
                    const cx = s.x + 42 * Math.cos(a) - 29 * Math.sin(a)
                    const cy = s.y + 42 * Math.sin(a) + 29 * Math.cos(a)
                    editor.updateShape({ type: 'geo', id: s.id, rotation: -a,
                        x: cx - 30 * Math.cos(a) - 40 * Math.sin(a), y: cy + 30 * Math.sin(a) - 40 * Math.cos(a),
                        props: { w: 60, h: 80, scale: 1.25, flipX: !s.props.flipX, flipY: !s.props.flipY } })
                }
            })
        })
        expect(await compare(other)).not.toEqual(before)
    })
})

test('thirteen colors reach note paper, strokes, text, labels and layered highlighters through a native download', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    await createItem(page, 'Pigments')
    await openEditor(page, 'Pigments')
    // Record real input so both point streams have the installed SDK's encoding.
    for (const [i, tool] of ['d', 'Shift+d'].entries()) {
        await page.keyboard.press(tool!)
        const { x, y } = await page.evaluate(i => {
            const { editor } = window as unknown as Debug
            const { x, y } = editor.pageToScreen({ x: -100, y: 132 + i * 88 })
            return { x, y }
        }, i)
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 30, y, { steps: 8 })
        await page.mouse.up()
    }
    await page.keyboard.press('v')
    const columns = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        const draw = editor.getCurrentPageShapes().find(s => s.type === 'draw')
        const marker = editor.getCurrentPageShapes().find(s => s.type === 'highlight')
        if (draw?.type !== 'draw' || marker?.type !== 'highlight') throw Error('Missing freehand inputs')
        const theme = editor.getCurrentTheme().colors.light
        type Color = typeof draw.props.color
        const inks = (Object.keys(theme) as (keyof typeof theme)[]).filter(key =>
            typeof theme[key] === 'object' && 'solid' in theme[key]) as Color[]
        const richText = { type: 'doc' as const, content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'H' }] },
        ] }
        const handles = Object.values(editor.getShapeUtil('line').getDefaultProps().points)
        const points = Object.fromEntries(handles.map((p, i) => [p.id, { ...p, x: 24 * i, y: 0 }]))
        editor.run(() => {
            editor.deleteShapes([draw.id, marker.id])
            for (const [col, color] of inks.entries()) {
                const x = -282 + 47 * col
                // White ink on a blank page would pass even if the shape disappeared.
                if (color === 'white') editor.createShape({ type: 'geo', x: x - 22, y: 72, props: {
                    geo: 'rectangle', w: 44, h: 320, fill: 'fill', color: 'black', dash: 'none',
                } })
                editor.createShape({ type: 'note', x: x - 20, y: 79, props: { scale: 0.2, color } })
                editor.createShape({ type: 'line', x: x - 12, y: 149, props: {
                    color, size: 'xl', dash: 'solid', spline: 'line', points,
                } })
                editor.createShape({ type: 'arrow', x: x - 12, y: 191, props: {
                    color, size: 'xl', dash: 'solid', start: { x: 0, y: 0 }, end: { x: 25, y: 0 },
                    arrowheadStart: 'none', arrowheadEnd: 'none',
                } })
                editor.createShape({ type: 'draw', x: x - 12, y: 233, props: {
                    ...draw.props, color, size: 'xl', dash: 'solid', isComplete: true,
                } })
                editor.createShape({ type: 'text', x: x - 21, y: 260, props: {
                    color, richText, font: 'sans', size: 'l', textAlign: 'middle', autoSize: false, w: 42,
                } })
                editor.createShape({ type: 'geo', x: x - 20, y: 312, props: {
                    color: 'black', labelColor: color, richText, size: 'l', font: 'sans',
                    geo: 'rectangle', w: 40, h: 70, fill: 'none', dash: 'none',
                } })
                for (const y of [419, 469]) {
                    if (y === 469) editor.createShape({ type: 'geo', x: x - 21, y: y - 22, props: {
                        geo: 'rectangle', w: 42, h: 44, fill: 'fill', color: 'black', dash: 'none',
                    } })
                    editor.createShape({ type: 'highlight', x: x - 12, y, props: {
                        ...marker.props, color, size: 's', isComplete: true,
                    } })
                }
            }
            editor.selectNone()
        })
        return inks.map(name => ({
            name, ink: theme[name].solid, paper: theme[name].noteFill, highlight: theme[name].highlightSrgb,
        }))
    })
    expect(columns).toHaveLength(13)
    const strokes = await download(page)
    const { sdk, native, offset, z } = await comparePaint(page, strokes, { left: -312, top: 60, w: 624, h: 448 })
    const p3 = await page.locator('.tl-shape[data-shape-type=highlight] path[stroke]').evaluateAll(paths =>
        paths.some(p => p.getAttribute('stroke')?.includes('display-p3')))
    const colors = columns.map(({ name, ink, paper, highlight }, col) => {
        const x = -282 + col * 47
        const patches = [99, 149, 191, 233, 419, 469].map(y => {
            const at = offset(x, y)
            const sample = (p: typeof native | typeof sdk) => Buffer.from(p.subarray(at, at + 3)).toString('hex')
            let peak = 0
            for (let dx = -5; dx <= 5; dx++) for (let dy = -2; dy <= 2; dy++) {
                const i = offset(x + dx, y + dy)
                for (let c = i; c < i + 3; c++) peak = Math.max(peak, Math.abs(sdk[c]! - native[c]!))
            }
            return { editor: sample(sdk), projected: sample(native), peak }
        })
        const glyphs = [280, 347].map(y => {
            let editor = 0, projected = 0, both = 0
            const rgb = Number.parseInt(ink.slice(1), 16)
            for (let v = -22; v <= 22; v += 1 / z) for (let u = -20; u <= 20; u += 1 / z) {
                const i = offset(x + u, y + v)
                const matches = (p: typeof native | typeof sdk) => (p[i]! << 16 | p[i + 1]! << 8 | p[i + 2]!) === rgb
                if (matches(sdk)) editor++
                if (matches(native)) projected++
                if (matches(sdk) && matches(native)) both++
            }
            return { editor, projected, both }
        })
        return { name, ink, paper, highlight, patches, glyphs, p3 }
    })
    await test.info().attach('Ink colors by tool', { body: JSON.stringify(colors), contentType: 'application/json' })
    for (const cell of colors) {
        for (const [i, patch] of cell.patches.slice(0, 4).entries()) {
            const expected = (i ? cell.ink : cell.paper).slice(1).toLowerCase()
            expect(patch.editor, cell.name + '/' + i).toBe(expected)
            expect(patch.peak, cell.name + '/' + i).toBeLessThanOrEqual(1)
        }
        for (const glyph of cell.glyphs) {
            expect(glyph.both, cell.name).toBeGreaterThan(8)
            expect(Math.max(glyph.editor, glyph.projected)).toBeLessThan(900)
        }
        const marker = Number.parseInt('e1' + cell.highlight.slice(1), 16)
        expect(strokes.filter(s => s.line.tool === Pen.HIGHLIGHTER_2 && s.argb === marker).length).toBeGreaterThanOrEqual(2)
        // Check the exact native darken result over both known backgrounds.
        // The SDK's upper pass can brighten existing ink and P3 screens use
        // a different set of highlight colors. Report both gaps independently.
        for (const [i, ground] of [255, 29].entries()) {
            const channels = Buffer.from(cell.highlight.slice(1), 'hex')
            const expected = channels.map(c => Math.min(ground, Math.floor(c * 225 / 255) + Math.floor(ground * 30 / 255)))
            expect(cell.patches[4 + i]!.projected).toBe(Buffer.from(expected).toString('hex'))
        }
        expect(cell.patches[4]!.peak).toBeLessThanOrEqual(p3 ? 21 : 1)
        expect(cell.patches[5]!.peak).toBeLessThanOrEqual(80)
    }
    await syncEditor(page)
    await button(page, 'Close').click()
    await freshEditor(browser, key, 'Pigments', async other => {
        expect(await download(other)).toEqual(strokes)
    })
})
