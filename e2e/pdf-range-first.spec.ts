import { createHash } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { RmDocument } from '../packages/rm-format/src/index'
import { onePagePdf } from './pdf-fixture'

test.use({ serviceWorkers: 'block' })

async function seedSource(page: Page, request: APIRequestContext, relay: string, bytes: Buffer, pageCount = 1) {
    const doc = crypto.randomUUID()
    const pages = Array.from({ length: pageCount }, (_, fileIndex) => ({ id: crypto.randomUUID(), fileIndex }))
    const sheet = pages[0]!.id
    const user = 'range-first-' + doc
    const headers = { authorization: 'Bearer dev:' + user }
    const source = `/api/documents/${doc}/file`
    const upload = async (data: Buffer) => {
        const response = await request.put(source, {
            headers: { ...headers, 'content-type': 'application/pdf' }, data,
        })
        expect(response.ok()).toBe(true)
    }
    expect((await request.put('/api/documents', { headers, data: { documents: [{
        id: doc, name: 'Range fixture', type: 'pdf', parent: '', lastModified: 1,
        pages,
    }] } })).ok()).toBe(true)
    await upload(bytes)
    await page.addInitScript(({ relay, user }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', user)
    }, { relay, user })
    const liveInkCount = async () => {
        const response = await request.get(`/api/documents/${doc}/pages/${sheet}/rm`, { headers })
        if (response.status() === 404) return null
        expect(response.ok()).toBe(true)
        const native = RmDocument.parse(new Uint8Array(await response.body()))
        let count = 0
        for (const [, item] of native.tree().walk()) if (item.kind === 'line') count++
        return count
    }
    const savedLabel = async (text: string) => {
        const response = await request.get(`/api/documents/${doc}/pages/${sheet}/overlay`, { headers })
        expect(response.ok()).toBe(true)
        const overlay = await response.json() as { shapes: { kind: string; props: unknown }[] }
        return overlay.shapes.some(shape => shape.kind === 'text' && JSON.stringify(shape.props).includes(text))
    }
    return {
        source,
        path: `/app/${doc}/${sheet}`,
        nextPath: pages[1] ? `/app/${doc}/${pages[1].id}` : null,
        upload,
        liveInkCount,
        savedLabel,
    }
}

function twoPageRangePdf() {
    const stream = (content: string) => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
    // Put the second page's stream outside the prefix and tail ranges.
    const gap = ' '.repeat(12 * 1024 * 1024)
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 320] /Contents 4 0 R >>',
        stream('1 0 0 rg 0 0 640 320 re f'),
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 640] /Contents 7 0 R >>',
        stream(gap),
        stream('0 0 1 rg 0 0 320 640 re f'),
        stream(gap),
    ]
    let pdf = '%PDF-1.4\n'
    const offsets = objects.map((object, index) => {
        const offset = pdf.length
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
        return offset
    })
    const xref = pdf.length
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    pdf += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
    return Buffer.from(pdf + `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`)
}

function pdfDimensions(page: Page) {
    return page.getByTestId('pdf-underlay').evaluate(node => {
        const image = node as HTMLImageElement
        return [image.naturalWidth, image.naturalHeight]
    }, undefined, { timeout: 1000 }).catch(() => null)
}

test('large PDF page turns stay on demand ranges and reuse the decoder', async ({ page, request, baseURL }) => {
    const bytes = twoPageRangePdf()
    const fixture = await seedSource(page, request, baseURL!, bytes, 2)
    const reads: string[] = []
    let fullReads = 0
    await page.route(baseURL! + fixture.source, route => {
        const range = route.request().headers()['range']
        if (!range) {
            fullReads++
            return route.abort()
        }
        reads.push(range)
        return route.continue()
    })
    await page.addInitScript(() => {
        const count = { workers: 0 }
        Object.assign(window, { fixturePdf: count })
        const Worker = window.Worker
        window.Worker = class extends Worker {
            constructor(url: string | URL, options?: WorkerOptions) {
                super(url, options)
                if (String(url).includes('pdf.worker')) count.workers++
            }
        }
    })

    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page), { timeout: 6000 }).toEqual([1280, 640])
    const firstPage = reads.length
    const middleRange = 'bytes=12582912-12648447'
    expect(reads).not.toContain(middleRange)
    await page.getByRole('button', { name: 'Page 1', exact: true }).click()
    await page.getByRole('link', { name: 'Page 2', exact: true }).click()
    await page.waitForURL(fixture.nextPath!)
    await expect.poll(() => pdfDimensions(page), { timeout: 6000 }).toEqual([640, 1280])
    expect(reads.slice(firstPage)).toContain(middleRange)
    const requestedBytes = reads.reduce((bytes, range) => {
        const [start, end] = range.slice('bytes='.length).split('-').map(Number)
        return bytes + end! - start! + 1
    }, 0)
    expect(requestedBytes).toBeLessThan(1024 * 1024)
    expect(fullReads).toBe(0)
    expect(await page.evaluate(() =>
        (window as Window & { fixturePdf?: { workers: number } }).fixturePdf?.workers)).toBe(1)
})

test('a large PDF range from a replaced revision reprobes without requesting the whole file', async ({ page, request, baseURL }) => {
    const fixture = await seedSource(page, request, baseURL!, twoPageRangePdf())
    let replaced = false
    let prefixes = 0
    let fullReads = 0
    await page.route(baseURL! + fixture.source, async route => {
        const range = route.request().headers()['range']
        if (!range) {
            fullReads++
            return route.abort()
        }
        if (range === 'bytes=0-65535') {
            prefixes++
        } else if (!replaced) {
            replaced = true
            await fixture.upload(onePagePdf(100, 250, 0, 21 * 1024 * 1024))
        }
        return route.continue()
    })
    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page), { timeout: 6000 }).toEqual([200, 500])
    expect(replaced).toBe(true)
    expect(prefixes).toBe(2)
    expect(fullReads).toBe(0)
})

test('a large PDF still opens when the relay ignores range requests', async ({ page, request, baseURL }) => {
    const bytes = onePagePdf(640, 320, 0, 21 * 1024 * 1024)
    const fixture = await seedSource(page, request, baseURL!, bytes)
    const ranges: string[] = []
    await page.route(baseURL! + fixture.source, route => {
        const headers = { ...route.request().headers() }
        if (headers.range) ranges.push(headers.range)
        delete headers.range
        return route.continue({ headers })
    })
    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page)).toEqual([1280, 640])
    expect(ranges).toEqual(['bytes=0-65535'])
})

test('a large replacement uses ranges even when the previous PDF is cached', async ({ page, request, baseURL }) => {
    const fixture = await seedSource(page, request, baseURL!, onePagePdf(100, 250))
    let fullReads = 0
    await page.route(baseURL! + fixture.source, route => {
        if (route.request().headers()['range']) return route.continue()
        fullReads++
        return route.abort()
    })
    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page)).toEqual([200, 500])

    await fixture.upload(twoPageRangePdf())
    await page.reload()
    await expect.poll(() => pdfDimensions(page), { timeout: 6000 }).toEqual([1280, 640])
    expect(fullReads).toBe(0)
})

const MiB = 1024 * 1024

function backgroundBlock(range: string | undefined, total: number) {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range ?? '') ?? []
    if (first === undefined || last === undefined) return null
    const begin = Number(first)
    const end = Number(last) + 1
    return begin % MiB === 0 && end === Math.min(total, begin + MiB) ? begin : null
}

async function reportPdfStorage(page: Page, freeBytes: number) {
    await page.addInitScript(({ freeBytes, quota }) => {
        navigator.storage.estimate = async () => {
            Object.assign(window, { fixtureStorageChecked: true })
            return { quota, usage: quota - freeBytes }
        }
    }, { freeBytes, quota: 1024 * MiB })
}

test('large PDF bytes fill in the background and reopen an unseen page offline', async ({ page, request, baseURL }) => {
    const bytes = twoPageRangePdf()
    const fixture = await seedSource(page, request, baseURL!, bytes, 2)
    await reportPdfStorage(page, 600 * MiB)
    const warmed: number[] = []
    const lastBlock = Math.floor((bytes.byteLength - 1) / MiB) * MiB
    let offline = false
    let wholeRequests = 0
    await page.route(baseURL! + fixture.source, route => {
        if (offline) return route.abort('connectionfailed')
        const range = route.request().headers()['range']
        if (!range) wholeRequests++
        const block = backgroundBlock(range, bytes.byteLength)
        if (block !== null) warmed.push(block)
        return route.continue()
    })

    await page.goto('/library')
    await page.evaluate(async source => {
        const bucket = await caches.open('weft-pdf-bytes')
        await bucket.put(`${source}?interrupted-write=1`, new Response(new Uint8Array(1024 * 1024)))
    }, fixture.source)
    await page.goto(fixture.nextPath!)
    await expect.poll(() => pdfDimensions(page)).toEqual([640, 1280])
    expect(warmed).toEqual([])
    const cacheBytes = () => page.evaluate(async source => {
        const bucket = await caches.open('weft-pdf-bytes')
        const keys = (await bucket.keys()).filter(key => new URL(key.url).pathname === source)
        const blobs = await Promise.all(keys.map(async key => (await (await bucket.match(key))?.blob())?.size ?? 0))
        return blobs.reduce((sum, bytes) => sum + bytes, 0)
    }, fixture.source)
    await expect.poll(cacheBytes, { timeout: 15000 }).toBe(bytes.byteLength)
    // Keep the file header and index, then fill around the page just viewed.
    expect(warmed.slice(0, 3)).toEqual([0, lastBlock, 12 * MiB])
    expect(wholeRequests).toBe(0)

    offline = true
    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page)).toEqual([1280, 640])

    offline = false
    await fixture.upload(onePagePdf(100, 250, 0, 21 * MiB))
    await page.reload()
    await expect.poll(() => pdfDimensions(page)).toEqual([200, 500])
})

test('large PDF background caching yields to a page turn', async ({ page, request, baseURL }) => {
    const bytes = twoPageRangePdf()
    const fixture = await seedSource(page, request, baseURL!, bytes, 2)
    await reportPdfStorage(page, 600 * MiB)
    const requested = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    let backgroundStarts = 0
    page.on('requestfailed', request => {
        if (new URL(request.url()).pathname === fixture.source &&
            backgroundBlock(request.headers()['range'], bytes.byteLength) === 0) aborted.resolve()
    })
    await page.route(baseURL! + fixture.source, async route => {
        if (backgroundBlock(route.request().headers()['range'], bytes.byteLength) === 0) {
            backgroundStarts++
            requested.resolve()
            await release.promise
        }
        await route.continue().catch(() => {}) // The outgoing page can cancel this request.
    })
    try {
        await page.goto(fixture.path)
        await expect.poll(() => pdfDimensions(page)).toEqual([1280, 640])
        await requested.promise
        await page.getByRole('button', { name: 'Page 1', exact: true }).click()
        await page.getByRole('link', { name: 'Page 2', exact: true }).click()
        await aborted.promise
        await expect.poll(() => pdfDimensions(page)).toEqual([640, 1280])
        await expect.poll(() => backgroundStarts).toBe(2)
    } finally {
        release.resolve()
    }
})

test('a large PDF stays readable when disk headroom prevents background caching', async ({ page, request, baseURL }) => {
    const bytes = twoPageRangePdf()
    const fixture = await seedSource(page, request, baseURL!, bytes)
    await reportPdfStorage(page, 32 * MiB)
    let warmed = 0
    await page.route(baseURL! + fixture.source, route => {
        if (backgroundBlock(route.request().headers()['range'], bytes.byteLength) !== null) warmed++
        return route.continue()
    })
    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page)).toEqual([1280, 640])
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'fixtureStorageChecked'))).toBe(true)
    expect(warmed).toBe(0)
})

test('a rendered PDF and its geometry are ready on the first editable reload frame', async ({ page, request, baseURL }) => {
    const fixture = await seedSource(page, request, baseURL!, twoPageRangePdf())
    await reportPdfStorage(page, 32 * MiB)
    await page.addInitScript(() => {
        const sample = () => {
            const canvas = document.querySelector('.tl-canvas:not([inert] *)')
            const paper = canvas?.querySelector('[data-testid="editor-page-border"]')
            if (!paper) {
                requestAnimationFrame(sample)
                return
            }
            const pdf = canvas?.querySelector<HTMLImageElement>('[data-testid="pdf-underlay"]')
            const box = paper.getBoundingClientRect()
            Reflect.set(window, 'fixtureFirstEditorFrame', {
                pdf: !!pdf?.complete && pdf.naturalWidth > 0,
                width: box.width, height: box.height,
            })
        }
        requestAnimationFrame(sample)
    })
    await page.goto(fixture.path)
    await expect.poll(() => pdfDimensions(page)).toEqual([1280, 640])
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'fixtureStorageChecked'))).toBe(true)
    const settled = await page.getByTestId('editor-page-border').boundingBox()
    expect(settled).not.toBeNull()
    const release = Promise.withResolvers<void>()
    let probes = 0
    await page.route(baseURL! + fixture.source, async route => {
        if (route.request().headers()['range'] === 'bytes=0-0' && route.request().headers()['if-none-match']) probes++
        else await release.promise
        await route.continue().catch(() => {})
    })
    try {
        await page.reload()
        const firstFrame = () => page.evaluate(() => Reflect.get(window, 'fixtureFirstEditorFrame'))
        await expect.poll(firstFrame).toMatchObject({ pdf: true })
        const frame = await firstFrame()
        expect(frame.width).toBeCloseTo(settled!.width, 1)
        expect(frame.height).toBeCloseTo(settled!.height, 1)
        expect(probes).toBe(1)
    } finally {
        release.resolve()
    }
})

async function holdPrefixBody(page: Page, source: string) {
    await page.addInitScript(({ source }) => {
        const prefix = Promise.withResolvers<void>()
        Object.assign(window, { releaseFixturePrefix: prefix.resolve })
        const fetchSource = window.fetch.bind(window)
        window.fetch = async (input, init) => {
            const response = await fetchSource(input, init)
            const href = input instanceof Request ? input.url : String(input)
            if (new URL(href, location.href).pathname === source && response.status === 206 &&
                new Headers(init?.headers).get('range') === 'bytes=0-65535') {
                const read = response.arrayBuffer.bind(response)
                response.arrayBuffer = async () => {
                    await prefix.promise
                    return read()
                }
            }
            return response
        }
    }, { source })
    return () => page.evaluate(() =>
        (window as Window & { releaseFixturePrefix?: () => void }).releaseFixturePrefix?.())
}

function alignedTailRange(bytes: Buffer) {
    return `bytes=${Math.floor((bytes.byteLength - 1) / 65536) * 65536}-${bytes.byteLength - 1}`
}

test('the opt-in relay preview stays visible until the full PDF page decodes', async ({ page, request, baseURL }) => {
    test.skip(process.env.WEFT_PDF_PREVIEW !== '1', 'Run with the relay and web PDF preview enabled')
    const fixture = await seedSource(page, request, baseURL!, onePagePdf(640, 320, 0, 1_350_000))
    const releasePrefix = await holdPrefixBody(page, fixture.source)
    const image = page.getByTestId('pdf-underlay')
    try {
        await page.goto(fixture.path)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect(image).toHaveAttribute('src', /^blob:/)
        await expect(page.getByTestId('pdf-page-status')).toBeHidden()
        const before = await image.evaluate(node => {
            const state = { gaps: 0 }
            const watch = new MutationObserver(() => {
                const img = document.querySelector<HTMLImageElement>('[data-testid="pdf-underlay"]')
                if (!img?.naturalWidth) state.gaps++
            })
            watch.observe(node.parentElement!, { attributes: true, childList: true, subtree: true })
            Reflect.set(window, 'pdfPreviewTransition', state)
            return (node as HTMLImageElement).naturalWidth
        })
        await releasePrefix()
        await expect(image).toHaveAttribute('src', /^data:image\/jpeg/)
        await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(before)
        expect(await page.evaluate(() => Reflect.get(window, 'pdfPreviewTransition').gaps)).toBe(0)
        await expect(page.getByTestId('pdf-page-status')).toBeHidden()
    } finally {
        await releasePrefix().catch(() => {})
    }
})

test('a cold PDF renders and accepts annotations while the whole offline copy is pending', async ({ page, request, baseURL }) => {
    const bytes = onePagePdf(640, 320, 0, 1_350_000)
    const fixture = await seedSource(page, request, baseURL!, bytes)
    const releaseFull = Promise.withResolvers<void>()
    const tailRange = alignedTailRange(bytes)
    const releasePrefix = await holdPrefixBody(page, fixture.source)
    const ranges: string[] = []
    let fullReads = 0
    let offline = false
    await page.route(baseURL! + fixture.source, async route => {
        if (offline) return route.abort('connectionfailed')
        const range = route.request().headers()['range']
        if (range) ranges.push(range)
        else {
            fullReads++
            await releaseFull.promise
        }
        return route.continue()
    })

    try {
        await page.goto(fixture.path)
        const image = page.locator('[data-testid="pdf-underlay"]')
        const pdfStatus = page.getByTestId('pdf-page-status')
        await expect.poll(() => ranges.filter(range => range === tailRange).length).toBe(1)
        await expect(page.getByText('Opening this page', { exact: true })).toBeHidden()
        await expect(pdfStatus).toHaveText('Loading PDF page…')
        await expect(image).toHaveCount(0)
        await releasePrefix()
        await expect(image).toBeVisible({ timeout: 5000 })
        await expect(pdfStatus).toBeHidden()
        expect(ranges[0]).toBe('bytes=0-65535')
        expect(ranges.filter(range => range === tailRange)).toHaveLength(1)
        const receivedBytes = ranges.reduce((sum, range) => {
            const [start, end] = range.slice('bytes='.length).split('-').map(Number)
            return sum + end! - start! + 1
        }, 0)
        expect(receivedBytes).toBeLessThan(bytes.byteLength / 2)
        await expect.poll(() => fullReads).toBe(1)

        // The full-file response is still blocked. A range-rendered page must
        // accept the same edits as a page with a finished offline copy.
        const sync = page.getByTestId('sync-status')
        await expect(sync).toHaveText('synced')
        const sheet = await page.getByTestId('editor-page-border').boundingBox()
        expect(sheet).not.toBeNull()
        const x = sheet!.x + sheet!.width / 2
        const y = sheet!.y + sheet!.height / 2
        await page.keyboard.press('d')
        await page.mouse.move(x - 30, y - 20)
        await page.mouse.down()
        await page.mouse.move(x + 30, y + 20, { steps: 8 })
        await page.mouse.up()
        await expect.poll(fixture.liveInkCount).toBe(1)
        await page.keyboard.press('ControlOrMeta+z')
        await expect.poll(fixture.liveInkCount).toBe(0)
        await expect(sync).toHaveText('synced')
        await expect(image).toBeVisible()

        await page.keyboard.press('t')
        await page.mouse.click(x - 60, y + 20)
        await page.keyboard.type('Editable annotation')
        await page.keyboard.press('Escape')
        await expect.poll(() => fixture.savedLabel('Editable annotation')).toBe(true)

        releaseFull.resolve()

        const digest = createHash('sha256').update(bytes).digest('hex')
        await expect.poll(() => page.evaluate(async (source) => {
            const bucket = await caches.open('weft-files')
            const key = (await bucket.keys()).find(item => new URL(item.url).pathname === source)
            const file = key && await bucket.match(key)
            if (!file) return null
            const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
            return [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2, '0')).join('')
        }, fixture.source)).toBe(digest)
        offline = true
        await page.reload()
        await expect(image).toBeVisible()
        await expect(page.locator('.tl-shape[data-shape-type="text"]')).toHaveText('Editable annotation')
    } finally {
        releaseFull.resolve()
        await releasePrefix().catch(() => {})
    }
})

test('a failed early PDF tail read retries the same range before the offline copy', async ({ page, request, baseURL }) => {
    const bytes = onePagePdf(640, 320, 0, 1_350_000)
    const fixture = await seedSource(page, request, baseURL!, bytes)
    const tailRange = alignedTailRange(bytes)
    const releasePrefix = await holdPrefixBody(page, fixture.source)
    const releaseFull = Promise.withResolvers<void>()
    const reads: string[] = []
    let tailReads = 0
    let refusedEarlyTail = false
    await page.route(baseURL! + fixture.source, async route => {
        const range = route.request().headers()['range']
        reads.push(range ?? 'full')
        if (range === tailRange && ++tailReads === 1) {
            await route.fulfill({ status: 503 })
            refusedEarlyTail = true
            return
        }
        if (!range) await releaseFull.promise
        return route.continue()
    })

    try {
        await page.goto(fixture.path)
        await expect.poll(() => refusedEarlyTail).toBe(true)
        await releasePrefix()
        await expect(page.getByTestId('pdf-underlay')).toBeVisible({ timeout: 5000 })
        await expect.poll(() => reads).toEqual(['bytes=0-65535', tailRange, tailRange, 'full'])
    } finally {
        releaseFull.resolve()
        await releasePrefix().catch(() => {})
    }
})

test('a source replaced between PDF ranges opens only the replacement revision', async ({ page, request, baseURL }) => {
    const fixture = await seedSource(page, request, baseURL!, onePagePdf(640, 320, 0, 1_350_000))
    let replaced = false
    let fullReads = 0
    await page.route(baseURL! + fixture.source, async route => {
        const range = route.request().headers()['range']
        if (!range) fullReads++
        if (range && range !== 'bytes=0-65535' && !replaced) {
            replaced = true
            await fixture.upload(onePagePdf(100, 250))
        }
        return route.continue()
    })
    await page.goto(fixture.path)
    const image = page.locator('[data-testid="pdf-underlay"]')
    await expect(image).toBeVisible()
    expect(replaced).toBe(true)
    expect(await image.evaluate(el => {
        const image = el as HTMLImageElement
        return [image.naturalWidth, image.naturalHeight]
    })).toEqual([200, 500])
    expect(fullReads).toBe(0) // the revalidated replacement fits its prefix
})
