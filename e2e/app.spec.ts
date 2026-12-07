/**
 * Real-browser E2E: doc listing, notebook ink rendering inside the page
 * border, template underlay, PDF/EPUB/image pages, and drawing round-trips
 * to the daemon.
 */

import { test, expect, type Page } from '@playwright/test'
import { useCloudMode } from './cloud-mode'
import { RM_SCALE } from '../packages/rm-ink/src/index'

useCloudMode()

const DEV_NOTEBOOK = '11111111-1111-4111-a111-111111111111'
const DEV_PAGE = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const CENTERED = '22222222-2222-4222-a222-222222222222'
const CENTERED_PAGE = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const PDF = '33333333-3333-4333-a333-333333333333'
const PDF_PAGE = 'cccccccc-cccc-4ccc-accc-cccccccccccc'

async function waitForSynced(page: Page): Promise<void> {
    await expect(page.getByTestId('sync-status')).toHaveText('synced', {
        timeout: 30_000,
    })
}

test('document browser lists the store', async ({ page }) => {
    await page.goto('/library')
    await expect(page.getByText('Dev Notebook')).toBeVisible()
    await expect(page.getByText('Centered Notes')).toBeVisible()
    await expect(page.getByText('Tiny PDF')).toBeVisible()
})

test('notebook opens from the browser grid and renders ink', async ({ page }) => {
    await page.goto('/library')
    await page.getByText('Dev Notebook').click()
    await waitForSynced(page)
    // notebook ink: many draw shapes must render in the DOM
    const shapes = page.locator('.tl-shape')
    await expect.poll(async () => shapes.count(), { timeout: 30_000 }).toBeGreaterThan(50)
})

test('template underlay renders for templated pages', async ({ page }) => {
    await page.goto(`/app/${DEV_NOTEBOOK}/${DEV_PAGE}`)
    await waitForSynced(page)
    // cloud mode loads the template through the authed API as a blob: URL, so
    // assert on the underlay element, not a /api/templates/ src.
    const template = page.getByTestId('template-underlay')
    await expect(template).toBeVisible()
})

test('template underlay leaves left margins clear and renders positioned filled cells', async ({ page }) => {
    await page.route(url => decodeURIComponent(url.pathname) === '/api/templates/P Lines small', route => route.fulfill({
        json: { items: [{
            type: 'group',
            boundingBox: { x: 'templateWidth / 2 - 120', y: 32, width: 40, height: 40 },
            children: [{
                type: 'group',
                boundingBox: { x: 20, y: 8, width: 40, height: 40 },
                repeat: { columns: 'right' },
                children: [{ type: 'path', data: ['M', 0, 0, 'L', 20, 0, 'L', 20, 20, 'L', 0, 20, 'Z'], fillColor: '#000000' }],
            }],
        }] },
    }))
    await page.goto(`/app/${DEV_NOTEBOOK}/${DEV_PAGE}`)
    await waitForSynced(page)
    const underlay = page.getByTestId('template-underlay')
    await expect(underlay).toBeVisible()
    const [margin, first, second, above] = await underlay.evaluate(async (node: HTMLImageElement) => {
        await node.decode()
        const canvas = document.createElement('canvas')
        canvas.width = node.naturalWidth
        canvas.height = 65
        const context = canvas.getContext('2d')!
        context.drawImage(node, 0, 0)
        const pixel = (x: number, y: number) => Array.from(context.getImageData(canvas.width / 2 + x, y, 1, 1).data)
        return [pixel(-135, 45), pixel(-95, 45), pixel(-55, 45), pixel(-95, 15)]
    })
    expect(margin![3]).toBe(0)
    expect(first).toEqual([0, 0, 0, 255])
    expect(second).toEqual(first)
    expect(above![3]).toBe(0)
})

test('TEMPLATE PICKER (#60/C): choosing Blank clears the underlay and persists via PATCH', async ({
    page,
}) => {
    // runs serially after the underlay test above; restores the template at end.
    await page.goto(`/app/${DEV_NOTEBOOK}/${DEV_PAGE}`)
    await waitForSynced(page)
    await expect(page.getByTestId('template-underlay')).toBeVisible()

    await page.getByTestId('template-toggle').click()
    const panel = page.getByTestId('template-panel')
    const preview = panel.locator('figure')
    const underlay = page.getByTestId('template-underlay')
    const original = await underlay.getAttribute('src')
    await expect(preview.locator('img')).toBeVisible()
    const hexagon = panel.getByRole('button', { name: 'Hexagon small', exact: true })
    await hexagon.hover()
    await expect(underlay).not.toHaveAttribute('src', original!)
    await expect(preview).toContainText('Hexagon small')
    await panel.getByRole('textbox', { name: 'Search templates' }).hover()
    await expect(underlay).toHaveAttribute('src', original!)
    await hexagon.hover()
    await expect(underlay).not.toHaveAttribute('src', original!)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(underlay).toHaveAttribute('src', original!)
    await page.getByTestId('template-toggle').click()
    await panel.getByRole('textbox', { name: 'Search templates' }).fill('blank')
    await expect(panel.locator('[data-testid^="template-pick-"]')).toHaveCount(1)
    await page.getByTestId('template-pick-Blank').hover()
    await expect(preview).toContainText('Blank')
    await expect(underlay).not.toBeVisible()
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const beforePick = await page.request.get('/api/documents')
    const beforeDocs = (await beforePick.json()).documents as { id: string; pages: { id: string; template: string }[] }[]
    expect(beforeDocs.find(d => d.id === DEV_NOTEBOOK)?.pages.find(p => p.id === DEV_PAGE)?.template).toBe('P Lines small')
    const patched = page.waitForResponse(
        (r) => r.url().includes(`/pages/${DEV_PAGE}`) && r.request().method() === 'PATCH',
    )
    await page.getByTestId('template-pick-Blank').click()
    expect((await patched).status()).toBe(200)
    // optimistic clear: the underlay goes away without a reload
    await expect(page.getByTestId('template-underlay')).not.toBeVisible()
    // choice is durable in the cloud doc list
    const docs = (await (await page.request.get('/api/documents')).json()) as {
        documents: { id: string; pages: { id: string; template?: string }[] }[]
    }
    const pg = docs.documents
        .find((d) => d.id === DEV_NOTEBOOK)!
        .pages.find((p) => p.id === DEV_PAGE)!
    expect(pg.template ?? 'Blank').toBe('Blank')
    // restore for anything that asserts the underlay later
    const restore = await page.request.patch(`/api/documents/${DEV_NOTEBOOK}/pages/${DEV_PAGE}`, {
        data: { template: 'P Lines small' },
    })
    expect(restore.ok()).toBe(true)
})

test('GEOMETRY PIN: centered-coordinate ink lies inside the page border', async ({ page }) => {
    await page.goto(`/app/${CENTERED}/${CENTERED_PAGE}`)
    await waitForSynced(page)
    // PageChrome is remounted when metadata/geometry arrives. Measure the
    // live border and ink in the same paint sample, not from a stale handle.
    const sample = await page.waitForFunction(() => {
        const root = document.querySelector('[data-testid="editor-root"]')
        const sheet = root?.querySelector('[data-testid="editor-page-border"]')
        const ink = Array.from(root?.querySelectorAll('.tl-shape') ?? [])
        if (!sheet || getComputedStyle(sheet).visibility !== 'visible' || ink.length < 3) return null
        const rect = sheet.getBoundingClientRect()
        return {
            left: rect.left, right: rect.right, width: rect.width, height: rect.height,
            ink: ink.map((shape) => {
                const box = shape.getBoundingClientRect()
                return { left: box.left, right: box.right, width: box.width, height: box.height }
            }),
        }
    }, undefined, { timeout: 30_000 })
    const geometry = (await sample.jsonValue())!
    expect(geometry.width).toBeGreaterThan(0)
    expect(geometry.height).toBeGreaterThan(0)
    expect(geometry.ink.length).toBeGreaterThanOrEqual(3)
    for (const box of geometry.ink) {
        expect(box.width).toBeGreaterThan(0)
        expect(box.height).toBeGreaterThan(0)
        expect(box.left).toBeGreaterThanOrEqual(geometry.left - 8)
        expect(box.right).toBeLessThanOrEqual(geometry.right + 8)
    }
    await page.screenshot({ path: 'e2e/artifacts/centered.png' })
})

test('PDF page opens, shows underlay, and accepts ink (creates the .rm)', async ({ page }) => {
    await page.goto(`/app/${PDF}/${PDF_PAGE}`)
    await waitForSynced(page)
    // pdf.js underlay rendered to a data-url image
    await expect(page.locator('img[src^="data:image"]')).toBeVisible({
        timeout: 30_000,
    })

    // page has no .rm yet
    const before = await page.request.get(`/api/documents/${PDF}/pages/${PDF_PAGE}/rm`)
    expect(before.status()).toBe(404)

    await page.keyboard.press('d')
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    const cx = box.x + box.width / 2
    const cy = box.y + box.height / 2
    await page.mouse.move(cx - 60, cy - 60)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) {
        await page.mouse.move(cx - 60 + i * 12, cy - 60 + i * 12)
    }
    await page.mouse.up()

    // the debounced write creates the page on the daemon
    await expect
        .poll(
            async () =>
                (await page.request.get(`/api/documents/${PDF}/pages/${PDF_PAGE}/rm`)).status(),
            { timeout: 15_000 },
        )
        .toBe(200)
    await page.screenshot({ path: 'e2e/artifacts/pdf.png' })
})

test('an inserted PDF note uses the native notebook border between source pages', async ({ page }) => {
    const root = page.getByTestId('editor-root')
    const border = root.getByTestId('editor-page-border')
    const pdf = root.locator('img[src^="data:image/jpeg"]')
    const template = root.getByTestId('template-underlay')
    const pageButton = (name: string) => page.getByRole('button', { name, exact: true })
    const pdfPointToInk = 227 / 72

    const expectSource = async (width: number, height: number) => {
        await expect(template).toHaveCount(0)
        await expect(pdf).toBeVisible()
        // The editor can remount PageChrome as PDF metadata arrives. Wait for
        // the expected decoded image and sample it with the live paper.
        const sample = await page.waitForFunction(({ width, height }) => {
            const editor = document.querySelector('[data-testid="editor-root"]')
            const paper = editor?.querySelector<HTMLElement>('[data-testid="editor-page-border"]')
            const image = editor?.querySelector<HTMLImageElement>('img[src^="data:image/jpeg"]')
            if (!paper || !image || image.naturalWidth !== width * 2 || image.naturalHeight !== height * 2) return null
            const rect = (el: HTMLElement) => ({ x: el.style.left, w: el.style.width })
            return { paper: rect(paper), image: rect(image) }
        }, { width, height }, { timeout: 5_000 })
        const geometry = (await sample.jsonValue())!
        const borderWidth = width * pdfPointToInk * RM_SCALE
        // The editor suppresses page rect updates smaller than one CSS pixel.
        expect(Math.abs(parseFloat(geometry.paper.w) - borderWidth)).toBeLessThan(1)
        expect(geometry.image).toEqual(geometry.paper)
    }

    await page.goto(`/app/${PDF}/${PDF_PAGE}`)
    await expectSource(445, 594) // redir 0 must still select the first source page

    await pageButton('Page 1').click()
    await page.getByRole('link', { name: 'Page 2', exact: true }).click()
    await expect(pageButton('Page 2')).toBeVisible()
    await waitForSynced(page)
    await expect(pdf).toHaveCount(0)
    await expect(template).toBeVisible()
    await expect.poll(() => border.evaluate(el => parseFloat(el.style.width))).toBeCloseTo(1872 * RM_SCALE)
    await expect.poll(() => border.evaluate(el => parseFloat(el.style.height))).toBeCloseTo(3600 * RM_SCALE)

    const ink = root.locator('.tl-shape[data-shape-type="draw"]:visible').first()
    await expect(ink).toBeVisible()
    const [pageBox, inkBox] = await Promise.all([border.boundingBox(), ink.boundingBox()])
    expect(inkBox!.x).toBeGreaterThan(pageBox!.x)
    expect(inkBox!.x + inkBox!.width).toBeLessThan(pageBox!.x + pageBox!.width)

    await pageButton('Page 2').click()
    await page.getByRole('link', { name: 'Page 3', exact: true }).click()
    await expect(pageButton('Page 3')).toBeVisible()
    await expectSource(560, 400) // the second source page is rotated 90 degrees

    await pageButton('Page 3').click()
    await page.getByRole('link', { name: 'Page 2', exact: true }).click()
    await expect(pageButton('Page 2')).toBeVisible()
    await expect(template).toBeVisible()
    await expect(pdf).toHaveCount(0)
    await expect.poll(() => border.evaluate(el => parseFloat(el.style.width))).toBeCloseTo(1872 * RM_SCALE)
})

test('IMAGE page renders the embedded photo as a tldraw image shape (E26)', async ({ page }) => {
    const IMG_DOC = '88888888-8888-4888-a888-888888888888'
    const IMG_PAGE = '99999999-9999-4999-a999-999999999999'
    await page.goto(`/app/${IMG_DOC}/${IMG_PAGE}`)
    await waitForSynced(page)

    // the daemon serves the per-page asset
    const asset = await page.request.get(
        `/api/documents/${IMG_DOC}/pages/${IMG_PAGE}/assets/ab1e0001-0000-4000-a000-0000000000ab.png`,
    )
    expect(asset.status()).toBe(200)
    expect(asset.headers()['content-type']).toBe('image/png')

    // editor shows both the stroke and the image shape
    await expect
        .poll(async () => page.locator('.tl-shape').count(), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(2)
    const image = page.locator('.tl-image').first()
    await expect(image).toBeVisible({ timeout: 30_000 })
    await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(20)
    await page.screenshot({ path: 'e2e/artifacts/image-doc.png' })
})

test('IMAGE INSERT: dropping a PNG uploads the asset and writes the placement', async ({
    page,
}) => {
    const { RmDocument } = await import('../packages/rm-format/src/index')
    await page.goto(`/app/${CENTERED}/${CENTERED_PAGE}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', {
        timeout: 30_000,
    })

    // build a real PNG File in the browser (from the dev store's Image Notes
    // asset) and drop it on the canvas
    const dataTransfer = await page.evaluateHandle(async () => {
        const res = await fetch(
            '/api/documents/88888888-8888-4888-a888-888888888888/pages/99999999-9999-4999-a999-999999999999/assets/ab1e0001-0000-4000-a000-0000000000ab.png',
        )
        const blob = await res.blob()
        const dt = new DataTransfer()
        dt.items.add(new File([blob], 'drop.png', { type: 'image/png' }))
        return dt
    })
    await page.dispatchEvent('.tl-canvas', 'drop', { dataTransfer })

    // placement lands in the .rm
    let filename = ''
    await expect
        .poll(
            async () => {
                const bytes = new Uint8Array(
                    await (
                        await page.request.get(
                            `/api/documents/${CENTERED}/pages/${CENTERED_PAGE}/rm`,
                        )
                    ).body(),
                )
                const blocks = RmDocument.parse(bytes as never).blocks
                const live = blocks.filter(
                    (b) =>
                        b.type === 'sceneImageItem' &&
                        (b as { deletedLength: number }).deletedLength === 0,
                )
                const info = blocks.find((b) => b.type === 'sceneImageInfo') as
                    | { images: { filename: { value: string } }[] }
                    | undefined
                if (live.length === 1 && info?.images.length === 1) {
                    filename = info.images[0]!.filename.value
                    return 'inserted'
                }
                return 'waiting'
            },
            { timeout: 20_000 },
        )
        .toBe('inserted')

    // asset bytes are retrievable from the page's resource dir
    const asset = await page.request.get(
        `/api/documents/${CENTERED}/pages/${CENTERED_PAGE}/assets/${filename}`,
    )
    expect(asset.status()).toBe(200)
    // the editor shows the image immediately (no reload needed)
    await expect(page.locator('.tl-image').first()).toBeVisible({
        timeout: 10_000,
    })
})

test('IMAGE MOVE in tldraw lands on the daemon (tombstone + re-append)', async ({ page }) => {
    const IMG_DOC = '88888888-8888-4888-a888-888888888888'
    const IMG_PAGE = '99999999-9999-4999-a999-999999999999'
    const { RmDocument } = await import('../packages/rm-format/src/index')
    type ImgBlock = {
        type: string
        deletedLength: number
        image: { vertices: number[] } | null
    }
    const imageItems = async () =>
        RmDocument.parse(
            new Uint8Array(
                await (
                    await page.request.get(`/api/documents/${IMG_DOC}/pages/${IMG_PAGE}/rm`)
                ).body(),
            ) as never,
        ).blocks.filter((b) => b.type === 'sceneImageItem') as unknown as ImgBlock[]

    const before = await imageItems()
    expect(before.filter((b) => b.deletedLength === 0)).toHaveLength(1)
    const x0Before = before.find((b) => b.deletedLength === 0)!.image!.vertices[0]!

    await page.goto(`/app/${IMG_DOC}/${IMG_PAGE}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', {
        timeout: 30_000,
    })
    const img = page.locator('.tl-image').first()
    const canvas = page.locator('.tl-canvas')
    await page.keyboard.press('Escape')
    const target = await page.waitForFunction(() => {
        const canvas = document.querySelector('.tl-canvas')
        const image = canvas?.querySelector('.tl-image')
        if (!canvas || !image) return null
        const area = canvas.getBoundingClientRect()
        const box = image.getBoundingClientRect()
        if (box.width === 0 || box.height === 0) return null
        return { x: box.left - area.left + box.width / 2 + 120, y: box.top - area.top + box.height / 2 + 60 }
    }, undefined, { timeout: 30_000 })
    // Let Playwright acquire the current actionable image at pointer-down;
    // a visibility assertion followed by boundingBox could miss a remount.
    await img.dragTo(canvas, { targetPosition: (await target.jsonValue())! })
    await page.keyboard.press('Escape')

    await expect
        .poll(
            async () => {
                const items = await imageItems()
                const live = items.filter((b) => b.deletedLength === 0)
                const dead = items.filter((b) => b.deletedLength > 0)
                if (live.length !== 1 || dead.length < 1) return 'not-moved-yet'
                // moved RIGHT: live x0 must exceed the original x0
                return live[0]!.image!.vertices[0]! > x0Before + 30 ? 'moved' : 'not-moved-yet'
            },
            { timeout: 20_000 },
        )
        .toBe('moved')
})

test('EPUB page opens with the converted-PDF underlay and accepts ink', async ({ page }) => {
    const EPUB = '66666666-6666-4666-a666-666666666666'
    const EPUB_PAGE = 'ffffffff-ffff-4fff-afff-ffffffffffff'
    await page.goto(`/app/${EPUB}/${EPUB_PAGE}`)
    await waitForSynced(page)
    // xochitl's epub->pdf conversion sidecar renders exactly like a PDF
    await expect(page.locator('img[src^="data:image"]')).toBeVisible({
        timeout: 30_000,
    })

    await page.keyboard.press('d')
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + 200)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) {
        await page.mouse.move(box.x + box.width / 2 + i * 10, box.y + 200 + i * 8)
    }
    await page.mouse.up()

    await expect
        .poll(
            async () =>
                (await page.request.get(`/api/documents/${EPUB}/pages/${EPUB_PAGE}/rm`)).status(),
            { timeout: 15_000 },
        )
        .toBe(200)
    await page.screenshot({ path: 'e2e/artifacts/epub.png' })
})

test('drawing in a notebook round-trips to the daemon (revision advances)', async ({ page }) => {
    const revBefore = (
        await page.request.get(`/api/documents/${CENTERED}/pages/${CENTERED_PAGE}/rm`)
    ).headers()['x-rm-revision']

    await page.goto(`/app/${CENTERED}/${CENTERED_PAGE}`)
    await waitForSynced(page)
    await page.keyboard.press('d')
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + 200, box.y + 200)
    await page.mouse.down()
    for (let i = 1; i <= 12; i++) {
        await page.mouse.move(box.x + 200 + i * 10, box.y + 200 + Math.sin(i) * 30)
    }
    await page.mouse.up()

    await expect
        .poll(
            async () =>
                (
                    await page.request.get(`/api/documents/${CENTERED}/pages/${CENTERED_PAGE}/rm`)
                ).headers()['x-rm-revision'],
            { timeout: 15_000 },
        )
        .not.toBe(revBefore)
})

test('ARROW reaches the daemon as ink (regression: arrows never synced)', async ({ page }) => {
    const { RmDocument } = await import('../packages/rm-format/src/index')
    const before = await page.request.get(`/api/documents/${CENTERED}/pages/${CENTERED_PAGE}/rm`)
    const liveCount = (bytes: Buffer | ArrayBuffer) =>
        RmDocument.parse(new Uint8Array(bytes as ArrayBuffer)).blocks.filter(
            (b) =>
                b.type === 'sceneLineItem' && (b as { deletedLength: number }).deletedLength === 0,
        ).length
    const countBefore = liveCount(await before.body())

    await page.goto(`/app/${CENTERED}/${CENTERED_PAGE}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', {
        timeout: 30_000,
    })
    await page.keyboard.press('a') // arrow tool
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + 250, box.y + 350)
    await page.mouse.down()
    await page.mouse.move(box.x + 500, box.y + 480, { steps: 8 })
    await page.mouse.up()
    await page.keyboard.press('Escape')

    // arrow body + arrowhead strokes must land (>= 2 new live items)
    await expect
        .poll(
            async () =>
                liveCount(
                    await (
                        await page.request.get(
                            `/api/documents/${CENTERED}/pages/${CENTERED_PAGE}/rm`,
                        )
                    ).body(),
                ),
            { timeout: 15_000 },
        )
        .toBeGreaterThanOrEqual(countBefore + 2)
})

test('reload keeps the document identical (no nuke-and-recreate)', async ({ page }) => {
    await page.goto(`/app/${DEV_NOTEBOOK}/${DEV_PAGE}`)
    await waitForSynced(page)
    const countBefore = await page.locator('.tl-shape').count()
    await page.reload()
    await waitForSynced(page)
    await expect
        .poll(async () => page.locator('.tl-shape').count(), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(countBefore - 1)
})

test('LAYERS: panel lists, visibility hides, active layer receives strokes', async ({ page }) => {
    const LDOC = 'bbbb0001-0000-4000-a000-0000000000bb'
    const LPAGE = 'bbbb0002-0000-4000-a000-0000000000bb'
    const { RmDocument, crdtIdKey } = await import('../packages/rm-format/src/index')
    await page.goto(`/app/${LDOC}/${LPAGE}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', {
        timeout: 30_000,
    })

    // layers live behind a dock toggle
    await expect(page.getByTestId('layers-toggle')).toBeVisible({
        timeout: 20_000,
    })
    await page.getByTestId('layers-toggle').click()
    // both layers listed; both strokes visible
    await expect(page.getByTestId('layers-panel')).toBeVisible()
    await expect(page.getByTestId('layer-row-Layer 1')).toBeVisible()
    await expect(page.getByTestId('layer-row-Layer 2')).toBeVisible()
    await expect.poll(async () => page.locator('.tl-shape').count()).toBeGreaterThanOrEqual(2)

    // hide layer 2 -> exactly one stroke remains visible (opacity 0 hides)
    await page.getByTestId('layer-eye-Layer 2').click()
    await expect
        .poll(async () =>
            page
                .locator('.tl-shape')
                .evaluateAll(
                    (els) => els.filter((el) => Number(getComputedStyle(el).opacity) > 0.5).length,
                ),
        )
        .toBe(1)
    // visibility flip is durable in the .rm
    await expect
        .poll(async () => {
            const bytes = new Uint8Array(
                await (await page.request.get(`/api/documents/${LDOC}/pages/${LPAGE}/rm`)).body(),
            )
            return RmDocument.parse(bytes as never).layers()[1]!.visible
        })
        .toBe(false)
    await page.getByTestId('layer-eye-Layer 2').click() // show again

    // draw with Layer 2 active -> stroke lands under layer 2's nodeId
    await page.getByTestId('layer-row-Layer 2').click()
    await page.keyboard.press('d')
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + 300)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) {
        await page.mouse.move(box.x + box.width / 2 + i * 8, box.y + 300 + i * 6)
    }
    await page.mouse.up()

    await expect
        .poll(
            async () => {
                const bytes = new Uint8Array(
                    await (
                        await page.request.get(`/api/documents/${LDOC}/pages/${LPAGE}/rm`)
                    ).body(),
                )
                const doc = RmDocument.parse(bytes as never)
                const layer2 = doc.layers()[1]!.nodeId
                const lines = doc.blocks.filter(
                    (b) =>
                        b.type === 'sceneLineItem' &&
                        (b as { deletedLength: number }).deletedLength === 0,
                ) as unknown as { parentId: never }[]
                const onLayer2 = lines.filter((l) => crdtIdKey(l.parentId) === crdtIdKey(layer2))
                return onLayer2.length
            },
            { timeout: 15_000 },
        )
        .toBe(2) // the fixture stroke + the newly drawn one
})

test('TYPED TEXT: device RootText renders as a native tldraw shape', async ({
    page,
}) => {
    const TDOC = 'dddd0001-0000-4000-a000-0000000000dd'
    const TPAGE = 'dddd0002-0000-4000-a000-0000000000dd'
    await page.goto(`/app/${TDOC}/${TPAGE}`)
    await waitForSynced(page)

    // static column renders as SVG (device-exact glyph placement): per-line
    // <text> elements, not TipTap DOM.
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column).toBeVisible({ timeout: 20_000 })
    await expect(column).toContainText('My Notes')
    await expect(column).toContainText('First point')
    await expect(column).toContainText('Task one')
    // heading renders at the device XL serif em (larger fontSize); body em is 32
    const headingSize = await column
        .locator('text', { hasText: 'My Notes' })
        .first()
        .getAttribute('fontSize')
        .then((v) => v ?? column.locator('text', { hasText: 'My Notes' }).first().evaluate((el) => el.getAttribute('font-size')))
    expect(Number(headingSize)).toBeGreaterThan(32)
    // BULLET paragraphs carry their device marker glyphs; BULLET2 nests
    await expect(column.locator('text', { hasText: '•' }).first()).toBeVisible()
    await expect(column.locator('text', { hasText: '◦' }).first()).toBeVisible()
    // inline format codes render as real bold runs
    const boldWeight = await column
        .locator('text', { hasText: 'weight' })
        .first()
        .evaluate((el) => el.getAttribute('font-weight'))
    expect(Number(boldWeight)).toBeGreaterThanOrEqual(700)
    // CHECKBOX style renders its vector box (a rect/path near the line)
    await expect(column.locator('text', { hasText: 'Task one' }).first()).toBeVisible()
    // NUMBERED list (device style 10) renders its "1." / "2." markers
    await expect(column.locator('text', { hasText: '1.' }).first()).toBeVisible()
    await expect(column.locator('text', { hasText: '2.' }).first()).toBeVisible()
})

test('SHAPE COVERAGE: a geo rectangle syncs as ink; frames are excluded', async ({ page }) => {
    // dedicated page: counts live items, must not race other stroke specs
    const COVERAGE_PAGE = 'ceceabcd-0000-4000-a000-00000000e204'
    const { RmDocument } = await import('../packages/rm-format/src/index')
    const liveCount = async () => {
        const r = await page.request.get(`/api/documents/${CENTERED}/pages/${COVERAGE_PAGE}/rm`)
        if (!r.ok()) return 0 // the dedicated page starts empty
        return RmDocument.parse(new Uint8Array(await r.body()) as never).blocks.filter(
            (b) =>
                b.type === 'sceneLineItem' && (b as { deletedLength: number }).deletedLength === 0,
        ).length
    }

    await page.goto(`/app/${CENTERED}/${COVERAGE_PAGE}`)
    await waitForSynced(page)
    const before = await liveCount()

    // rectangle (geo): outline must reach the daemon as stroke(s)
    await page.keyboard.press('r')
    const canvas = page.locator('.tl-canvas')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + 200, box.y + 250)
    await page.mouse.down()
    await page.mouse.move(box.x + 420, box.y + 430, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.press('Escape')
    await expect.poll(liveCount, { timeout: 15_000 }).toBeGreaterThan(before)
    const afterGeo = await liveCount()

    // a FRAME must NOT sync (it's an organizational container, not ink)
    await page.evaluate(() => {
        const ed = (window as unknown as { __weftEditor?: { createShape(s: unknown): void } })
            .__weftEditor
        ed?.createShape({
            type: 'frame',
            x: 100,
            y: 100,
            props: { w: 200, h: 200 },
        })
    })
    await page.waitForTimeout(1500) // debounce window
    expect(await liveCount()).toBe(afterGeo) // unchanged
})
