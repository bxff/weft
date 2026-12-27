import { createRoot, type Root } from 'react-dom/client'
import { convertLegacyPage, HEADER_V6, RmDocument } from '@weft/rm-format'
import { PDF_INK_PER_PT } from '@weft/rm-ink/sheet'
import { hasUnresolvedLayer, type PageJournal } from '@weft/sync-engine'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { parseTextPage } from '../../../packages/sync-engine/src/page-text'
import { sameBytes } from '../../../packages/sync-engine/src/storage'
import { isPageOverlay } from '../../../packages/sync-engine/src/types'
import init, {
    document_pages, page_index, valid_asset_filename, valid_image,
} from '../../../device/target/revisions/weft_revisions.js'
import { NotebookPdf } from '../src/lib/pdf-render'
import type { NotebookPage, StudioController } from '../src/lib/tldraw/controller'

type PageInput = {
    doc: string
    page: string
    content: Uint8Array
    ink: Uint8Array
    overlay: Uint8Array
    template?: string
    pdf?: NotebookPdf
    pdfHash?: string
    signal: AbortSignal
    asset: (name: string, signal?: AbortSignal) => Promise<Uint8Array | undefined>
    save: (ink: Uint8Array, overlay: Uint8Array) => Promise<void>
    status: NotebookPage['status']
    readOnly?: boolean
    menuTarget?: HTMLElement
}

const text = new TextDecoder('utf-8', { fatal: true })
const imageNotice = 'Mac drafts can display existing photos. Adding or pasting a new image requires a separate photo file and isn’t supported.'
let runtime: ReturnType<typeof init> | undefined

export async function pageIds(content: Uint8Array): Promise<string[]> {
    await (runtime ??= init().catch(error => {
        runtime = undefined
        throw error
    }))
    return document_pages(content)
}

function readOverlay(bytes: Uint8Array) {
    if (!bytes.length) return { shapes: [] }
    const data: unknown = JSON.parse(text.decode(bytes))
    if (!isPageOverlay(data)) throw Error('Invalid Mac draft shapes. The original draft is unchanged.')
    return data
}

// StudioController owns the OfflineSession. Only publish a new parent once
// both files have passed the Mac draft store's comparison and durable save.
export function draftJournal(input: Pick<PageInput, 'page' | 'ink' | 'overlay' | 'signal' | 'save' | 'readOnly'>): PageJournal {
    const authorUuid = crypto.randomUUID()
    let ink = input.ink.length ? input.ink : RmDocument.empty(input.page).serialize()
    let overlay = input.overlay
    let revision = crypto.randomUUID()
    let writing = false
    const doc = parseTextPage(ink, input.readOnly ? 'preview' : true)
    if (!input.readOnly && !sameBytes(ink, doc.serialize())) throw Error('This page did not round-trip.')
    const readOnly = doc.readOnly || hasUnresolvedLayer(doc)
    return {
        authorUuid, revision, doc, overlay: readOverlay(overlay),
        async commit(parent, ops, photo) {
            input.signal.throwIfAborted()
            if (readOnly) throw Error('This page is read-only.')
            if (writing || parent !== revision) throw Error('The Mac draft has changed.')
            if (photo || ops.some(op => op.type === 'insert-image')) throw Error(imageNotice)
            const inkOnly = !ops.some(op => op.type === 'edit-root-text')
            const next = parseTextPage(ink, inkOnly)
            const shapes = readOverlay(overlay)
            const before = JSON.stringify(shapes)
            const bindings = applyOps(next, shapes, ops, { authorUuid })
            const bytes = next.serialize()
            const saved = parseTextPage(bytes, inkOnly)
            if (!sameBytes(bytes, saved.serialize())) throw Error('The native page did not round-trip.')
            const after = JSON.stringify(shapes)
            const encoded = after === before ? overlay : new TextEncoder().encode(after)
            const checked = readOverlay(encoded)
            if (encoded !== overlay || !sameBytes(bytes, ink)) {
                writing = true
                try {
                    await input.save(bytes, encoded)
                    ink = bytes
                    overlay = encoded
                    revision = crypto.randomUUID()
                } finally {
                    writing = false
                }
            }
            return { revision, doc: saved, overlay: checked, ...bindings }
        },
    }
}

// Keep the original draft error visible through the controller's generic
// failure notification and through the end of a debounced shape gesture.
function draftStatus(input: PageInput) {
    let pending = false
    let writing = false
    let failure: { error: string } | undefined
    const status: NotebookPage['status'] = message => {
        if (input.signal.aborted) return
        if (typeof message === 'object' && message.error.includes('add this image')) {
            input.status({ error: imageNotice })
            return
        }
        if (typeof message === 'object') failure ??= message
        input.status(failure ?? (pending || writing ? 'saving' : message))
    }
    return {
        status,
        pendingShapes(value: boolean) {
            if (pending !== value) {
                pending = value
                status(pending ? 'saving' : 'saved')
            }
        },
        async save(ink: Uint8Array, overlay: Uint8Array) {
            writing = true
            failure = undefined
            status('saving')
            try {
                await input.save(ink, overlay)
            } catch (error) {
                failure = { error: error instanceof Error ? error.message : 'Could not save this Mac draft.' }
                status(failure)
                throw error
            } finally {
                writing = false
            }
            if (!pending) status('saved')
        },
    }
}

export async function openPage(input: PageInput): Promise<NotebookPage> {
    const { signal, content, page } = input
    signal.throwIfAborted()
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
        source = { docType: file.fileType, fileIndex: index < 0 ? null : index, pdfId: input.doc, zoom }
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
    const { save, status, pendingShapes } = draftStatus(input)
    let journal: PageJournal
    try {
        journal = draftJournal({ ...input, ink, save, readOnly: !!warning || !!input.readOnly })
    } catch {
        journal = draftJournal({ ...input, ink, save, readOnly: true })
        warning ??= 'This page has native records that Mac drafts can only display.'
    }
    if (warning) input.status({ error: warning })
    return {
        journal: { ...journal, source }, paper,
        preview: journal.doc.readOnly || hasUnresolvedLayer(journal.doc),
        current: () => !signal.aborted,
        async asset(name, request) {
            const active = request ? AbortSignal.any([request, signal]) : signal
            active.throwIfAborted()
            if (name === 'ink') return input.ink
            if (name === 'overlay') return input.overlay
            if (!valid_asset_filename(name)) throw Error('Invalid photo name.')
            const data = await input.asset(name, active)
            active.throwIfAborted()
            if (!data || !valid_image(name, data)) throw Error('Photo unavailable.')
            return data
        },
        status, pendingShapes,
    }
}

function blockImageImports(host: HTMLElement, page: NotebookPage, signal: AbortSignal) {
    const reject = (event: Event) => {
        event.preventDefault()
        event.stopImmediatePropagation()
        page.status({ error: imageNotice })
    }
    const options = { signal, capture: true }
    host.addEventListener('paste', event => {
        if (event.clipboardData?.files.length) reject(event)
    }, options)
    host.addEventListener('drop', event => {
        if (event.dataTransfer?.files.length) reject(event)
    }, options)
    host.addEventListener('click', event => {
        if (event.target instanceof Element && event.target.closest('[data-value="asset"], [data-testid$=".insert-media"]'))
            reject(event)
    }, options)
    host.addEventListener('keydown', event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'u') reject(event)
    }, options)
}

export async function mountPage(host: HTMLElement, input: PageInput) {
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, input.signal])
    let root: Root | undefined
    let controller: StudioController | null = null
    function dispose() {
        stop.abort()
        root?.unmount()
        root = undefined
    }
    try {
        signal.throwIfAborted()
        const [notebook, { TldrawApp }] = await Promise.all([
            openPage({ ...input, signal }), import('../src/lib/tldraw/TldrawApp'),
        ])
        signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
            const failed = (message: string) => {
                notebook.status({ error: message })
                reject(Error(message))
            }
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            notebook.ready = resolve
            root = createRoot(host, { onUncaughtError: () => failed('Could not display this page.') })
            root.render(<TldrawApp inline pageId={input.page} notebook={notebook} menuTarget={input.menuTarget}
                onController={next => { controller = next }} failed={failed} />)
        })
        signal.throwIfAborted()
        if (!notebook.preview) blockImageImports(host, notebook, signal)
        window.addEventListener('beforeunload', event => {
            if (controller?.hasUnsavedEdits) {
                event.preventDefault()
                event.returnValue = true
            }
        }, { signal })
        input.signal.addEventListener('abort', dispose, { once: true, signal: stop.signal })
        return {
            async flush() {
                signal.throwIfAborted()
                if (!controller) throw Error('The editor is not available.')
                controller.completeNavigationGesture()
                controller.blurForNavigation()
                try {
                    await controller.saveBeforeNavigation()
                } catch (error) {
                    controller.restoreNavigationFocus()
                    throw error
                }
                signal.throwIfAborted()
            },
            dispose,
        }
    } catch (error) {
        dispose()
        throw error
    }
}
