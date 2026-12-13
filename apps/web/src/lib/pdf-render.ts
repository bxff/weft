import type { PDFDocumentLoadingTask, PDFPageProxy } from 'pdfjs-dist'

export type PaperImage = { data: string; w: number; h: number }

export async function paintPage(page: PDFPageProxy, signal: AbortSignal, failed?: Promise<never>): Promise<PaperImage> {
    const { width: w, height: h } = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: Math.min(2, 8192 / Math.max(w, h), Math.sqrt(16_000_000 / (w * h))) })
    const canvas = document.createElement('canvas')
    canvas.width = viewport.width
    canvas.height = viewport.height
    if (!canvas.width || !canvas.height) throw Error('Invalid PDF dimensions')
    const paint = page.render({ viewport, canvas })
    const cancel = () => paint.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
        await (failed ? Promise.race([paint.promise, failed]) : paint.promise)
        signal.throwIfAborted()
        const data = canvas.toDataURL('image/jpeg', 0.85)
        if (data === 'data:,') throw Error('Could not draw PDF page')
        return { data, w, h }
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}

// One open PDF per unlocked book. Only encrypted bytes may survive a lock.
export class NotebookPdf {
    private reader?: { id: string; task: PDFDocumentLoadingTask } | undefined

    close() {
        void this.reader?.task.destroy().catch(() => {})
        this.reader = undefined
    }

    async render(id: string, index: number, read: () => Promise<Uint8Array | undefined>, signal: AbortSignal) {
        try {
            if (this.reader?.id !== id) {
                this.close()
                const [data, pdfjs, worker] = await Promise.all([
                    read(), import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
                ])
                if (!data || signal.aborted) throw Error()
                pdfjs.GlobalWorkerOptions.workerSrc = worker.default
                this.reader = { id, task: pdfjs.getDocument({ data, verbosity: 0 }) }
            }
            const pdf = await this.reader.task.promise
            const page = await pdf.getPage(index + 1)
            signal.throwIfAborted()
            const paper = await paintPage(page, signal)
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
