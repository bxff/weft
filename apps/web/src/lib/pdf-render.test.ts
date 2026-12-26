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
