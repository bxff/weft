import { convertLegacyPage, HEADER_V6 } from '@weft/rm-format'
import { PDF_INK_PER_PT } from '@weft/rm-ink/sheet'
import init, { document_pages, page_index } from '../../../device/target/revisions/weft_revisions.js'
import { NotebookPdf } from '../src/lib/pdf-render'
import type { TimingHistory } from '../src/lib/local-timing'
import type { NotebookPage } from '../src/lib/tldraw/controller'
import { connectEditor } from './frame-host'
import { localPeer } from './frame-port'

export type PageInput = {
    doc: string
    page: string
    content: Uint8Array
    ink: Uint8Array
    overlay: Uint8Array
    pdf?: NotebookPdf
    pdfHash?: string
    signal: AbortSignal
    asset: (name: string, signal?: AbortSignal) => Promise<Uint8Array | undefined>
    save: (ink: Uint8Array, overlay: Uint8Array) => Promise<void>
    status: NotebookPage['status']
    readOnly?: boolean
    detached?: boolean
    focus?: NotebookPage['initialFocus']
    disconnected?: () => void
    prepared?: () => void
    timings?: TimingHistory
}

// Only these values may cross the browser frame boundary. The desktop
// document index, local API session and PDF file stay in the parent.
export type Sheet = Pick<PageInput, 'page' | 'ink' | 'overlay' | 'readOnly' | 'focus'> & {
    source: NotebookPage['journal']['source']
    paper: NotebookPage['paper']
    legacy?: Uint8Array
}
export type Actions = Pick<PageInput, 'asset' | 'status' | 'save' | 'signal'> & { menuTarget?: HTMLElement }

const text = new TextDecoder('utf-8', { fatal: true })
let runtime: ReturnType<typeof init> | undefined

export async function ready() {
    await (runtime ??= init().catch(error => {
        runtime = undefined
        throw error
    }))
}

export async function pageIds(content: Uint8Array) {
    await ready()
    try { return document_pages(content) }
    catch (error) {
        if (error !== 'Unsupported document catalogue') throw error
        throw Error('Weft can’t read this page list. Open the notebook in reMarkable, run Check sync and refresh it here.')
    }
}

export async function preparePage(input: PageInput): Promise<Sheet> {
    const { signal, content, page } = input
    signal.throwIfAborted()
    // A legacy draft may predate this PDF remapping or even this page
    // generation. Show the native drawing and its own overlay in isolation.
    if (input.detached) {
        if (!HEADER_V6.every((v, i) => input.ink[i] === v)) throw Error('This drawing cannot be previewed.')
        return { page, ink: input.ink, overlay: input.overlay, readOnly: true, source: undefined, paper: undefined }
    }
    if (!(await pageIds(content)).includes(page)) throw Error('The page list changed. Refresh the notebook.')
    signal.throwIfAborted()
    const file = JSON.parse(text.decode(content))
    let source: NotebookPage['journal']['source']
    let paper: NotebookPage['paper']
    let warning: string | undefined
    if (file.fileType === 'pdf' || file.fileType === 'epub') {
        if (file.fileType === 'epub') warning = 'EPUBs are available for viewing only.'
        const index = page_index(content, page)
        const { customZoomCenterX: centerX, customZoomPageWidth: pageWidth, customZoomPageHeight: pageHeight } = file
        const zoom = [centerX, pageWidth, pageHeight].every(Number.isFinite) && pageWidth > 0 && pageHeight > 0
            ? { centerX, pageWidth, pageHeight } : null
        source = { docType: file.fileType, fileIndex: index < 0 ? null : index, pdfId: page, zoom }
        if (index >= 0) {
            const pdf = input.pdf ?? new NotebookPdf()
            try {
                paper = await pdf.render(input.pdfHash ?? input.doc, index, () => input.asset('pdf', signal), signal)
            } catch {
                signal.throwIfAborted()
                warning = 'Read-only ink preview. The PDF background is unavailable. Open the document in reMarkable and refresh.'
            } finally {
                if (!input.pdf) pdf.close()
            }
        }
    } else if (file.formatVersion !== 2) {
        warning = 'This older notebook is available for viewing only.'
    }
    signal.throwIfAborted()
    let ink = input.ink
    if (ink.length && !HEADER_V6.every((v, i) => ink[i] === v)) {
        // Follow the importer’s legacy coordinate conversion for display only.
        // Never offer the converted bytes for a draft or a native handoff.
        ink = convertLegacyPage(ink, {
            authorUuid: page, landscape: file.orientation === 'landscape',
            ...paper && { width: paper.w * PDF_INK_PER_PT, height: paper.h * PDF_INK_PER_PT },
        })
        warning ??= 'This older ink format is available for viewing only.'
    }
    if (warning) input.status({ error: warning })
    return {
        page, source, paper, ink, overlay: input.overlay,
        readOnly: !!warning || !!input.readOnly,
        ...ink !== input.ink && { legacy: input.ink },
    }
}

export async function mountPage(host: HTMLElement, input: PageInput) {
    const sheet = await preparePage(input)
    input.signal.throwIfAborted()
    input.prepared?.()
    return connectEditor(host, localPeer(), { ...sheet, focus: input.focus }, input)
}
