import { expect, test } from 'bun:test'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import { NotebookPdf, paintPage } from './pdf-render'

const read = async () => new Uint8Array([1])
const page = {} as PDFPageProxy
const paper = { data: 'page', w: 1, h: 1 }
const signal = () => new AbortController().signal

// Regressions must fail without waiting forever for a destroyed PDF worker.
function untilNextTurn<T>(work: Promise<T>) {
    return Promise.race([work, new Promise<'pending'>(done => setTimeout(() => done('pending'), 0))])
}

function source(getPage: (index: number) => Promise<PDFPageProxy>) {
    const stop = new AbortController()
    let closes = 0
    return {
        signal: stop.signal,
        get closes() { return closes },
        async open() { return { getPage } as PDFDocumentProxy },
        async close() { closes++; stop.abort() },
    }
}

test('fractional PDF bounds fill the same sheet in the editor and cover', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const canvas = {
        width: 0, height: 0, toDataURL: () => 'data:image/png,ok',
        getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(4) }) }),
    }
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => canvas } })
    try {
        for (const [w, h] of [[445.375, 636.375], [636.375, 445.375], [612, 792]] as const) {
            const page = {
                getViewport: ({ scale }: { scale: number }) => ({ width: w * scale, height: h * scale }),
                render({ viewport, transform = [1, 0, 0, 1, 0, 0] }: Parameters<PDFPageProxy['render']>[0]) {
                    const [a, b, c, d, e, f] = transform!
                    expect([b, c, e, f]).toEqual([0, 0, 0, 0])
                    expect(a! * viewport.width).toBeCloseTo(Math.floor(viewport.width), 9)
                    expect(d! * viewport.height).toBeCloseTo(Math.floor(viewport.height), 9)
                    return { promise: Promise.resolve() }
                },
            } as unknown as PDFPageProxy
            for (const preview of [false, true]) {
                const image = await paintPage(page, signal(), preview)
                expect([image.w, image.h]).toEqual([w, h])
            }
        }
    } finally {
        if (original) Object.defineProperty(globalThis, 'document', original)
        else Reflect.deleteProperty(globalThis, 'document')
    }
})

test('a cancelled PDF page never touches its canvas or retires a valid reader', async () => {
    const untouched = { getViewport() { throw Error('obsolete viewport') } }
    await expect(paintPage(untouched as any, AbortSignal.abort(), true)).rejects.toMatchObject({ name: 'AbortError' })
    const file = source(async () => page)
    const pdf = new NotebookPdf(() => file, async () => paper)
    pdf.prepare()
    await pdf.render('A', 0, read, signal(), true)
    await expect(pdf.render('B', 0, read, AbortSignal.abort(), true)).rejects.toMatchObject({ name: 'AbortError' })
    expect(file.closes).toBe(0)
    pdf.close()
    expect(file.closes).toBe(1)
})

test('two callers sharing an opening PDF can cancel independently', async () => {
    const pages: number[] = []
    const file = source(async index => { pages.push(index); return page })
    const opening = Promise.withResolvers<PDFDocumentProxy>()
    const ready = file.open()
    file.open = () => opening.promise
    const pdf = new NotebookPdf(() => file, async () => paper)
    const stop = new AbortController()
    const first = pdf.render('A', 0, read, stop.signal, true)
    const next = pdf.render('A', 1, read, signal(), true)
    stop.abort()
    await expect(untilNextTurn(first)).rejects.toMatchObject({ name: 'AbortError' })
    expect(file.closes).toBe(0)
    opening.resolve(await ready)
    expect(await next).toEqual(paper)
    expect(pages).toEqual([2])
    pdf.close()
    expect(file.closes).toBe(1)
})

test('switching documents releases an unresolved page and ignores its later failure', async () => {
    const started = Promise.withResolvers<void>()
    const old = Promise.withResolvers<PDFPageProxy>()
    const a = source(() => { started.resolve(); return old.promise })
    const b = source(async () => page)
    const files = [a, b]
    const pdf = new NotebookPdf(() => files.shift()!, async () => paper)
    const first = pdf.render('A', 0, read, signal(), true)
    await started.promise
    const next = pdf.render('B', 0, read, signal(), true)
    await expect(untilNextTurn(first)).rejects.toThrow()
    expect(await next).toEqual(paper)
    old.reject(Error('late page failure'))
    expect(await pdf.render('B', 1, read, signal(), true)).toEqual(paper)
    expect([a.closes, b.closes]).toEqual([1, 0])
    pdf.close()
    expect(b.closes).toBe(1)
})

test('locking a notebook cancels an outstanding paint without waiting for the worker', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const late = Promise.withResolvers<typeof paper>()
    const file = source(async () => page)
    const pdf = new NotebookPdf(() => file, async (_, active) => {
        started.resolve(active)
        return late.promise
    })
    const painting = pdf.render('A', 0, read, signal(), true)
    const active = await started.promise
    pdf.close()
    expect(active.aborted).toBe(true)
    await expect(untilNextTurn(painting)).rejects.toThrow()
    late.resolve(paper)
    expect(file.closes).toBe(1)
})

test('abandoning the last pending read retires its worker and permits a fresh retry', async () => {
    const a = source(async () => page)
    a.open = () => new Promise(() => {})
    const b = source(async () => page)
    const files = [a, b]
    const pdf = new NotebookPdf(() => files.shift()!, async () => paper)
    const stop = new AbortController()
    const first = pdf.render('A', 0, read, stop.signal, true)
    stop.abort()
    await expect(untilNextTurn(first)).rejects.toMatchObject({ name: 'AbortError' })
    expect(a.closes).toBe(1)
    expect(await pdf.render('A', 1, read, signal(), true)).toEqual(paper)
    pdf.close()
    expect(b.closes).toBe(1)
})

test('quota and reconnect failures remain actionable after document cleanup', async () => {
    for (const cause of [new DOMException('out of space', 'QuotaExceededError'), Error('Reconnect to open this document')]) {
        const file = source(async () => { throw cause })
        const pdf = new NotebookPdf(() => file)
        await expect(pdf.render('A', 0, read, signal())).rejects.toBe(cause)
        expect(file.closes).toBe(1)
    }
})

test('cancelling a sheet during image decode leaves the sibling page readable', async () => {
    const image = Object.getOwnPropertyDescriptor(globalThis, 'Image')
    const decoding = Promise.withResolvers<void>()
    const blocked = Promise.withResolvers<void>()
    let calls = 0
    Object.defineProperty(globalThis, 'Image', { configurable: true, value: class {
        decode() {
            if (++calls === 1) {
                decoding.resolve()
                return blocked.promise
            }
            return Promise.resolve()
        }
    } })
    const file = source(async () => page)
    const pdf = new NotebookPdf(() => file, async () => paper)
    try {
        const stop = new AbortController()
        const first = pdf.render('A', 0, read, stop.signal)
        await decoding.promise
        const second = pdf.render('A', 1, read, signal())
        stop.abort()
        await expect(untilNextTurn(first)).rejects.toMatchObject({ name: 'AbortError' })
        expect(await second).toEqual(paper)
        expect(calls).toBe(2)
        expect(file.closes).toBe(0)
    } finally {
        blocked.resolve()
        pdf.close()
        if (image) Object.defineProperty(globalThis, 'Image', image)
        else Reflect.deleteProperty(globalThis, 'Image')
    }
})
