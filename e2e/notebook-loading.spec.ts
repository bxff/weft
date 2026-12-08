import { expect, test } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { onePagePdf } from './pdf-fixture'

test.use({ serviceWorkers: 'block' })

for (const entry of ['the library', 'a direct URL'] as const) test(`loads the template while the editor downloads from ${entry}`, async ({ page, request, baseURL }) => {
    const doc = crypto.randomUUID()
    const sheet = crypto.randomUUID()
    const owner = 'notebook-runtime-' + doc
    const headers = { authorization: 'Bearer dev:' + owner }
    const notebook = `/app/${doc}/${sheet}`
    const template = `/api/templates/${encodeURIComponent('Test lines')}`
    expect((await request.put(template, {
        headers: { ...headers, 'content-type': 'image/svg+xml' },
        data: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M0 5h10" stroke="black"/></svg>',
    })).ok()).toBe(true)
    expect((await request.put('/api/documents', { headers, data: { documents: [{
        id: doc, name: 'Editor warm-up', type: 'notebook', parent: '', lastModified: 1,
        pages: [{ id: sheet, template: 'Test lines' }],
    }] } })).ok()).toBe(true)
    await page.addInitScript(({ relay, owner }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', owner)
    }, { relay: baseURL!, owner })

    const manifest = JSON.parse(await readFile('apps/web/.svelte-kit/output/client/.vite/manifest.json', 'utf8'))
    const runtime = manifest['src/lib/tldraw/TldrawApp.tsx'].file
    const releaseRuntime = Promise.withResolvers<void>()
    let runtimeRequests = 0
    let nativeFontRequests = 0
    let templateRequests = 0
    page.on('request', req => {
        const path = new URL(req.url()).pathname
        if (path.startsWith('/fonts/rm/')) nativeFontRequests++
        if (path === template) templateRequests++
    })
    await page.route('**/' + runtime, async route => {
        runtimeRequests++
        await releaseRuntime.promise
        await route.continue()
    })
    try {
        if (entry === 'the library') {
            await page.goto('/library')
            const card = page.locator(`a[href="${notebook}"]`)
            await expect(card).toBeVisible()
            await expect.poll(() => runtimeRequests).toBe(1)
            await card.click()
        } else {
            await page.goto(notebook, { waitUntil: 'commit' })
        }
        await expect.poll(() => runtimeRequests).toBe(1)
        await expect.poll(() => templateRequests).toBe(1)
        await expect(page.locator('.tl-canvas')).toHaveCount(0)
        releaseRuntime.resolve()
        await expect(page.getByTestId('sync-status')).toHaveText(/^\s*synced\s*$/i)
        await expect(page.locator('[data-testid="editor-root"] .tl-canvas:not([inert] *)').first()).toBeVisible()
        await expect(page.getByTestId('template-underlay')).toBeVisible()
        expect(runtimeRequests).toBe(1)
        expect(templateRequests).toBe(1)
        expect(nativeFontRequests).toBe(0)
    } finally {
        releaseRuntime.resolve()
    }
})

test('reflows newly authored device text after a cold native font loads', async ({ page, request, baseURL }) => {
    const doc = crypto.randomUUID()
    const sheet = crypto.randomUUID()
    const owner = 'notebook-font-' + doc
    const headers = { authorization: 'Bearer dev:' + owner }
    expect((await request.put('/api/documents', { headers, data: { documents: [{
        id: doc, name: 'Native font reflow', type: 'notebook', parent: '', lastModified: 1,
        pages: [{ id: sheet, template: 'Blank' }],
    }] } })).ok()).toBe(true)
    await page.addInitScript(({ relay, owner }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', owner)
    }, { relay: baseURL!, owner })

    const releaseFonts = Promise.withResolvers<void>()
    let nativeFontRequests = 0
    await page.route('**/fonts/rm/**', async route => {
        nativeFontRequests++
        await releaseFonts.promise
        await route.continue()
    })
    const layout = () => page.evaluate(() => {
        const shape = Reflect.get(window, '__weftEditor')?.getShape('shape:device-text')
        return { generation: shape?.meta.layoutGen as number, lines: shape?.props.lines as unknown[] }
    })
    const syncStatus = page.getByTestId('sync-status')
    const text = page.locator('[data-shape-type="device-text"]')
    try {
        await page.goto(`/app/${doc}/${sheet}`)
        await expect(syncStatus).toHaveText('synced')
        expect(nativeFontRequests).toBe(0)
        await page.getByTestId('tools.device-text').click()
        await expect(text.locator('.ProseMirror')).toBeVisible()
        await page.keyboard.insertText('Ẃ̨Ḿ̨Ǵ̨į́ǫ́ '.repeat(28))
        await page.keyboard.press('Escape')
        await expect(text.locator('svg text').first()).toBeVisible()
        await expect(syncStatus).toHaveText('synced')
        const fallback = await layout()
        expect(fallback.lines.length).toBeGreaterThan(1)
        await expect.poll(() => nativeFontRequests).toBe(1)
        const pendingFace = await page.evaluate(() => Array.from(document.fonts)
            .find(face => face.family.includes('RM Noto Sans') && face.status === 'loading')?.display)
        expect(pendingFace).toBe('swap')

        releaseFonts.resolve()
        await expect.poll(async () => (await layout()).generation).toBeGreaterThan(fallback.generation)
        const settled = await layout()
        expect(settled.lines).not.toEqual(fallback.lines)
        expect(nativeFontRequests).toBe(1)
        await page.reload()
        await expect(text.locator('svg text').first()).toBeVisible()
        await expect.poll(async () => (await layout()).lines).toEqual(settled.lines)
    } finally {
        releaseFonts.resolve()
    }
})

for (const variant of ['small', 'medium', 'one transient failure'] as const) {
    test(`measure cold and warm library, editor and ${variant} PDF loading`, async ({ page, request, baseURL }, testInfo) => {
        const transient = variant === 'one transient failure'
        const bytes = onePagePdf(640, 320, variant === 'medium' ? 512 * 1024 : 0)
        const doc = crypto.randomUUID()
        const owner = 'notebook-loading-' + doc
        const headers = { authorization: 'Bearer dev:' + owner }
        const sheet = crypto.randomUUID()
        const templateDoc = crypto.randomUUID()
        const templateSheet = crypto.randomUUID()
        const template = 'Benchmark grid'
        const notebook = `/app/${doc}/${sheet}`
        const source = `/api/documents/${doc}/file`
        const thumbnail = `/api/documents/${doc}/pages/${sheet}/thumbnail`
        const title = 'Landscape PDF benchmark'
        expect((await request.put('/api/documents', { headers, data: { documents: [
            { id: doc, name: title, type: 'pdf', parent: '', lastModified: 1, pages: [{ id: sheet, fileIndex: 0 }] },
            { id: templateDoc, name: 'Template benchmark', type: 'notebook', parent: '', lastModified: 1,
                pages: [{ id: templateSheet, template }] },
        ] } })).ok()).toBe(true)
        expect((await request.put(source, {
            headers: { ...headers, 'content-type': 'application/pdf' }, data: bytes,
        })).ok()).toBe(true)
        expect((await request.put(thumbnail, {
            headers: { ...headers, 'content-type': 'image/png' }, data: await readFile('fixtures/test-photo.png'),
        })).ok()).toBe(true)

        await page.addInitScript(relay => {
            localStorage.setItem('weft-server-url', relay)
            localStorage.setItem('weft-clerk-pk', '')
        }, baseURL!)
        await page.goto('/library')
        await expect(page.getByRole('link').filter({ hasText: title })).toHaveCount(0)
        await page.evaluate(user => localStorage.setItem('weft-dev-user', user), owner)

        // Fixed local response delays expose serialized requests without depending
        // on a live auth provider, internet connection, or hosted library.
        const unblockFirstSource = Promise.withResolvers<void>()
        let sourceReads = 0
        let templateReads = 0
        await page.route(url => url.pathname.startsWith('/api/'), async route => {
            const url = new URL(route.request().url())
            if (url.pathname === source) {
                if (++sourceReads === 1) await unblockFirstSource.promise
                await setTimeout(200)
                if (transient && sourceReads === 1) return route.fulfill({ status: 503 })
            } else if (url.pathname === '/api/documents' || url.pathname === thumbnail ||
                url.pathname.endsWith('/snapshot') || url.pathname.endsWith('/ops')) {
                await setTimeout(150)
            } else if (url.pathname === `/api/templates/${encodeURIComponent(template)}`) {
                templateReads++
                if (transient && templateReads === 1) return route.fulfill({ status: 404 })
                return route.fulfill({
                    contentType: 'image/svg+xml',
                    body: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><path d="M0 20h50" stroke="black"/></svg>',
                })
            }
            await route.continue()
        })

        const elapsed = (start: number) => Math.round(performance.now() - start)
        const cover = page.locator(`a[href="${notebook}"] img`)
        const pdf = page.getByTestId('pdf-underlay')
        const border = page.getByTestId('editor-page-border')
        const decoded = (selector: string) => page.waitForFunction(sel => {
            const image = document.querySelector<HTMLImageElement>(sel)
            return !!image && image.complete && image.naturalWidth > 0
        }, selector, { timeout: 15_000 })
        const signedIn = performance.now()
        await page.reload({ waitUntil: 'domcontentloaded' })
        await decoded(`a[href="${notebook}"] img`)
        const coldCoverMs = elapsed(signedIn)

        const coldStart = performance.now()
        await page.locator(`a[href="${notebook}"]`).click()
        try {
            await expect(page.getByRole('application', { name: 'tldraw' })).toBeVisible({ timeout: 15_000 })
            const coldEditorMs = elapsed(coldStart)
            await expect(border).toBeVisible()
            const initialBorder = await border.elementHandle()
            const beforeSize = await initialBorder!.boundingBox()
            unblockFirstSource.resolve()
            await decoded('[data-testid="pdf-underlay"]')
            const coldPdfMs = elapsed(coldStart)
            const borderStayedMounted = await initialBorder!.evaluate(el => el.isConnected)
            const sizeChanged = (await border.boundingBox())!.height !== beforeSize!.height
            const coldSourceReads = sourceReads

            const warmLibrary = performance.now()
            await page.getByRole('link', { name: 'Back to Library' }).click()
            await decoded(`a[href="${notebook}"] img`)
            const warmCoverMs = elapsed(warmLibrary)
            const warmStart = performance.now()
            await page.locator(`a[href="${notebook}"]`).click()
            await expect(page.getByRole('application', { name: 'tldraw' })).toBeVisible()
            const warmEditorMs = elapsed(warmStart)
            await decoded('[data-testid="pdf-underlay"]')
            const warmPdfMs = elapsed(warmStart)
            const warmSourceReads = sourceReads - coldSourceReads

            await page.goto(`/app/${templateDoc}/${templateSheet}`)
            await decoded('[data-testid="template-underlay"]')
            await expect(pdf).toHaveCount(0)

            const values = {
                cold: { coverMs: coldCoverMs, editorMs: coldEditorMs, pdfMs: coldPdfMs, sourceReads: coldSourceReads },
                warm: { coverMs: warmCoverMs, editorMs: warmEditorMs, pdfMs: warmPdfMs, sourceReads: warmSourceReads },
                sourceBytes: bytes.length, templateReads, borderStayedMounted, sizeChanged,
            }
            const report = testInfo.outputPath('notebook-loading.json')
            await writeFile(report, JSON.stringify(values, null, 2))
            console.info('Notebook loading benchmark', JSON.stringify(values))
            expect(borderStayedMounted).toBe(true)
            expect(sizeChanged).toBe(true)
            expect(coldSourceReads).toBe(variant === 'small' ? 1 : 2)
            expect(warmSourceReads).toBe(1) // revalidate the existing cache
            expect(templateReads).toBe(transient ? 2 : 1)
            // Leave runner headroom while catching multi-second regressions.
            expect(coldCoverMs).toBeLessThan(5_000)
            expect(coldEditorMs).toBeLessThan(5_000)
            expect(coldPdfMs).toBeLessThan(7_000)
            expect(warmPdfMs).toBeLessThan(3_000)
        } finally {
            unblockFirstSource.resolve()
        }
    })
}
