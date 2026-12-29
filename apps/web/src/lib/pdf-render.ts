/// <reference types="vite/client" />
import type { PDFDocumentLoadingTask, PDFPageProxy, PDFWorker } from 'pdfjs-dist'

export type PaperImage = { data: string; w: number; h: number; blank?: boolean }

function pageSize(page: PDFPageProxy) {
    const { width: w, height: h } = page.getViewport({ scale: 1 })
    const scale = Math.min(2, 8192 / Math.max(w, h), Math.sqrt(16_000_000 / (w * h)))
    if (!(w * scale >= 1 && h * scale >= 1)) throw Error('Invalid PDF dimensions')
    return { w, h, scale }
}

async function drawPage<T>(page: PDFPageProxy, signal: AbortSignal, preview: boolean,
    capture: (canvas: HTMLCanvasElement, width: number, height: number) => T | Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const { w, h, scale } = pageSize(page)
    // Match the cover's supersampled canvas. Scaling a 320 px raster up
    // and then down again loses fine lettering on dense title pages.
    const viewport = page.getViewport({ scale: preview ? Math.min(768 / w, 1024 / h) : scale })
    if (viewport.width < 1 || viewport.height < 1) throw Error('Invalid PDF dimensions')
    const canvas = document.createElement('canvas')
    // A rotated crop can end on fractional pixels. Map the entire viewport
    // into the integer bitmap before fitting it back to the PDF page.
    canvas.width = Math.floor(viewport.width)
    canvas.height = Math.floor(viewport.height)
    const transform = [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0]
    const paint = page.render({ viewport, canvas, transform })
    const cancel = () => paint.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
        await paint.promise
        signal.throwIfAborted()
        return await capture(canvas, w, h)
    } finally {
        canvas.width = 0
        signal.removeEventListener('abort', cancel)
    }
}

export async function paintPage(page: PDFPageProxy, signal: AbortSignal, preview = false): Promise<PaperImage> {
    return drawPage(page, signal, preview, (canvas, w, h) => {
        const data = preview ? canvas.toDataURL() : canvas.toDataURL('image/jpeg', 0.85)
        if (data === 'data:,') throw Error('Could not draw PDF page')
        const blank = preview && new Uint32Array(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
            .every(pixel => pixel === 0xffffffff)
        return { data, w, h, blank }
    })
}

// Printing from a fresh canvas is the privacy boundary for a one-sheet
// preview. A PDF page object can refer to the rest of the source document.
export async function printPdfPage(bytes: Uint8Array, index: number, signal: AbortSignal) {
    const file = new PdfFile()
    const stop = () => { void file.close() }
    signal.addEventListener('abort', stop, { once: true })
    try {
        const [{ printSheet, printedPdf }, pdf] = await Promise.all([
            import('./printed-pdf'), whileOpen(file.open(async () => bytes.slice(), signal), signal),
        ])
        if (!Number.isSafeInteger(index) || index < 0 || index >= pdf.numPages || pdf.isPureXfa)
            throw Error('Invalid PDF page')
        const page = await whileOpen(pdf.getPage(index + 1), signal)
        const sheet = await drawPage(page, signal, false, printSheet)
        signal.throwIfAborted()
        return printedPdf([sheet])
    } finally {
        signal.removeEventListener('abort', stop)
        await file.close()
    }
}

async function renderer() {
    const [pdfjs, worker] = await Promise.all([
        import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ])
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    return pdfjs
}

// PDF.js may leave a loading promise pending after destroy(). Release the
// preview slot on cancellation even during worker startup or page decoding.
export async function whileOpen<T>(work: Promise<T>, signal: AbortSignal) {
    let cancel!: () => void
    const stopped = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason) })
    signal.addEventListener('abort', cancel, { once: true })
    try {
        if (signal.aborted) cancel()
        return await Promise.race([work, stopped])
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}

type Read = () => Promise<Uint8Array | undefined>

// The worker can warm up before the journal is ready. Keep the file out
// of PDF.js until the worker handshake and the verified read both finish.
class PdfFile {
    private readonly stop = new AbortController()
    readonly signal = this.stop.signal
    private worker?: PDFWorker
    private task?: PDFDocumentLoadingTask
    private readonly ready = renderer().then(async pdfjs => {
        this.stop.signal.throwIfAborted()
        this.worker = new pdfjs.PDFWorker({ verbosity: 0 })
        await this.worker.promise
        return pdfjs
    })

    constructor() {
        // A cancelled warm-up may never get an open() call.
        void this.ready.catch(() => {})
    }

    async open(read: Read, signal: AbortSignal) {
        const lifetime = AbortSignal.any([signal, this.stop.signal])
        lifetime.throwIfAborted()
        const [data, pdfjs] = await Promise.all([read(), whileOpen(this.ready, lifetime)])
        lifetime.throwIfAborted()
        if (!data) throw Error('Missing PDF')
        this.task = pdfjs.getDocument({ data, verbosity: 0, worker: this.worker })
        return this.task.promise
    }

    async close() {
        if (this.stop.signal.aborted) return
        this.stop.abort()
        // PDF.js owns the document. We own the explicitly supplied worker.
        try { await this.task?.destroy() } catch { /* already stopped */ }
        this.worker?.destroy()
    }
}

export async function inspectPdf(file: File | Read, signal: AbortSignal, review = false) {
    const source = new PdfFile()
    const close = () => { void source.close() }
    signal.addEventListener('abort', close, { once: true })
    let keep = false
    try {
        const read = file instanceof File ? async () => new Uint8Array(await file.arrayBuffer()) : file
        const pdf = await whileOpen(source.open(read, signal), signal)
        const count = pdf.numPages
        if (!Number.isSafeInteger(count) || count < 1 || count > 650) return
        // Check every leaf without rendering or retaining page bitmaps.
        const dimensions: { w: number; h: number }[] = []
        for (let i = 1; i <= count; ++i) {
            signal.throwIfAborted()
            const { w, h } = pageSize(await whileOpen(pdf.getPage(i), signal))
            dimensions.push({ w, h })
        }
        keep = review
        return { count, landscape: dimensions[0]!.w > dimensions[0]!.h, pdf, dimensions }
    } catch {
        return
    } finally {
        if (!keep) {
            signal.removeEventListener('abort', close)
            await source.close()
        }
    }
}

// One open PDF per unlocked book. Only encrypted bytes may survive a lock.
type Source = Pick<PdfFile, 'open' | 'close' | 'signal'>

export class NotebookPdf {
    private file?: Source | undefined
    private reader?: { id: string; pdf: ReturnType<Source['open']>; users: number } | undefined

    constructor(private readonly create: () => Source = () => new PdfFile(), private readonly paint = paintPage) {}

    prepare() { this.file ??= this.create() }

    close() {
        void this.file?.close()
        this.file = this.reader = undefined
    }

    async render(id: string, index: number, read: Read, signal: AbortSignal, preview = false) {
        signal.throwIfAborted()
        if (this.reader && this.reader.id !== id) this.close()
        const file = this.file ??= this.create()
        // A page change cancels one request. The document can outlive it.
        const reader = this.reader ??= { id, pdf: file.open(read, file.signal), users: 0 }
        const active = AbortSignal.any([signal, file.signal])
        reader.users++
        try {
            const pdf = await whileOpen(reader.pdf, active)
            active.throwIfAborted()
            const page = await whileOpen(pdf.getPage(index + 1), active)
            active.throwIfAborted()
            const paper = await whileOpen(this.paint(page, active, preview), active)
            active.throwIfAborted()
            if (preview) return paper
            // Verify the browser can display the sheet before enabling ink.
            const image = new Image()
            image.src = paper.data
            await whileOpen(image.decode(), active)
            active.throwIfAborted()
            return paper
        } catch (error) {
            if (this.reader === reader && reader.users === 1) this.close()
            signal.throwIfAborted()
            if (error instanceof Error && (error.name === 'QuotaExceededError' ||
                error.message === 'Reconnect to open this document')) throw error
            throw Error('Could not display this PDF page')
        } finally {
            reader.users--
        }
    }
}
