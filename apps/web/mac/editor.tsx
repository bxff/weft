import { createRoot, type Root } from 'react-dom/client'
import { RmDocument } from '@weft/rm-format'
import { penToBrush } from '@weft/rm-ink/pure'
import { hasUnresolvedLayer, type PageJournal } from '@weft/sync-engine'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { parseTextPage } from '../../../packages/sync-engine/src/page-text'
import { sameBytes } from '../../../packages/sync-engine/src/storage'
import { isPageOverlay } from '../../../packages/sync-engine/src/types'
import { desktop_photos_unchanged, valid_asset_filename, valid_image } from '../../../device/target/revisions/weft_revisions.js'
import type { NotebookPage, StudioController } from '../src/lib/tldraw/controller'
import { preparePage, ready, type PageInput, type Actions, type Sheet } from './page'

const text = new TextDecoder('utf-8', { fatal: true })
const imageNotice = 'Mac drafts can display existing photos. Adding or pasting a new image requires a separate photo file and isn’t supported.'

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
        async commit(parent, ops, photo, timing) {
            input.signal.throwIfAborted()
            if (readOnly) throw Error('This page is read-only.')
            if (writing || parent !== revision) throw Error('The Mac draft has changed.')
            if (photo || ops.some(op => op.type === 'insert-image')) throw Error(imageNotice)
            const inkOnly = !ops.some(op => op.type === 'edit-root-text')
            const next = parseTextPage(ink, inkOnly)
            const shapes = readOverlay(overlay)
            const before = JSON.stringify(shapes)
            timing?.end('readDraft')
            const bindings = applyOps(next, shapes, ops, { authorUuid })
            const bytes = next.serialize()
            timing?.end('applyChanges')
            if (!desktop_photos_unchanged(ink, bytes))
                throw Error('Existing photos are locked on this Mac. The drawing has not changed.')
            const saved = parseTextPage(bytes, inkOnly)
            if (!sameBytes(bytes, saved.serialize())) throw Error('The native page did not round-trip.')
            const after = JSON.stringify(shapes)
            const encoded = after === before ? overlay : new TextEncoder().encode(after)
            const checked = readOverlay(encoded)
            timing?.end('checkDraft')
            if (encoded !== overlay || !sameBytes(bytes, ink)) {
                writing = true
                try {
                    await input.save(bytes, encoded)
                    if (timing) timing.durable = true
                    ink = bytes
                    overlay = encoded
                    revision = crypto.randomUUID()
                } finally {
                    timing?.end('writeDraft')
                    writing = false
                }
            }
            return { revision, doc: saved, overlay: checked, ...bindings }
        },
    }
}

// Keep the original draft error visible through the controller's generic
// failure notification and through the end of a debounced shape gesture.
function draftStatus(input: Actions) {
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

export async function openPage(input: PageInput) {
    return notebookPage({ ...input, ...await preparePage(input) })
}

function notebookPage(input: Sheet & Actions): NotebookPage {
    const { signal, source, paper } = input
    const { save, status, pendingShapes } = draftStatus(input)
    let journal: PageJournal
    try {
        journal = draftJournal({ ...input, save })
    } catch {
        journal = draftJournal({ ...input, save, readOnly: true })
        if (!input.readOnly) input.status({ error: 'This page has native records that Mac drafts can only display.' })
    }
    return {
        journal: { ...journal, source }, paper, lockNativePhotos: true, requireFullPreview: true,
        initialFocus: input.focus,
        preview: journal.doc.readOnly || hasUnresolvedLayer(journal.doc),
        current: () => !signal.aborted,
        async asset(name, request) {
            const active = request ? AbortSignal.any([request, signal]) : signal
            active.throwIfAborted()
            if (name === 'ink') return input.legacy ?? input.ink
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

// Reject definite overflow before mounting SDK controls or constructing
// thousands of draw records. Count a lower bound. An attached projection
// replaces its native marks, a detached one displays both. Highlights,
// groups and the native text column still face the exact admission checks.
function checkCapacity({ doc, overlay }: PageJournal, limit: number) {
    if (doc.blocks.length + overlay.shapes.length <= limit) return
    let count = 0
    for (const shape of overlay.shapes) {
        if (shape.kind !== 'group') count++
        if (shape.state === 'live') for (const part of shape.rendered) count -= part.items.length
    }
    for (const [, mark] of doc.tree().walk()) {
        if (mark.kind === 'image' || mark.kind === 'line' && mark.points.length && penToBrush(mark.tool)) count++
    }
    if (count > limit) throw Error('This drawing has too many marks to display the full page. Download the drawing or reopen it in reMarkable.')
}

export async function mountCanvas(host: HTMLElement, input: Sheet & Actions) {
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
        const [{ TldrawApp }, { weftRendererOptions }] = await Promise.all([
            import('../src/lib/tldraw/TldrawApp'), import('../src/lib/tldraw/renderer-options'), ready(),
        ])
        const notebook = notebookPage({ ...input, signal })
        signal.throwIfAborted()
        checkCapacity(notebook.journal, weftRendererOptions.options.maxShapesPerPage)
        await new Promise<void>((resolve, reject) => {
            const failed = () => {
                const message = 'Weft couldn’t display the full page. Your drawing is unchanged. Refresh to try again.'
                notebook.status({ error: message })
                reject(Error(message))
            }
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            notebook.ready = resolve
            root = createRoot(host, { onUncaughtError: failed })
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
            readOnly: !!(input.readOnly || notebook.preview),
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
