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
export class NotebookPdf {
    private reader?: { id: string; task: PDFDocumentLoadingTask } | undefined

    close() {
        void this.reader?.task.destroy().catch(() => {})
        this.reader = undefined
    }

    async render(id: string, index: number, read: () => Promise<Uint8Array | undefined>, signal: AbortSignal, preview = false) {
        try {
            if (this.reader?.id !== id) {
                this.close()
                this.reader = { id, task: await openPdf(read, signal) }
            }
            const pdf = await this.reader.task.promise
            const page = await pdf.getPage(index + 1)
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
