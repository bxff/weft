/// <reference types="vite/client" />
import type { PDFDocumentLoadingTask, PDFPageProxy } from 'pdfjs-dist'

export type PaperImage = { data: string; w: number; h: number; blank?: boolean }

function pageSize(page: PDFPageProxy) {
    const { width: w, height: h } = page.getViewport({ scale: 1 })
    const scale = Math.min(2, 8192 / Math.max(w, h), Math.sqrt(16_000_000 / (w * h)))
    if (!(w * scale >= 1 && h * scale >= 1)) throw Error('Invalid PDF dimensions')
    return { w, h, scale }
}

export async function paintPage(page: PDFPageProxy, signal: AbortSignal, preview = false): Promise<PaperImage> {
    signal.throwIfAborted()
    const { w, h, scale } = pageSize(page)
    const viewport = page.getViewport({ scale: preview ? Math.min(scale, 320 / Math.max(w, h)) : scale })
    const canvas = document.createElement('canvas')
    canvas.width = viewport.width
    canvas.height = viewport.height
    const paint = page.render({ viewport, canvas })
    const cancel = () => paint.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
        await paint.promise
        signal.throwIfAborted()
        const data = preview ? canvas.toDataURL() : canvas.toDataURL('image/jpeg', 0.85)
        if (data === 'data:,') throw Error('Could not draw PDF page')
        const blank = preview && new Uint32Array(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
            .every(pixel => pixel === 0xffffffff)
        return { data, w, h, blank }
    } finally {
        canvas.width = 0
        signal.removeEventListener('abort', cancel)
    }
}

async function openPdf(read: () => Promise<Uint8Array | undefined>, signal: AbortSignal) {
    const [data, pdfjs, worker] = await Promise.all([
        read(), import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ])
    if (!data || signal.aborted) throw Error()
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    return pdfjs.getDocument({ data, verbosity: 0 })
}

export async function inspectPdf(file: File | (() => Promise<Uint8Array | undefined>), signal: AbortSignal, review = false) {
    const task = await openPdf(file instanceof File ? async () => new Uint8Array(await file.arrayBuffer()) : file, signal)
    const close = () => task.destroy().catch(() => {})
    signal.addEventListener('abort', close, { once: true })
    try {
        const pdf = await task.promise
        const count = pdf.numPages
        if (!Number.isSafeInteger(count) || count < 1 || count > 650) return
        // Check every leaf without rendering or retaining page bitmaps.
        let landscape = false
        for (let i = 1; i <= count; ++i) {
            signal.throwIfAborted()
            const { w, h } = pageSize(await pdf.getPage(i))
            if (i === 1) landscape = w > h
        }
        return { count, landscape, pdf }
    } catch {
        return
    } finally {
        if (!review) {
            signal.removeEventListener('abort', close)
            if (!signal.aborted) await close()
        }
    }
}

// One open PDF per unlocked book. Only encrypted bytes may survive a lock.
type PdfReader = {
    id: string
    stop: AbortController
    opening: Promise<PDFDocumentLoadingTask>
    task?: PDFDocumentLoadingTask
    users: number
}

export class NotebookPdf {
    private reader?: PdfReader | undefined

    constructor(private readonly open = openPdf, private readonly paint = paintPage) {}

    close() {
        const reader = this.reader
        this.reader = undefined
        if (!reader) return
        reader.stop.abort()
        void reader.task?.destroy().catch(() => {})
    }

    private select(id: string, read: () => Promise<Uint8Array | undefined>) {
        if (this.reader?.id === id) return this.reader
        this.close()
        const stop = new AbortController()
        const reader: PdfReader = { id, stop, users: 0, opening: this.open(read, stop.signal).then(task => {
            // close() may have run while the asynchronous opener was pending.
            if (stop.signal.aborted) {
                void task.destroy().catch(() => {})
                stop.signal.throwIfAborted()
            }
            reader.task = task
            return task
        }) }
        return this.reader = reader
    }

    async render(id: string, index: number, read: () => Promise<Uint8Array | undefined>, signal: AbortSignal, preview = false) {
        signal.throwIfAborted()
        const reader = this.select(id, read)
        const active = AbortSignal.any([signal, reader.stop.signal])
        reader.users++
        let failed = false
        try {
            const task = await reader.opening
            active.throwIfAborted()
            const pdf = await task.promise
            active.throwIfAborted()
            const page = await pdf.getPage(index + 1)
            active.throwIfAborted()
            const paper = await this.paint(page, active, preview)
            active.throwIfAborted()
            if (preview) return paper
            // Verify the browser can display the sheet before enabling ink.
            const image = new Image()
            image.src = paper.data
            await image.decode()
            active.throwIfAborted()
            return paper
        } catch {
            failed = true
            throw Error('Could not display this PDF page')
        } finally {
            reader.users--
            // A delayed failure from a retired reader must never destroy a newer PDF.
            // Nor should one cancelled page take down concurrent reads of the same file.
            if (failed && !reader.users && this.reader === reader) this.close()
        }
    }
}
