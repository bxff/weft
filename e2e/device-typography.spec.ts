import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import type {} from '../apps/web/src/lib/tldraw/DeviceTextShapeUtil'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { createRootText, insertText, linearizeRootText, RmDocument, rootTextCharPositions, setParagraphStyle } from '../packages/rm-format/src/index'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { button, canvas, createLibrary, test } from './notebook'
import { debugEditor, downloadProjection, freshEditor, openEditor, syncEditor, type Debug } from './projection'

test.use({ serviceWorkers: 'block', viewport: { width: 1500, height: 1740 }, deviceScaleFactor: 1 })
const nativeFontProfile = JSON.parse(readFileSync('apps/web/src/lib/tldraw/native-font-profile.generated.json', 'utf8'))
const column = '.tl-shape[data-shape-type=device-text]'
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function capture(page: Page, name: string, bytes: Buffer, stock: Buffer, camera: { x: number; y: number }, height: number) {
    await page.mouse.move(14, 14)
    await expect(page.locator(column + ' text').first()).toBeAttached()
    // Use a separate layout from the hash-checked native file. Both
    // tablet benches compare its positions to the original stock PDFs.
    const nodes: ReturnType<typeof import('../apps/web/bench/column-svg').verifySvg>['nodes'] =
        JSON.parse(execFileSync('bun', ['--no-env-file', 'apps/web/bench/column-svg.ts'], {
            input: bytes, env: { ...process.env, FORCE_COLOR: undefined },
        }).toString())
    const box = await page.evaluate(async ({ scale, column, nodes }) => {
        const { editor } = window as unknown as Debug
        const v = editor.getViewportScreenBounds()
        editor.selectNone()
        editor.setCamera({ x: (750 - v.x) * scale, y: -v.y * scale, z: 1 / scale }, { immediate: true })
        await document.fonts.ready
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
        const origin = editor.pageToScreen({ x: 0, y: 0 })
        const texts = Array.from(document.querySelectorAll<SVGTextElement>(column + ' text'))
        const families = [...new Set(texts.map(t => getComputedStyle(t).fontFamily))]
        if (texts.length !== nodes.length) throw Error('Unexpected number of SVG runs')
        const normalize = (s: string) => s.replace(/["'\s]/g, '')
        let dx = 0, dy = 0, count = 0
        texts.forEach((t, i) => {
            const node = nodes[i]!
            const css = getComputedStyle(t)
            const transforms = t.transform.baseVal
            const k = transforms.numberOfItems ? transforms.getItem(0).matrix.a : 1
            if (t.textContent !== node.text || Math.abs(k - node.scale) > 1e-6 ||
                transforms.numberOfItems !== Number(node.scale !== 1) ||
                Number.parseFloat(css.fontSize) !== node.em || normalize(css.fontFamily) !== normalize(node.family) ||
                Number(css.fontWeight) !== node.weight || css.fontStyle !== (node.italic ? 'italic' : 'normal') ||
                css.fill !== 'rgb(0, 0, 0)' || css.fillOpacity !== '1' || t.getNumberOfChars() !== node.xs.length) {
                throw Error('Unexpected mounted text or paint at run ' + i + ' ' +
                    JSON.stringify([node, t.outerHTML, css.fontFamily, css.fontWeight, css.fontStyle, css.fill, css.fillOpacity, t.getNumberOfChars()]))
            }
            for (let parent: Element | null = t; parent && !parent.matches('.tl-shape'); parent = parent.parentElement) {
                const style = getComputedStyle(parent)
                if (style.display === 'none' || style.visibility !== 'visible' || style.opacity !== '1' ||
                    style.clipPath !== 'none') throw Error('Hidden glyph at run ' + i)
            }
            const ctm = t.getScreenCTM()!
            for (const [j, x] of node.xs.entries()) {
                const at = t.getStartPositionOfChar(j).matrixTransform(ctm)
                dx = Math.max(dx, Math.abs(origin.x - 468 + x - at.x))
                dy = Math.max(dy, Math.abs(origin.y + 234 + node.y - at.y))
                count++
            }
        })
        return { x: origin.x, y: origin.y, zoom: editor.getZoomLevel() * scale,
            nodes: texts.length, families, dx, dy, count }
    }, { scale: RM_SCALE, column, nodes })
    expect(box.zoom).toBeCloseTo(1, 6)
    const width = 1040
    const clip = { x: Math.round(box.x) - 522, y: Math.round(box.y) + 180, width, height }
    const png = await page.screenshot({ clip, animations: 'disabled' })
    await test.info().attach(name + ' mounted text', { body: png, contentType: 'image/png' })
    const result = await page.evaluate(async ({ width, height, web, tablet, camera }) => {
        async function sample(bytes: string, left: number, top: number, w: number, h: number) {
            const img = new Image()
            img.src = 'data:image/png;base64,' + bytes
            await img.decode()
            if (img.naturalWidth !== w || img.naturalHeight !== h) throw Error('Unexpected source dimensions')
            const canvas = document.createElement('canvas')
            canvas.width = width
            canvas.height = height
            const ctx = canvas.getContext('2d')!
            ctx.drawImage(img, -left, -top)
            const rgba = ctx.getImageData(0, 0, width, height).data
            const mask = new Uint8Array(width * height)
            for (let i = 0; i < mask.length; i++) mask[i] = Number(rgba[i * 4 + 1]! < 170)
            return mask
        }
        const a = await sample(tablet, camera.x - 522, camera.y + 180, 2154, 1632)
        const b = await sample(web, 0, 0, width, height)
        const near = (pixels: Uint8Array, x: number, y: number) => {
            for (let v = Math.max(0, y - 2); v <= Math.min(height - 1, y + 2); v++) {
                for (let u = Math.max(0, x - 2); u <= Math.min(width - 1, x + 2); u++) if (pixels[u + v * width]) return true
            }
            return false
        }
        let same = 0, expected = 0, actual = 0, missing = 0, extra = 0, shifted = 0
        for (let i = 0; i < a.length; i++) {
            if (!a[i] && !b[i]) continue
            const x = i % width, y = Math.floor(i / width)
            if (a[i]) {
                expected++
                if (!near(b, x + 16, y + 12)) shifted++
            }
            if (b[i]) actual++
            if (a[i] && b[i]) same++
            else if (a[i] && !near(b, x, y)) missing++
            else if (b[i] && !near(a, x, y)) extra++
        }
        return { expected, actual, missing, extra, shifted, iou: same / (expected + actual - same) }
    }, { width, height, web: png.toString('base64'), tablet: stock.toString('base64'), camera })
    const evidence = { name, box, ...result, image: sha(png) }
    console.log(JSON.stringify(evidence))
    await test.info().attach(name + ' layout', { body: JSON.stringify(evidence), contentType: 'application/json' })
    expect(result.expected).toBeGreaterThan(500)
    expect(result.actual).toBeGreaterThan(500)
    // The profile-free build draws Noto. Preserve the stock origin and
    // compare neighborhoods in both directions so a blank page cannot pass.
    expect(box.dx).toBeLessThan(0.5)
    expect(box.dy).toBeLessThan(0.5)
    expect(box.nodes).toBeGreaterThan(0)
    expect(result.shifted).toBeGreaterThan(0.4 * result.expected)
    expect(result.iou).toBeGreaterThan(0.45)
    expect(result.missing / result.expected).toBeLessThan(0.025)
    expect(result.extra / result.actual).toBeLessThan(0.025)
}

for (const book of ['typed', 'column']) {
    test('native ' + book + ' pages keep their text and placement on import and download', async ({ page }) => {
        test.setTimeout(240_000)
        const root = 'fixtures/tldraw-' + book + '/'
        const name = 'Measured ' + book
        const source = await readFile(root + 'manifest.json')
        expect(sha(source)).toBe(book === 'typed'
            ? '862d9699426c75ff5d6f00e68aff54557fcf46b4431640e1acf55fc849f56a0d'
            : '6921933834a7c183a07a5e0873155bdfa88464dae7e595c0106cad036791c1a4')
        const manifest = JSON.parse(source.toString('utf8'))
        const buffer = await readFile(root + 'probe.rmdoc')
        expect(sha(buffer)).toBe(manifest.archiveSha256)
        await createLibrary(page)
        await page.getByLabel('Import files').setInputFiles({ name: name + '.rmdoc', mimeType: 'application/zip', buffer })
        await openEditor(page, name)
        for (const [i, record] of manifest.pages.slice(0, book === 'typed' ? 4 : 8).entries()) {
            if (i) {
                await button(page, 'Next page').click()
                await expect(button(page, 'Page ' + (i + 1))).toBeVisible()
                await expect(canvas(page)).toBeVisible()
                await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
            }
            const { bytes } = await downloadProjection(page)
            expect(sha(bytes)).toBe(record.sha256)
            // The page header can update while the previous debug menu
            // unmounts. Check the new native page before attaching to its editor.
            await expect(page.locator(column + ' text').first()).toBeAttached()
            await debugEditor(page)
            const native = RmDocument.parse(bytes, { strictFraming: true }).rootTextBlock!.text
            expect([native.posX, native.posY, native.width]).toEqual([-468, 234, 936])
            const stock = await readFile(root + record.name + '.screen.png')
            expect(sha(stock)).toBe(record.screenSha256)
            const first = book === 'typed'
            await capture(page, record.name, bytes, stock, first ? { x: 1080, y: 12 } : { x: 1074, y: 0 }, first ? 1290 : 1370)
        }
        await syncEditor(page)
    })
}

test('long native columns keep offscreen text in exports, hit tests and synced edits', async ({ page, browser }) => {
    test.setTimeout(240_000)
    const key = await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc, { width: 936 })
    const rows = Array.from({ length: 300 }, (_, i) => 'Entry ' + String(i).padStart(3, '0') + ' on the long page')
    rows[151] += ' with a heading that wraps to the next line of the same paragraph'
    rows[152] += ' café e\u0301 🖍'
    insertText(doc, null, rows.join('\n'), { authorUuid })
    const paragraphs = linearizeRootText(doc.rootTextBlock!.text)
    const task = 298
    for (const [at, style] of [[150, 7], [151, 2], [200, 10], [201, 10], [task, 6]] as const) {
        setParagraphStyle(doc, paragraphs[at]!.startId, style, { authorUuid })
    }
    const buffer = Buffer.from(doc.serialize())
    await page.getByLabel('Import files').setInputFiles({ name: 'Long.rm', mimeType: 'application/octet-stream', buffer })
    await openEditor(page, 'Long')
    async function focus(p: Page, index: number, zoom = 1) {
        const result = await p.evaluate(async ({ index, zoom, column }) => {
            const { editor } = window as unknown as Debug
            const shape = editor.getCurrentPageShapes().find(s => s.type === 'device-text')!
            if (shape.type !== 'device-text') throw Error('Missing text')
            const v = editor.getViewportScreenBounds()
            const line = shape.props.lines[index]!
            editor.setCamera({ x: v.w / (2 * zoom), y: v.h / (2 * zoom) - shape.y - line.y, z: zoom }, { immediate: true })
            await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
            const nodes = Array.from(document.querySelectorAll(column + ' text'))
            const visible = nodes.filter(t => {
                const rect = t.getBoundingClientRect()
                return rect.bottom >= v.y && rect.top < v.y + v.h
            })
            return {
                total: shape.props.lines.length, painted: nodes.map(t => t.textContent).join(''),
                visible: visible.map(t => t.textContent).join(''), nodes: nodes.length,
            }
        }, { index, zoom, column })
        expect(result.total).toBeGreaterThan(300)
        expect(result.visible).toContain(rows[index]!)
        if (!nativeFontProfile) {
            expect(result.painted).not.toContain(rows[index > 150 ? 0 : 299]!)
            expect(result.nodes).toBeLessThan(2500)
        }
        return result.nodes
    }
    const counts = []
    for (const index of [0, 149, 299, 1, 150]) counts.push(await focus(page, index, 1.5))
    await page.setViewportSize({ width: 1100, height: 850 })
    counts.push(await focus(page, 201, 0.75))
    console.log(JSON.stringify({ longColumnNodes: counts }))
    expect(sha((await downloadProjection(page)).bytes)).toBe(sha(buffer))
    const packet = await page.evaluate(async () => {
        const { editor } = window as unknown as Debug
        const shape = editor.getCurrentPageShapes().find(s => s.type === 'device-text')!
        const data = await editor.getSvgString([shape.id], { padding: 0 })
        if (!data) throw Error('Missing SDK export')
        const svg = new DOMParser().parseFromString(data.svg, 'image/svg+xml')
        return {
            text: [...svg.querySelectorAll('text')].map(t => t.textContent).join(''),
            chrome: svg.querySelectorAll('[data-weft-editor-chrome]').length,
            strikes: svg.querySelectorAll('line').length,
            errors: svg.querySelectorAll('parsererror').length,
            foreign: svg.querySelectorAll('foreignObject').length,
            faces: [...svg.querySelectorAll('style')].flatMap(style =>
                [...(style.textContent ?? '').matchAll(/font-family: "(RM Noto \w+)"[^}]*url\("data:/g)].map(m => m[1])),
        }
    })
    if (!nativeFontProfile) {
        expect(packet.foreign).toBe(0)
        expect(packet.faces.sort()).toEqual(['RM Noto Sans', 'RM Noto Serif'])
    }
    expect(packet.errors).toBe(0)
    expect(packet.chrome).toBe(0)
    expect(packet.strikes).toBe(1)
    expect(packet.text).toBe(rows.map((text, i) => (i === 200 ? '1.' : i === 201 ? '2.' : '') + text).join(''))
    const png = await page.evaluate(async () => {
        const { editor } = window as unknown as Debug
        const shape = editor.getCurrentPageShapes().find(s => s.type === 'device-text')!
        const { blob } = await editor.toImage([shape.id], { format: 'png', pixelRatio: 1, scale: 0.4, padding: 0 })
        const url = URL.createObjectURL(blob)
        try {
            const image = new Image()
            image.src = url
            await image.decode()
            const canvas = document.createElement('canvas')
            const w = canvas.width = image.naturalWidth, h = canvas.height = image.naturalHeight
            const ctx = canvas.getContext('2d')!
            ctx.fillStyle = 'white'
            ctx.fillRect(0, 0, w, h)
            ctx.drawImage(image, 0, 0)
            return [0, Math.floor(h / 2), h - 40].map(y => {
                const data = ctx.getImageData(0, y, w, 40).data
                let ink = 0
                for (let i = 0; i < data.length; i += 4) if (data[i]! < 180) ink++
                return ink
            })
        } finally {
            URL.revokeObjectURL(url)
        }
    })
    console.log(JSON.stringify({ png }))
    expect(Math.min(...png)).toBeGreaterThan(20)
    await page.keyboard.press('v')
    await focus(page, task, 1.5)
    const box = page.locator(column + ' svg[viewBox="0 0 64 64"]')
    await expect(box).toHaveCount(1)
    const rect = (await box.boundingBox())!
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2)
    await expect(box).toHaveCount(0)
    await syncEditor(page)
    const { bytes } = await downloadProjection(page)
    const read = (b: Buffer) => {
        // Sync may reorder the document's author slots. Check portable
        // identities, including every character, across that remapping.
        const doc = RmDocument.parse(b, { strictFraming: true })
        const resolver = new RefResolver(doc)
        const root = doc.rootTextBlock!.text
        const ref = (id: Parameters<RefResolver['toRef']>[0]) => {
            if (id.part1 === 0 && id.part2 === 0) return 'start'
            const value = resolver.toRef(id)
            if (!value) throw Error('Missing column author')
            return value
        }
        return {
            rows: linearizeRootText(root).map(p => ({ ...p, startId: ref(p.startId) })),
            ids: rootTextCharPositions(root).map(c => [ref(c.id), c.deleted]),
        }
    }
    const expected = read(buffer)
    expected.rows[task]!.style = 7
    expect(read(bytes)).toEqual(expected)
    await freshEditor(browser, key, 'Long', async other => {
        await focus(other, task, 1.5)
        await expect(other.locator(column + ' line')).toHaveCount(1)
        await focus(other, 0)
        expect(read((await downloadProjection(other)).bytes)).toEqual(expected)
    })
})
