/// <reference types="vite/client" />
import type { PDFDocumentLoadingTask, PDFPageProxy, PDFWorker } from 'pdfjs-dist'

export type PaperImage = { data: string; w: number; h: number; blank?: boolean }

function pageSize(page: PDFPageProxy) {
    const { width: w, height: h } = page.getViewport({ scale: 1 })
    const scale = Math.min(2, 8192 / Math.max(w, h), Math.sqrt(16_000_000 / (w * h)))
    if (!(w * scale >= 1 && h * scale >= 1)) throw Error('Invalid PDF dimensions')
    return { w, h, scale }
}

export async function paintPage(page: PDFPageProxy, signal: AbortSignal, preview = false): Promise<PaperImage> {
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

async function renderer() {
    const [pdfjs, worker] = await Promise.all([
        import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ])
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    return pdfjs
}

async function openPdf(read: () => Promise<Uint8Array | undefined>, signal: AbortSignal,
    prepared?: Promise<PDFWorker | undefined>) {
    const [data, pdfjs, worker] = await Promise.all([read(), renderer(), prepared])
    if (!data || signal.aborted) throw Error()
    return pdfjs.getDocument({ data, verbosity: 0, worker })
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

// Destroying a PDF.js loading task can leave its promise pending. Release
// the cover queue's single PDF slot even when a draw is cancelled mid-load.
async function loadPage(task: PDFDocumentLoadingTask, index: number, signal: AbortSignal) {
    let cancel!: () => void
    const stopped = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason) })
    signal.addEventListener('abort', cancel, { once: true })
    try {
        const page = task.promise.then(pdf => pdf.getPage(index + 1))
        if (signal.aborted) cancel()
        return await Promise.race([page, stopped])
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}

// One open PDF per unlocked book. Only encrypted bytes may survive a lock.
export class NotebookPdf {
    private reader?: { id: string; task: PDFDocumentLoadingTask } | undefined

    private prepared: Promise<PDFWorker | undefined> | undefined

    // Start the worker while the journal loads. Only render() reads a file,
    // after the editor has selected a verified revision and source page.
    prepare() {
        if (this.reader || this.prepared) return
        const pending: Promise<PDFWorker | undefined> = renderer().then(pdfjs => {
            if (this.prepared !== pending) return
            const worker = new pdfjs.PDFWorker({ verbosity: 0 })
            // getDocument awaits this promise later, unless opening is cancelled.
            void worker.promise.catch(() => {})
            return worker
        }).catch(() => undefined)
        this.prepared = pending
    }

    close() {
        // PDF.js leaves an explicitly supplied worker to its caller. Let
        // the document finish releasing its resources before terminating it.
        const prepared = this.prepared
        const done = this.reader?.task.destroy().catch(() => {})
        this.prepared = this.reader = undefined
        if (prepared) void Promise.resolve(done).then(() => prepared).then(worker => worker?.destroy())
    }

    async render(id: string, index: number, read: () => Promise<Uint8Array | undefined>, signal: AbortSignal, preview = false) {
        try {
            if (this.reader?.id !== id) {
                if (this.reader) this.close()
                this.reader = { id, task: await openPdf(read, signal, this.prepared) }
            }
            const page = await loadPage(this.reader.task, index, signal)
            signal.throwIfAborted()
            const paper = await paintPage(page, signal, preview)
            if (preview) return paper
            // Verify the browser can display the sheet before enabling ink.
            const image = new Image()
            image.src = paper.data
            await image.decode()
            signal.throwIfAborted()
            return paper
        } catch {
            this.close()
            throw Error('Could not display this PDF page')
        }
    }
}
