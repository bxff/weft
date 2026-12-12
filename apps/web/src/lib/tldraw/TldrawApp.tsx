/**
 * The React island: tldraw canvas + studio controller + page chrome
 * (border, reMarkable template underlay, PDF underlay, sync status).
 */

import { PaperProInk } from './PaperProInk'

import type { LabelDraftState } from './label-drafts'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { createPortal } from 'react-dom'
import { Cloud, CloudAlert, CloudCheck, CloudOff, Eye, EyeOff } from 'lucide-react'
import { env } from '$env/dynamic/public'
import { editorAssets } from './editor-assets'
import { registerNotebookWorker } from '../notebook-offline'
import {
    ArrowDownToolbarItem,
    ArrowLeftToolbarItem,
    ArrowRightToolbarItem,
    ArrowToolbarItem,
    ArrowUpToolbarItem,
    AssetToolbarItem,
    CheckBoxToolbarItem,
    CloudToolbarItem,
    DefaultKeyboardShortcutsDialog,
    DefaultKeyboardShortcutsDialogContent,
    DefaultMainMenuContent,
    DefaultToolbar,
    DiamondToolbarItem,
    DrawToolbarItem,
    EllipseToolbarItem,
    EraserToolbarItem,
    HandToolbarItem,
    HeartToolbarItem,
    HexagonToolbarItem,
    HighlightToolbarItem,
    LaserToolbarItem,
    LineToolbarItem,
    OvalToolbarItem,
    RectangleToolbarItem,
    RhombusToolbarItem,
    SelectToolbarItem,
    renderHtmlFromRichText,
    StarToolbarItem,
    TextToolbarItem,
    Tldraw,
    TldrawUiButton,
    TldrawUiButtonIcon,
    TldrawUiButtonLabel,
    TldrawUiDropdownMenuContent,
    TldrawUiDropdownMenuRoot,
    TldrawUiDropdownMenuTrigger,
    TldrawUiMenuContextProvider,
    TldrawUiMenuGroup,
    TldrawUiMenuItem,
    TldrawUiMenuToolItem,
    TldrawUiMenuSubmenu,
    TldrawUiTooltip,
    TrapezoidToolbarItem,
    TriangleToolbarItem,
    XBoxToolbarItem,
    useEditor,
    useValue,
    type TLShapeId,
    type Editor,
    type TLUiKeyboardShortcutsDialogProps,
    type TLUiOverrides,
} from 'tldraw'

const controllers = new WeakMap<Editor, StudioController>()

function beginDeviceTextEdit(editor: Editor, selectTool: boolean): void {
    const api = controllers.get(editor)
    if (api && !api.canEditDeviceText) return
    const begin = () => {
        if (selectTool) editor.setCurrentTool('select')
        editor.setEditingShape('shape:device-text' as never)
    }
    if (editor.getShape('shape:device-text' as never)) {
        begin()
        return
    }
    if (!api) return
    void api.editRootText({ create: {} }).then(() => {
        if (controllers.get(editor) === api) begin()
    }).catch(() => {})
}

// Only tools whose shapes reach the tablet are offered; anything else would
// produce web-only content that looks saved but never syncs. Laser stays
// (ephemeral); eraser stays (operates on syncable shapes).
const uiOverrides: TLUiOverrides = {
    tools(editor, tools) {
        // frames and notes are not ink, so nothing faithful projects to RM.
        delete tools.frame
        delete tools.note
        // device text: the page's typed-text column, as a toolbar button.
        tools['device-text'] = {
            id: 'device-text',
            label: 'reMarkable text',
            icon: 'text-align-left',
            kbd: 'shift+t',
            readonlyOk: false,
            onSelect: () => beginDeviceTextEdit(editor, true),
        }
        return tools
    },
    actions(editor, actions) {
        // embeds can never exist on e-ink.
        delete actions['insert-embed']
        // device text: create the typed-text column if absent, then edit it.
        actions['insert-device-text'] = {
            id: 'insert-device-text',
            label: 'Edit reMarkable text',
            readonlyOk: false,
            onSelect: () => beginDeviceTextEdit(editor, false),
        }
        return actions
    },
}

// Only image types RM and the asset upload path support; other formats and
// video/embeds won't sync. Gate the picker/paste/drop at the editor level.
const ACCEPTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg']
const NO_VIDEO: string[] = []
import { PAPER_PRO_SCREEN_WIDTH, StudioController, pdfSourcePageIndex, type DeviceTextConflict, type NotebookPage, type NotebookReplica, type PageGeometry, type PageMeta } from './controller'
import { setDeviceTextCommit } from './DeviceTextShapeUtil'
import { DeviceRichTextToolbar } from './DeviceTextToolbar'
import { pageWidthCamera, restorePageCamera } from './page-camera'
import { weftRendererOptions } from './renderer-options'
import { useInteracting } from './use-interacting'
import { transport, guardedPageTransport, clientId, authorUuid } from '../transport'
import { guardedPageScope } from '../auth'
import { apiBase } from '../settings'
import { authHeaders } from '../authedAsset'
import { libraryCacheScope } from '../library-cache'
import { idb } from '../idb'
import { openSource, SMALL_MAX, type SourceHandle } from '../sourceFile'
import type { PdfPreview } from '../pdf-preview'
import type { PageTemplateSource } from '../page-template'
import { HistoryPanel } from './HistoryPanel'
import { NotebookPanel, useNotebookPanel } from './NotebookPanel'
import { RelaySnapshotRecovery } from './RelaySnapshotRecovery'
import { announceDockOpen, watchDock } from './dock'
import { panelProse } from './panel-styles'
import { TemplatePanel } from './TemplatePanel'
import { renderTemplateSvg, RM_SCALE } from '@weft/rm-ink'
import type { TextParagraph } from '@weft/rm-format'

/** weft terminal font — JetBrains Mono everywhere in app chrome. */
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, monospace"

/**
 * Opened-PDF cache keyed by (doc, revision). Keeping the PDFDocumentProxy
 * alive makes page N+1 just getPage()+render() instead of re-parsing the
 * whole file. Bounded; evicted proxies are destroyed. On failure the caller
 * evicts and re-opens once so the cache never wedges a doc permanently.
 */
type PdfProxy = import('pdfjs-dist').PDFDocumentProxy
type OpenPdf = {
    document: Promise<PdfProxy>
    failed?: Promise<never>
    stop(): void
    fillOfflineCache?: (signal: AbortSignal) => void
}
const pdfDocCache = new Map<string, OpenPdf>()
const PDF_DOC_CACHE_MAX = 2

function openPartialPdf(
    pdfjs: typeof import('pdfjs-dist'),
    source: Extract<SourceHandle, { kind: 'partial' }>,
    lifetime?: AbortSignal,
): OpenPdf {
    const abort = new AbortController()
    const failure = Promise.withResolvers<never>()
    void failure.promise.catch(() => {})
    const range = new pdfjs.PDFDataRangeTransport(source.size, source.initialData, true)
    let closed = false
    const stop = () => {
        if (closed) return
        closed = true
        lifetime?.removeEventListener('abort', stop)
        abort.abort()
        void task.destroy().catch(() => {})
    }
    range.requestDataRange = (begin, end) => {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)])
        void source.readRange(begin, end, signal).then(bytes => {
            if (!abort.signal.aborted) range.onDataRange(begin, bytes)
        }).catch(error => {
            if (abort.signal.aborted) return
            failure.reject(error)
            stop()
        })
    }
    range.abort = () => abort.abort()
    const task = pdfjs.getDocument({
        range, disableAutoFetch: true, disableStream: true, rangeChunkSize: source.initialData.byteLength,
    })
    lifetime?.addEventListener('abort', stop, { once: true })
    return { document: task.promise, failed: failure.promise, stop, fillOfflineCache: source.fillOfflineCache }
}

function getCachedPdf(key: string, open: () => OpenPdf): OpenPdf {
    const hit = pdfDocCache.get(key)
    if (hit) {
        pdfDocCache.delete(key)
        pdfDocCache.set(key, hit) // bump LRU recency
        return hit
    }
    const pdf = open()
    pdfDocCache.set(key, pdf)
    // a rejected open must not poison the cache: drop it (if still ours).
    const evict = () => evictCachedPdfIf(key, pdf)
    void pdf.document.catch(evict)
    void pdf.failed?.catch(evict)
    while (pdfDocCache.size > PDF_DOC_CACHE_MAX) {
        const oldest = pdfDocCache.keys().next().value as string
        evictCachedPdfIf(oldest, pdfDocCache.get(oldest)!)
    }
    return pdf
}

/**
 * Evict a doc only if the cache still holds the exact handle the caller used
 * (identity, not key), so a page's failure-retry cannot destroy a proxy a
 * concurrent page already re-opened at the same key.
 */
function evictCachedPdfIf(key: string, pdf: OpenPdf): void {
    if (pdfDocCache.get(key) !== pdf) return
    pdfDocCache.delete(key)
    pdf.stop()
}

function sameRect(a: PageGeometry, b: PageGeometry): boolean {
    return (
        Math.abs(a.x - b.x) < 1 &&
        Math.abs(a.y - b.y) < 1 &&
        Math.abs(a.w - b.w) < 1 &&
        Math.abs(a.h - b.h) < 1
    )
}

/** The default toolbar, recomposed so device-text sits in the always-visible
 *  row (capped at 8 items) next to the overlay text tool instead of
 *  overflowing into the "more" menu. */
function WeftToolbar() {
    return (
        <DefaultToolbar>
            {/* first 8 stay in the visible row; geo shapes overflow into the
                "more" popover. Every item here projects to RM ink. */}
            <SelectToolbarItem />
            <HandToolbarItem />
            <DrawToolbarItem />
            <HighlightToolbarItem />
            <EraserToolbarItem />
            <ArrowToolbarItem />
            <TextToolbarItem />
            <TldrawUiMenuToolItem toolId="device-text" />
            <AssetToolbarItem />
            <LineToolbarItem />
            <RectangleToolbarItem />
            <EllipseToolbarItem />
            <TriangleToolbarItem />
            <DiamondToolbarItem />
            <StarToolbarItem />
            <HexagonToolbarItem />
            <RhombusToolbarItem />
            <TrapezoidToolbarItem />
            <OvalToolbarItem />
            <CloudToolbarItem />
            <HeartToolbarItem />
            <XBoxToolbarItem />
            <CheckBoxToolbarItem />
            <ArrowRightToolbarItem />
            <ArrowLeftToolbarItem />
            <ArrowUpToolbarItem />
            <ArrowDownToolbarItem />
            <LaserToolbarItem />
        </DefaultToolbar>
    )
}

function WeftKeyboardShortcutsDialog(props: TLUiKeyboardShortcutsDialogProps) {
    return (
        <DefaultKeyboardShortcutsDialog {...props}>
            <DefaultKeyboardShortcutsDialogContent />
            <TldrawUiMenuGroup id="weft-shortcuts" label="Weft">
                <TldrawUiMenuToolItem toolId="device-text" />
            </TldrawUiMenuGroup>
        </DefaultKeyboardShortcutsDialog>
    )
}

/** Trigger a browser download of `bytes` as `filename`. */
function downloadBytes(bytes: Uint8Array, filename: string, mime: string): void {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }))
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    // revoke after the click has had a tick to start the download
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** The default main menu plus a "Download .rm" item: the native reMarkable v6
 *  page file, alongside tldraw's PNG/SVG/JSON exports. */
function weftMainMenu(controller: StudioController, pageId: string, target?: HTMLElement) {
    return function WeftMainMenu() {
        const editor = useEditor()
        const compact = useValue('compact notebook menu', () => editor.getViewportScreenBounds().w <= 460, [editor])
        if (!target) return null
        const notebookActions = (
            <>
                <TldrawUiMenuItem id="fit-notebook-width" label="Fit page width" readonlyOk
                    onSelect={() => {
                        editor.setCamera(pageWidthCamera(editor, controller.getPageGeometry()), { immediate: true })
                    }} />
                {([['layers', 'Layers'], ['history', 'Page history'], ['template', 'Page templates']] as const)
                    .map(([id, label]) => (
                        <TldrawUiMenuItem key={id} id={id} label={label} readonlyOk
                            onSelect={() => announceDockOpen(id)} />
                    ))}
            </>
        )
        return createPortal(
            <TldrawUiDropdownMenuRoot id="weft-editor-menu">
                <TldrawUiDropdownMenuTrigger>
                    <TldrawUiButton type="icon" title="Editor menu" tooltip="Editor menu" data-testid="main-menu.button">
                        <TldrawUiButtonIcon icon="dots-vertical" small />
                    </TldrawUiButton>
                </TldrawUiDropdownMenuTrigger>
                <TldrawUiDropdownMenuContent side="bottom" align="start" alignOffset={0} sideOffset={4}>
                    <TldrawUiMenuContextProvider type="menu" sourceId="main-menu">
                        <TldrawUiMenuGroup id="weft-document">
                            <TldrawUiMenuSubmenu id="weft-file" label="File">
                                <TldrawUiMenuItem
                                    id="export-rm"
                                    label="Download .rm (reMarkable)"
                                    icon="share-1"
                                    readonlyOk
                                    onSelect={() => {
                                        const bytes = controller.exportRmBytes()
                                        if (bytes) downloadBytes(bytes, `${pageId}.rm`, 'application/octet-stream')
                                    }}
                                />
                            </TldrawUiMenuSubmenu>
                            {!compact && (
                                <TldrawUiMenuSubmenu id="weft-notebook" label="Notebook">
                                    {notebookActions}
                                    <TldrawUiMenuItem id="sync" label="Sync status" readonlyOk
                                        onSelect={() => announceDockOpen('sync')} />
                                </TldrawUiMenuSubmenu>
                            )}
                        </TldrawUiMenuGroup>
                        {compact && <TldrawUiMenuGroup id="weft-notebook">{notebookActions}</TldrawUiMenuGroup>}
                        <DefaultMainMenuContent />
                    </TldrawUiMenuContextProvider>
                </TldrawUiDropdownMenuContent>
            </TldrawUiDropdownMenuRoot>, target,
        )
    }
}

/** The tablet's visible width inside its wider writable page. */
function TabletWidthGuides({ geo }: { geo: PageGeometry }) {
    const editor = useEditor()
    const interacting = useInteracting()
    // clamp the guide's y-span to the visible viewport (intersected with the
    // page): geo.h can be tens of thousands of px, and a border that tall is
    // re-rasterized every zoom frame.
    const { vp, zoom } = useValue('tablet guide viewport', () => ({
        vp: editor.getViewportPageBounds(),
        zoom: editor.getZoomLevel(),
    }), [editor])
    // visible-width guide only applies to centered Paper Pro pages (legacy
    // uncentered pages span 0..1404).
    if (!interacting || !geo.centered) return null
    const half = PAPER_PRO_SCREEN_WIDTH * RM_SCALE / 2
    // The native guide is two screen pixels wide, with four on and eight off.
    const width = 2 / zoom
    const top = Math.max(geo.y, vp.y)
    const height = Math.max(0, Math.min(geo.y + geo.h, vp.y + vp.h) - top)
    if (height <= 0) return null
    return (
        <>
            {[-half, half].map((x) => (
                <div
                    key={x}
                    data-testid="tablet-width-guide"
                    style={{
                        position: 'absolute',
                        left: x - width / 2,
                        top,
                        width,
                        height,
                        background: `repeating-linear-gradient(to bottom, #000 0 ${4 / zoom}px, transparent ${4 / zoom}px ${12 / zoom}px)`,
                        pointerEvents: 'none',
                    }}
                />
            ))}
        </>
    )
}

function usePageTemplate(loadTemplate: PageTemplateSource, name: string | null | undefined) {
    const templateSelection = useMemo(() => ({ name, loadTemplate }), [name, loadTemplate])
    const [template, setTemplate] = useState<{
        selection: typeof templateSelection
        ready: ReturnType<PageTemplateSource>['ready']
    } | null>(null)

    useLayoutEffect(() => {
        const { name } = templateSelection
        if (!name || name === 'Blank') return
        const read = loadTemplate(name)
        let active = true
        const adopt = () => {
            if (active && read.ready()) setTemplate({ selection: templateSelection, ready: read.ready })
        }
        if (read.ready()) adopt()
        else void read.promise.then(adopt)
        return () => {
            active = false
            read.release()
        }
    }, [loadTemplate, templateSelection])

    return template?.selection === templateSelection ? template.ready() : null
}

/** Template + PDF underlay + page outline, all in page space. */
function PageChrome({
    geo,
    meta,
    docId,
    onPdfSize,
    firstPreview,
    pdfPreview,
    loadTemplate,
    templatePreview,
}: {
    geo: PageGeometry
    meta: PageMeta
    docId: string
    onPdfSize?: (w: number, h: number) => void
    firstPreview?: PdfPreview | null
    pdfPreview?: Promise<PdfPreview | null>
    loadTemplate: PageTemplateSource
    templatePreview: string | null
}) {
    const pdfIndex = pdfSourcePageIndex(meta)
    const pdfSource = useMemo(() => ({ docId, docType: meta.docType, index: pdfIndex }),
        [docId, meta.docType, pdfIndex])
    const [pdfImage, setPdfImage] = useState<{ source: typeof pdfSource; data: string } | null>(null)
    const initialPdf = firstPreview?.docId === docId && firstPreview.index === pdfIndex && firstPreview.isCurrent()
        ? firstPreview.data : null
    const visiblePdf = pdfImage?.source === pdfSource ? pdfImage.data : initialPdf
    // A tablet-only source has no usable PDF body on the relay yet.
    const [coldSource, setColdSource] = useState<typeof pdfSource | null>(null)
    const [loadedPdf, setLoadedPdf] = useState<typeof pdfSource | null>(null)
    const [failedPdf, setFailedPdf] = useState<typeof pdfSource | null>(null)
    const committedTemplate = usePageTemplate(loadTemplate, meta.template)
    const previewTemplate = usePageTemplate(loadTemplate, templatePreview)
    const background = templatePreview === 'Blank' ? null : previewTemplate ?? committedTemplate
    const backgroundName = previewTemplate ? templatePreview : meta.template

    // Use the same template bytes as the sheet grows. Keep offsets anchored
    // in the native design space while filling the new geometry.
    const templateSrc = useMemo(() => {
        if (!background) return null
        if ('url' in background) return background.url
        const pageWInk = Math.round(geo.w / RM_SCALE)
        const fillHeight = Math.ceil(geo.h / RM_SCALE)
        const [portraitWidth, portraitHeight] = geo.templateSize
        const landscape = background.dsl.orientation === 'landscape'
        const width = landscape ? portraitHeight : portraitWidth
        const height = landscape ? portraitWidth : portraitHeight
        const svg = renderTemplateSvg(background.dsl, {
            width,
            height,
            fillHeight,
            viewportX: (width - pageWInk) / 2,
            viewportWidth: pageWInk,
            // renderer gaps must be VISIBLE in dev — 16/65 device templates once
            // rendered blank without a whisper
            onSkip: import.meta.env.DEV
                ? (what, err) => console.warn(`template "${backgroundName}" skipped ${what}:`, err)
                : undefined,
        })
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    }, [background, backgroundName, geo.h, geo.w, geo.templateSize])

    useEffect(() => {
        // EPUBs ride the same path: once opened on-device, xochitl writes the
        // converted <doc>.pdf next to the .epub (annotations anchor to that
        // pagination) and /file serves it with PDF preference. An epub that
        // was never opened has no conversion yet -> pdf.js throws -> no
        // underlay until the device generates it.
        const { docId, index: pdfIndex } = pdfSource
        if (pdfIndex === null) return
        let cancelled = false
        const lifetime = new AbortController()
        setPdfImage(null)
        setColdSource(null)
        setFailedPdf(null)
        let retry: ReturnType<typeof setTimeout> | undefined
        let delay = 5000
        let failures = 0
        let waitingFor: (() => boolean) | undefined
        const load = async (allowPartial = true, retryRange = true) => {
            let retrying = false
            let retryPartial: (() => boolean | undefined) | undefined
            let closePartial: (() => void) | undefined
            let cancelReadAhead: (() => void) | undefined
            try {
                if (allowPartial && pdfPreview) {
                    const preview = await pdfPreview
                    if (cancelled) return
                    if (preview?.docId === docId && preview.index === pdfIndex && preview.isCurrent()) {
                        onPdfSize?.(preview.w, preview.h)
                        setPdfImage({ source: pdfSource, data: preview.data })
                        preview.fillOfflineCache(lifetime.signal)
                        return
                    }
                }
                // Resolve the source FIRST (revalidating cache access, sourceFile.ts):
                // small files come back as whole bytes (cached, offline-capable);
                // the giant class Range-streams; a tablet-only source is 'cold'.
                // Running this before the rendered-image cache is what makes a
                // re-imported PDF (new etag) refresh and a cold doc show the
                // banner instead of a stale underlay.
                let runtime: Promise<[
                    typeof import('pdfjs-dist'),
                    typeof import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
                ]> | undefined
                const loadRuntime = () => runtime ??= Promise.all([
                    import('pdfjs-dist'),
                    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
                ])
                const pinnedKey = (scope: string, etag: string) => `${scope}/${docId}/${etag}/pinned`
                const source = await openSource(docId, () => {
                    if (!cancelled) void loadRuntime().catch(() => {})
                }, {
                    preferRanges: allowPartial,
                    hasLargePdfReader: (scope, etag) => pdfDocCache.has(pinnedKey(scope, etag)),
                    signal: lifetime.signal,
                })
                if (cancelled) return
                if (source.kind === 'error') {
                    if (source.retryable && failures < 2) {
                        const relay = apiBase()
                        const scope = libraryCacheScope()
                        retrying = true
                        retry = setTimeout(() => {
                            if (!cancelled && apiBase() === relay && libraryCacheScope() === scope) {
                                void load(allowPartial, retryRange)
                            }
                        }, 750 * 2 ** failures++)
                        return
                    }
                    throw new Error(source.detail)
                }
                failures = 0
                const { scope, isCurrent } = source
                const active = () => !cancelled && isCurrent()
                if (!active()) return
                if (source.kind === 'cold') {
                    waitingFor = isCurrent
                    setColdSource(pdfSource)
                    setPdfImage(null)
                    return
                }
                if (source.kind === 'preview') return
                if (source.kind === 'partial') {
                    cancelReadAhead = source.cancelReadAhead
                }

                // rendered-page cache keyed by the source ETAG (revision), so a
                // re-import never shows the old page image. Falls back to a
                // revision-less key only when the etag is unknown (offline).
                // Stored in IndexedDB (hundreds of MB), NOT localStorage (~5 MB):
                // a full-page JPEG is ~200-400 KB, so a multi-page PDF (e.g. a
                // Quran) used to blow the localStorage quota and evict EVERY
                // cached page, so revisiting any page re-ran pdf.js from scratch
                // (the "second time is still slow" report). IndexedDB holds them
                // all, so a revisit is an instant cache read.
                const rev = source.etag || 'norev'
                const largePartial = source.kind === 'partial' && source.size > SMALL_MAX
                const docKey = scope
                    ? (largePartial ? pinnedKey(scope, rev) : `${scope}/${docId}/${rev}`)
                    : crypto.randomUUID()
                let fillOfflineCache = source.kind === 'partial' ? source.fillOfflineCache : undefined
                const stalePrefix = `pdfimg4/${scope}/${docId}/${pdfIndex}/`
                const cacheKey = `${stalePrefix}${rev}`
                const cached = scope ? await idb.get(cacheKey) : null
                if (!active()) return
                if (cached) {
                    const entry = JSON.parse(new TextDecoder().decode(cached)) as {
                        data: string
                        w: number
                        h: number
                    }
                    onPdfSize?.(entry.w, entry.h)
                    waitingFor = undefined
                    setColdSource(null)
                    setPdfImage({ source: pdfSource, data: entry.data })
                    const fill = pdfDocCache.get(docKey)?.fillOfflineCache ?? fillOfflineCache
                    fill?.(lifetime.signal)
                    return
                }
                const [pdfjs, worker] = await loadRuntime()
                if (!active()) return
                pdfjs.GlobalWorkerOptions.workerSrc = worker.default
                // reuse the opened document across pages; on a failure (stale
                // range header, torn-down worker) drop THIS proxy (by identity,
                // so a concurrent page's re-open isn't clobbered) and re-open ONCE.
                let page
                let rangeFailure: Promise<never> | undefined
                if (source.kind === 'partial') {
                    if (largePartial && pdfDocCache.has(docKey)) source.cancelReadAhead()
                    const partial = largePartial
                        ? getCachedPdf(docKey, () => openPartialPdf(pdfjs, source))
                        : openPartialPdf(pdfjs, source, lifetime.signal)
                    fillOfflineCache = partial.fillOfflineCache
                    if (!largePartial) closePartial = partial.stop
                    retryPartial = () => {
                        if (!active()) return
                        if (largePartial) evictCachedPdfIf(docKey, partial)
                        if (!retryRange) return
                        return largePartial
                    }
                    rangeFailure = partial.failed
                    const getPage = partial.document.then(doc => doc.getPage(pdfIndex + 1))
                    page = await (rangeFailure ? Promise.race([getPage, rangeFailure]) : getPage)
                } else {
                    const openDoc = () => {
                        const document = (async () =>
                            source.kind === 'data'
                                ? pdfjs.getDocument({ data: source.data }).promise
                                : pdfjs.getDocument({
                                      url: source.url,
                                      // Refresh the bearer each time the proxy is opened.
                                      httpHeaders: await source.getHeaders(),
                                      disableAutoFetch: true,
                                      rangeChunkSize: 262144,
                                  }).promise)()
                        return { document, stop: () => void document.then(pdf => pdf.loadingTask.destroy()).catch(() => {}) }
                    }
                    const proxy = getCachedPdf(docKey, openDoc)
                    try {
                        page = await proxy.document.then(doc => doc.getPage(pdfIndex + 1))
                    } catch {
                        evictCachedPdfIf(docKey, proxy)
                        if (!active()) return
                        page = await getCachedPdf(docKey, openDoc).document.then(doc => doc.getPage(pdfIndex + 1))
                    }
                }
                if (!active()) return
                const vp1 = page.getViewport({ scale: 1 })
                onPdfSize?.(vp1.width, vp1.height)
                const viewport = page.getViewport({ scale: 2 })
                const canvas = document.createElement('canvas')
                canvas.width = viewport.width
                canvas.height = viewport.height
                const paint = page.render({
                    canvasContext: canvas.getContext('2d')!,
                    viewport,
                    canvas,
                } as never)
                const cancelPaint = () => paint.cancel()
                lifetime.signal.addEventListener('abort', cancelPaint, { once: true })
                try {
                    await (rangeFailure ? Promise.race([paint.promise, rangeFailure]) : paint.promise)
                } finally {
                    lifetime.signal.removeEventListener('abort', cancelPaint)
                }
                if (!active()) return
                const data = canvas.toDataURL('image/jpeg', 0.85)
                waitingFor = undefined
                setColdSource(null)
                setPdfImage({ source: pdfSource, data })
                fillOfflineCache?.(lifetime.signal)
                if (!scope) return
                try {
                    // drop any older-revision image for this page before caching
                    // the new one (one live entry per (doc, page) revision)
                    for (const k of await idb.keys(stalePrefix)) {
                        if (k !== cacheKey) await idb.delete(k)
                    }
                    await idb.set(
                        cacheKey,
                        new TextEncoder().encode(JSON.stringify({ data, w: vp1.width, h: vp1.height })),
                    )
                } catch (e) {
                    console.warn('pdf image cache write failed:', e)
                }
            } catch (e) {
                const preferRanges = retryPartial?.()
                if (preferRanges !== undefined) {
                    // Revalidate the source before reopening a failed range reader.
                    closePartial?.()
                    cancelReadAhead?.()
                    retrying = true
                    await load(preferRanges, false)
                    return
                }
                if (!cancelled) {
                    setFailedPdf(pdfSource)
                    console.warn('pdf underlay failed:', e)
                }
            } finally {
                closePartial?.()
                cancelReadAhead?.()
                if (!retrying && waitingFor?.() && !cancelled) scheduleRetry()
            }
        }
        // Source uploads do not broadcast an event. Probe only while this
        // same account is still waiting in a visible, connected editor.
        const scheduleRetry = () => {
            retry = setTimeout(() => {
                if (cancelled || !waitingFor?.()) return
                if (document.hidden || !navigator.onLine) scheduleRetry()
                else void load()
            }, delay)
            delay = Math.min(60_000, delay * 2)
        }
        void load()
        return () => {
            cancelled = true
            lifetime.abort()
            clearTimeout(retry)
        }
    }, [pdfSource, onPdfSize, pdfPreview])

    const pdfNotice = pdfIndex === null ? null
        : coldSource === pdfSource ? 'Open this document on your connected tablet. The PDF will appear here when its source finishes syncing.'
        : failedPdf === pdfSource ? 'Could not display this PDF page.'
        : !visiblePdf || loadedPdf !== pdfSource ? 'Loading PDF page…'
        : null

    return (
        <>
            {/* The sheet: solid edges; the bottom sits close to the last ink
                (owner: an edge-less page read as broken) and moves down as
                the page grows. */}
            <div
                data-testid="editor-page-border"
                className="wf-editor-paper"
                style={{
                    position: 'absolute',
                    left: geo.x,
                    top: geo.y,
                    width: geo.w,
                    height: geo.h,
                    pointerEvents: 'none',
                }}
            />
            {templateSrc && (
                <img
                    src={templateSrc}
                    alt=""
                    data-testid="template-underlay"
                    draggable={false}
                    style={{
                        position: 'absolute',
                        left: geo.x,
                        top: geo.y,
                        width: geo.w,
                        height: geo.h,
                        maxWidth: 'none',
                        opacity: 0.9,
                        pointerEvents: 'none',
                    }}
                />
            )}
            {visiblePdf && (
                <img
                    src={visiblePdf}
                    alt=""
                    data-testid="pdf-underlay"
                    draggable={false}
                    onLoad={() => {
                        setLoadedPdf(pdfSource)
                        setFailedPdf(null)
                    }}
                    onError={() => setFailedPdf(pdfSource)}
                    style={{
                        position: 'absolute',
                        left: geo.x,
                        top: geo.y,
                        width: geo.w,
                        maxWidth: 'none',
                        pointerEvents: 'none',
                    }}
                />
            )}
            {pdfNotice && (
                <div
                    role="status"
                    data-testid={coldSource === pdfSource ? 'cold-source-banner' : 'pdf-page-status'}
                    style={{
                        position: 'absolute',
                        left: geo.x,
                        top: geo.y,
                        width: geo.w,
                        display: 'flex',
                        justifyContent: 'center',
                        pointerEvents: 'none',
                    }}
                >
                    <div
                        style={{
                            marginTop: 24,
                            padding: '8px 14px',
                            borderRadius: 6,
                            border: '1px solid #d9d4c5',
                            background: '#faf8f2',
                            color: '#6b6656',
                            fontSize: 13,
                            maxWidth: '80%',
                            textAlign: 'center',
                        }}
                    >
                        {pdfNotice}
                    </div>
                </div>
            )}
        </>
    )
}

const CanvasPageContext = createContext<React.ComponentProps<typeof PageChrome> | null>(null)
const InkControllerContext = createContext<StudioController | null>(null)

function CanvasPageChrome() {
    const page = useContext(CanvasPageContext)
    const controller = useContext(InkControllerContext)
    const blank = !!page && !!controller?.hasBlankInkPage(page.meta)
    return <>
        {page && <PageChrome {...page} />}
        {controller && (!page || blank) && (!page?.templatePreview || page.templatePreview === 'Blank') &&
            <PaperProInk controller={controller} confirmedBlank={blank} />}
        {page && <TabletWidthGuides geo={page.geo} />}
    </>
}

/** Layer list: visibility eyes + active-layer selection + add. */
function LayersPanel({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    const [, setOpen] = useNotebookPanel('layers')
    const [layers, setLayers] = useState<ReturnType<StudioController['listLayers']>>([])
    const refresh = useCallback(() => {
        try {
            setLayers(controller.listLayers())
        } catch {
            // session not ready yet
        }
    }, [controller])
    useEffect(() => {
        controller.onLayersChanged = refresh
        const t = setInterval(refresh, 3000) // tablet-side layer changes
        refresh()
        // the session finishes bootstrapping shortly after mount: retry fast
        // so the list doesn't appear seconds late (owner-reported)
        const retries = [200, 600, 1200].map((ms) => setTimeout(refresh, ms))
        return () => {
            controller.onLayersChanged = null
            clearInterval(t)
            for (const r of retries) clearTimeout(r)
        }
    }, [controller, refresh])

    return (
        <NotebookPanel id="layers" title="Layers">
            <div className="tlui-menu__group tlui-scrollable wf-layer-list">
                {layers.length === 0 && <div className="wf-dock-message" role="status">Loading layers…</div>}
                {[...layers].reverse().map((layer) => (
                    <div key={layer.key} className="wf-layer-row" data-active={layer.active}>
                        <TldrawUiButton type="menu" aria-pressed={layer.active} data-testid={`layer-row-${layer.label}`}
                            onClick={() => {
                                controller.setActiveLayer(layer.ref)
                                setOpen(false)
                                editor.focus()
                            }}>
                            <TldrawUiButtonIcon icon={layer.active ? 'check' : 'none'} small />
                            <TldrawUiButtonLabel>{layer.label}</TldrawUiButtonLabel>
                        </TldrawUiButton>
                        <TldrawUiButton type="icon" data-testid={`layer-eye-${layer.label}`}
                            aria-label={`${layer.visible ? 'Hide' : 'Show'} ${layer.label}`}
                            tooltip={`${layer.visible ? 'Hide' : 'Show'} ${layer.label}`}
                            onClick={() => void controller.setLayerVisible(layer.ref, !layer.visible).catch(() => {})}>
                            {layer.visible ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
                        </TldrawUiButton>
                    </div>
                ))}
            </div>
            <div className="tlui-menu__group">
                <TldrawUiButton type="menu" data-testid="layer-add" disabled={layers.length === 0}
                    onClick={() => void controller.createLayer(`Layer ${layers.length + 1}`).catch(() => {})}>
                    <TldrawUiButtonLabel>New layer</TldrawUiButtonLabel>
                    <TldrawUiButtonIcon icon="plus" small />
                </TldrawUiButton>
            </div>
        </NotebookPanel>
    )
}

function DetachedActions({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    // ANY detached shape on the page surfaces the bar — not just a selected
    // one. The surviving tablet ink renders on top of the ghost, so a click
    // usually selects loose ink, and a selection-gated bar becomes unreachable
    // exactly when it is needed.
    const detachedIds = useValue(
        'detached-on-page',
        () =>
            editor
                .getCurrentPageShapes()
                .filter((s) => (s.meta as { detached?: boolean })?.detached)
                .map((s) => s.id as string),
        [editor],
    )
    if (detachedIds.length === 0) return null
    return (
        <div
            style={{
                position: 'fixed',
                bottom: 64,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 9999,
                // the InFrontOfTheCanvas wrapper is pointer-events:none;
                // without opting back in the buttons are visible but every
                // click falls through to the canvas
                pointerEvents: 'all',
                display: 'flex',
                gap: 10,
                alignItems: 'center',
                padding: '8px 14px',
                borderRadius: 4,
                background: 'var(--gray-1)',
                border: '1px solid var(--gray-3)',
                fontFamily: MONO,
                fontSize: 13,
            }}
        >
            <span style={{ color: 'var(--gray-b)', fontWeight: 600 }}>
                Edited on tablet — shape detached
            </span>
            <button
                style={btn('var(--blue)', 'var(--gray-0)', 'var(--blue)')}
                onClick={() => detachedIds.forEach((id) => void controller.reattachShape(id).catch(() => {}))}
            >
                Re-attach (re-render)
            </button>
            <button
                style={btn('transparent', 'var(--gray-b)', 'var(--gray-3)')}
                onClick={() => detachedIds.forEach((id) => void controller.releaseShape(id).catch(() => {}))}
            >
                Keep as ink
            </button>
        </div>
    )
}

function btn(bg: string, color: string, border: string): React.CSSProperties {
    return {
        padding: '5px 12px',
        borderRadius: 3,
        border: `1px solid ${border}`,
        background: bg,
        color,
        fontFamily: MONO,
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: '0.06em',
        textTransform: 'uppercase',
        cursor: 'pointer',
    }
}

export interface TldrawAppProps {
    docId: string
    pageId: string
    notebook?: NotebookPage
    replica?: NotebookReplica
    requireFreshBootstrap?: boolean
    onController?: (controller: StudioController | null) => void
    pdfPreview?: Promise<PdfPreview | null>
    loadTemplate: PageTemplateSource
    menuTarget?: HTMLElement
}

export function TldrawApp({ docId, pageId, notebook, replica, requireFreshBootstrap, onController, pdfPreview, loadTemplate, menuTarget }: TldrawAppProps) {
    const [status, setStatus] = useState<string>('connecting…')
    // This heartbeat reports tablet contact, not per-page delivery.
    // A null heartbeat means unknown, not disconnected.
    const [tabletStale, setTabletStale] = useState<'' | 'tablet offline' | 'a tablet offline'>('')
    useEffect(() => {
        if (notebook) return
        let dead = false
        const check = async () => {
            try {
                const r = await fetch(`${apiBase()}/api/sync-heartbeat`, {
                    headers: await authHeaders(),
                })
                if (!r.ok) return
                const { msAgo, devices } = (await r.json()) as {
                    msAgo: number | null
                    devices?: number[]
                }
                const ages = Array.isArray(devices)
                    ? devices
                    : msAgo !== null
                      ? [msAgo]
                      : []
                const stale = ages.filter((a) => a > 60_000).length
                if (!dead)
                    setTabletStale(
                        ages.length > 0 && stale === ages.length
                            ? 'tablet offline'
                            : stale > 0
                              ? 'a tablet offline'
                              : '',
                    )
            } catch {
                // network blip: keep the last verdict
            }
        }
        void check()
        const t = setInterval(() => void check(), 20_000)
        return () => {
            dead = true
            clearInterval(t)
        }
    }, [notebook])
    // structured sync detail for the explainer panel (the pill was
    // owner-reported as unclear: it now opens a plain-language panel)
    const [syncDetail, setSyncDetail] = useState<{
        controller?: StudioController
        state: string
        ops: number
        detail?: string
        at: number
    }>({ state: 'connecting', ops: 0, at: Date.now() })
    const [labelDrafts, setLabelDrafts] = useState<LabelDraftState>('none')
    const [syncOpen, setSyncOpen] = useState(false)
    useEffect(() => watchDock('sync', setSyncOpen), [])
    const [fatal, setFatal] = useState<{ controller: StudioController; detail: string } | null>(null)
    const [textConflict, setTextConflict] = useState<{ controller: StudioController; draft: DeviceTextConflict } | null>(null)
    const [draftCopied, setDraftCopied] = useState(false)
    const [draftDownloadFailed, setDraftDownloadFailed] = useState(false)
    const [snapshotDrafts, setSnapshotDrafts] = useState<{
        controller: StudioController
        drafts: Awaited<ReturnType<StudioController['localSnapshotDrafts']>>
    } | null>(null)
    const [availableController, setAvailableController] = useState<StudioController | null>(null)
    const [readyController, setReadyController] = useState<StudioController | null>(null)
    const [canvasPage, setCanvasPage] = useState<{
        controller: StudioController
        geo: PageGeometry
        meta: PageMeta
        firstPreview?: PdfPreview | null
    } | null>(null)
    // The tldraw editor is mounted ONCE and reused across page/doc switches;
    // captured here so the session-swap effect can (re)bind to it.
    const [editor, setEditor] = useState<Editor | null>(null)
    const [templatePreview, setTemplatePreview] = useState<{ controller: StudioController; name: string } | null>(null)

    const { controller, relay, closeScopedTransport, recoveryScope } = useMemo(
        () => {
            const scopedTransport = !notebook && replica ? guardedPageTransport(replica.account, replica.signal) : null
            const sessionTransport = notebook ? null : scopedTransport?.transport ?? transport()
            const scope = notebook ? null : replica?.account ?? guardedPageScope()
            const controller = new StudioController({
                transport: sessionTransport,
                notebook,
                ...(replica && scopedTransport ? { replica: {
                    ...replica,
                    revoke: scopedTransport.revoke,
                } } : {}),
                docId,
                pageId,
                requireFreshBootstrap,
                clientId: notebook?.journal.authorUuid ?? clientId(),
                authorUuid: notebook?.journal.authorUuid ?? authorUuid(),
                fontUrl: '/fonts/ShantellSans.ttf',
                onPageAvailable: () => setAvailableController(controller),
                onDeviceTextConflict: (draft) => {
                    setTextConflict(draft === null ? null : { controller, draft })
                    setDraftCopied(false)
                    if (draft !== null) {
                        announceDockOpen('sync')
                        setSyncOpen(false)
                    }
                },
                onLabelDrafts: setLabelDrafts,
                onStatus: (s) => {
                    if (notebook) {
                        notebook.status(s.state === 'saving-locally' ? 'Saving…' :
                            s.state === 'synced' ? 'Saved in this browser.' : 'Couldn’t save edits.')
                        return
                    }
                    const detail = (s as { detail?: string }).detail
                    const ops = (s as { ops?: number }).ops ?? 0
                    setSyncDetail({ controller, state: s.state, ops, detail, at: Date.now() })
                    setStatus(
                        s.state === 'synced'
                            ? 'synced'
                            : s.state === 'saving-locally'
                              ? 'saving locally…'
                              : s.state === 'pending'
                                ? 'saving…'
                                : s.state === 'held'
                                  ? 'changes held'
                                  : s.state === 'offline'
                                    ? 'offline'
                                    : 'sync problem',
                    )
                },
            })
            return {
                controller, relay: sessionTransport?.baseUrl ?? '',
                closeScopedTransport: scopedTransport?.revoke,
                recoveryScope: sessionTransport && scope?.relay === sessionTransport.baseUrl ? scope : null,
            }
        },
        [docId, pageId, notebook, replica, requireFreshBootstrap],
    )

    const refreshSnapshotDrafts = (replica?.account.clerkAccount && !replica.guardedSaves) ||
        syncDetail.state === 'held' ? syncDetail.at : 0
    useEffect(() => {
        if (readyController !== controller || !controller.canRecoverLocalSnapshots) return
        let current = true
        void controller.localSnapshotDrafts().then(drafts => {
            if (current) setSnapshotDrafts({ controller, drafts })
        }).catch(() => {})
        return () => { current = false }
    }, [controller, refreshSnapshotDrafts, readyController])

    const localSnapshots = snapshotDrafts?.controller === controller && controller.canRecoverLocalSnapshots
        ? snapshotDrafts.drafts : []

    // The session can certify its data before the controller has drawn it,
    // placed the camera, and installed editing listeners.
    const pageUnavailable = availableController !== controller || readyController !== controller
    const fatalProblem = fatal?.controller === controller ? fatal.detail : null
    const pageBlocked = pageUnavailable || fatalProblem !== null
    const openOffline = !fatalProblem && syncDetail.controller === controller && syncDetail.state === 'offline'
    const openProblem = fatalProblem ?? (openOffline ? 'This page is unavailable offline.'
        : syncDetail.controller === controller && syncDetail.state === 'error'
          ? (syncDetail.detail ?? 'Unable to load the page.') : null)
    const pageKey = `${docId}/${pageId}`
    const lastOpenedPage = useRef<string | null>(null)
    useLayoutEffect(() => {
        // Both the session data and the rendered canvas must be ready.
        if (!pageBlocked) {
            lastOpenedPage.current = pageKey
            controller.recordConfirmedOpen()
        }
    }, [controller, pageBlocked, pageKey])
    const switchingPage = pageBlocked && openProblem === null &&
        lastOpenedPage.current !== null && lastOpenedPage.current !== pageKey
    const conflictDraft = textConflict?.controller === controller ? textConflict.draft : null
    async function copyConflictDraft() {
        if (!conflictDraft || !navigator.clipboard) return
        try {
            if (editor && typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
                await navigator.clipboard.write([new ClipboardItem({
                    'text/html': new Blob([renderHtmlFromRichText(editor, conflictDraft.richText)], { type: 'text/html' }),
                    'text/plain': new Blob([conflictDraft.text], { type: 'text/plain' }),
                })])
            } else {
                await navigator.clipboard.writeText(conflictDraft.text)
            }
            setDraftCopied(true)
        } catch {
            // The read-only draft can still be selected and copied manually.
        }
    }

    // Session lifecycle, re-run whenever the controller changes (i.e. a
    // page/doc switch) against the SAME persistent editor. The previous
    // controller's cleanup (below) has already disposed it — dropping its
    // store listener — so we can safely wipe the old page's shapes before the
    // new session paints. This is what turns a switch from "rebuild the whole
    // editor" into "swap a few shapes".
    useEffect(() => {
        if (!editor) return
        onController?.(controller)
        const live = window as unknown as { __weftEditor?: Editor; __weftController?: StudioController }
        controllers.set(editor, controller)
        if (!notebook) {
            live.__weftEditor = editor
            live.__weftController = controller
        }
        setDeviceTextCommit(editor, {
            canEdit: () => controller.canEditDeviceText,
            commit: (richText) => void controller.commitDeviceText(richText).catch(() => {}),
        })
        // clear the prior page off the shared editor (no old listener records
        // these deletes: the previous controller was disposed in cleanup first).
        // history:'ignore' so the wipe is never undoable.
        const prior = editor.getCurrentPageShapeIds()
        if (prior.size) editor.run(() => editor.deleteShapes([...prior]), { history: 'ignore' })
        setFatal(null)
        setLabelDrafts('none')
        setDraftDownloadFailed(false)
        setSyncDetail({ state: 'connecting', ops: 0, at: Date.now() })
        // metadata (template, pdf rect) arrives in the BACKGROUND — the open
        // does not block on the doclist fetch
        controller.onMetaChanged = () => {
            setCanvasPage(previous => ({
                controller, meta: controller.pageMeta, geo: controller.getPageGeometry(),
                firstPreview: previous?.controller === controller ? previous.firstPreview : undefined,
            }))
        }
        // `cancelled` closes the switch-during-open window: start() resolves
        // even after this effect's cleanup ran (a fast switch, or start()'s own
        // disposed-guard early-return), and this .then/.catch must NOT then
        // touch the now-shared editor — else it leaks a grow interval created
        // after cleanup, snaps the camera to the OLD page's bounds, or pops a
        // fatal overlay on the NEW page.
        let cancelled = false
        let grow: ReturnType<typeof setInterval> | null = null
        let stopCamera: (() => void) | undefined
        let stopWorkerRegistration: (() => void) | undefined
        void controller
            .start(editor)
            .then(async (started) => {
                if (!started || cancelled || replica?.signal.aborted) return
                // Give an already-started preview a short chance to join the
                // first editor frame. A cold page stays independent of PDF IO.
                let firstPreview: PdfPreview | null = null
                if (pdfPreview && pdfSourcePageIndex(controller.pageMeta) !== null) {
                    let timeout: ReturnType<typeof setTimeout> | undefined
                    const budget = new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 180) })
                    firstPreview = await Promise.race([pdfPreview, budget]).finally(() => clearTimeout(timeout))
                    if (cancelled || replica?.signal.aborted) return
                    if (firstPreview?.index === pdfSourcePageIndex(controller.pageMeta) && firstPreview.isCurrent()) {
                        controller.pdfPtSize = { w: firstPreview.w, h: firstPreview.h }
                    } else firstPreview = null
                }
                const g = controller.getPageGeometry()
                setCanvasPage({ controller, geo: g, meta: controller.pageMeta, firstPreview })
                // grow the page as ink arrives (device pages scroll forever)
                grow = setInterval(() => {
                    const next = controller.getPageGeometry()
                    setCanvasPage(prev => prev?.controller === controller && !sameRect(prev.geo, next)
                        ? { ...prev, geo: next } : prev)
                }, 2000)
                if (notebook) editor.setCamera(pageWidthCamera(editor, g, 0.6))
                else stopCamera = restorePageCamera(editor, relay, docId, pageId,
                    () => pageWidthCamera(editor, g, 0.6))
                controller.initialCameraReady.set(true)
                // fresh page = fresh undo stack: never undo across a page
                // switch or undo the initial render into an empty page.
                editor.clearHistory()
                if (notebook?.preview) {
                    editor.updateInstanceState({ isReadonly: true })
                    editor.setCurrentTool('hand')
                } else if (!notebook) stopWorkerRegistration = registerNotebookWorker()
                setReadyController(controller)
            })
            .catch((e: unknown) => {
                if (cancelled || replica?.signal.aborted) return
                if (!notebook) console.error('weft: session failed', e)
                setFatal({ controller, detail: notebook ? 'Couldn’t open this page.' : String(e) })
            })
        return () => {
            cancelled = true
            if (grow) clearInterval(grow)
            stopCamera?.()
            onController?.(null)
            stopWorkerRegistration?.()
            controllers.delete(editor)
            if (live.__weftController === controller && live.__weftEditor === editor) {
                delete live.__weftEditor
                delete live.__weftController
            }
            controller.dispose()
            closeScopedTransport?.()
        }
    }, [closeScopedTransport, controller, docId, editor, onController, pageId, pdfPreview, relay, replica, notebook])

    // Stable main-menu component identity (depends only on controller+pageId),
    // so the geo/meta-driven `components` rebuild below doesn't remount the
    // menu. MUST be declared BEFORE `components`, which references it.
    const WeftMainMenu = useMemo(() => weftMainMenu(controller, pageId, menuTarget), [controller, pageId, menuTarget])

    const components = useMemo(
        () => ({
            InFrontOfTheCanvas: () => <DetachedActions controller={controller} />,
            OnTheCanvas: CanvasPageChrome,
            SharePanel: null,
            // weft edits ONE reMarkable page per editor instance (RM pages are
            // the page model; layers are the in-page structure) — tldraw's own
            // multi-page UI would create pages that exist nowhere on the
            // device. Hide it entirely.
            PageMenu: null,
            // rich text controls limited to what the tablet can express
            RichTextToolbar: DeviceRichTextToolbar,
            // the default toolbar + the device-text button (typed-text
            // column entry point, discoverable like any other tool)
            Toolbar: WeftToolbar,
            KeyboardShortcutsDialog: WeftKeyboardShortcutsDialog,
            // The notebook header supplies the editor menu.
            MenuPanel: null,
        }),
        [controller],
    )

    const onPdfSize = useCallback((w: number, h: number) => {
        const current = controller.pdfPtSize
        if (current && Math.abs(current.w - w) < 0.5 && Math.abs(current.h - h) < 0.5) return
        controller.pdfPtSize = { w, h }
        const geo = controller.getPageGeometry()
        setCanvasPage(prev => prev?.controller === controller && !sameRect(prev.geo, geo)
            ? { ...prev, geo } : prev)
    }, [controller])
    const previewName = templatePreview?.controller === controller ? templatePreview.name : null
    const previewTemplate = useCallback((name: string | null) => {
        setTemplatePreview(previous => name === null
            ? previous?.controller === controller ? null : previous
            : { controller, name })
    }, [controller])
    const underlay = useMemo(() => canvasPage?.controller === controller
        ? {
            geo: canvasPage.geo, meta: canvasPage.meta, docId, onPdfSize, firstPreview: canvasPage.firstPreview,
            pdfPreview, loadTemplate, templatePreview: pdfSourcePageIndex(canvasPage.meta) === null ? previewName : null,
        }
        : null, [canvasPage, controller, docId, onPdfSize, pdfPreview, loadTemplate, previewName])

    const syncNeedsAttention = !!conflictDraft || labelDrafts !== 'none'
    const cloudSynced = status === 'synced' && !syncNeedsAttention
    const SyncIcon = syncNeedsAttention ? CloudAlert : cloudSynced ? CloudCheck : status === 'offline' ? CloudOff : Cloud

    const dock = (
        <div className="wf-dock" role="document" inert={pageBlocked}>
        {conflictDraft && (
            <div data-testid="device-text-conflict" className="wf-panel">
                <div role="alert" className="wf-panel-head">Device text changed</div>
                <div className="wf-panel-body" style={panelProse}>
                    <p>Another device or tab changed this text. Copy your draft before discarding it, then reapply the edits you want.</p>
                    {!conflictDraft.saved && <p>This draft isn't saved on this device. Copy it before closing this tab.</p>}
                    <textarea
                        aria-label="Your unsaved device text"
                        readOnly
                        value={conflictDraft.text}
                        onFocus={(event) => event.currentTarget.select()}
                    />
                    <div>
                        <button type="button" onClick={() => void copyConflictDraft()}>
                            {draftCopied ? 'Copied' : 'Copy draft'}
                        </button>{' '}
                        <button type="button" onClick={() => void controller.useCurrentDeviceText().catch(() => {})}>
                            Discard my draft
                        </button>
                    </div>
                </div>
            </div>
        )}
        <LayersPanel controller={controller} />
        {!notebook && <>
        <HistoryPanel key={`${docId}/${pageId}`} docId={docId} pageId={pageId} />
        {underlay && (
            <TemplatePanel
                key={`template:${docId}/${pageId}`}
                docId={docId}
                pageId={pageId}
                current={underlay.meta.template ?? null}
                loadTemplate={loadTemplate}
                onPreview={previewTemplate}
                onPicked={(name) =>
                    // optimistic: swap the underlay immediately; the cloud
                    // list is already updated and the daemon applies it
                    // on-device from its next doc-list pull.
                    setCanvasPage(prev => prev?.controller === controller
                        ? { ...prev, meta: { ...prev.meta, template: name === 'Blank' ? null : name } }
                        : prev)
                }
            />
        )}
        <TldrawUiTooltip side="left" content="Sync status" disabled={syncOpen || !!conflictDraft}>
            <button
                data-testid="sync-toggle"
                className="wf-dock-item wf-editor-icon wf-sync-button"
                data-active={syncOpen || !!conflictDraft}
                data-sync={syncNeedsAttention ? 'attention' : cloudSynced ? 'synced' : 'pending'}
                disabled={!!conflictDraft}
                aria-expanded={syncOpen}
                aria-label={cloudSynced ? 'Cloud synced' : undefined}
                onClick={() => { if (syncOpen) setSyncOpen(false); else announceDockOpen('sync') }}
            >
                <SyncIcon aria-hidden="true" />
                <span data-testid="sync-status" className={cloudSynced ? 'wf-sync-quiet' : 'wf-sync-summary'}>{conflictDraft ? 'text needs review' : labelDrafts === 'failed' ? 'label save failed' : labelDrafts === 'saved' ? 'label draft saved' : labelDrafts === 'saving' ? 'saving label draft' : status}</span>
                {!conflictDraft && localSnapshots.length > 0 && <>
                    <span className="wf-sync-summary">Snapshot draft saved locally</span>
                </>}
            </button>
        </TldrawUiTooltip>
        {tabletStale !== '' && (
            <span
                data-testid="tablet-status"
                className="wf-dock-item wf-tablet-status"
                title="A tablet has not checked in for over a minute. Cloud sync does not confirm what is saved on a tablet."
                style={{ color: 'var(--yellow)', cursor: 'default' }}
            >
                {tabletStale}
            </span>
        )}
        {syncOpen && !conflictDraft && (
            <div data-testid="sync-panel" className="wf-panel">
                <div className="wf-panel-head">Cloud sync</div>
                <div className="wf-panel-body" style={panelProse}>
                    {tabletStale && <p>A tablet has not checked in for over a minute.</p>}
                    {syncDetail.state === 'synced' && labelDrafts === 'none' && (
                        <>
                            This browser has no edits waiting to upload. This does
                            not confirm which edits are saved on a tablet.
                        </>
                    )}
                    {syncDetail.state === 'saving-locally' && (
                        <>Saving this stroke to this browser. Do not reload yet.</>
                    )}
                    {syncDetail.state === 'local-save-failed' && (
                        <>
                            Could not save this stroke in this browser. Keep this tab open.{' '}
                            <button type="button" onClick={() => void controller.saveBeforeNavigation().catch(() => {})}>
                                Retry local save
                            </button>
                        </>
                    )}
                    {syncDetail.state === 'text-save-failed' && (
                        <>
                            Could not save your device text in this browser. Keep this tab open.{' '}
                            <button type="button" onClick={() => void controller.saveBeforeNavigation().catch(() => {})}>
                                Retry local save
                            </button>
                        </>
                    )}
                    {syncDetail.state === 'pending' && (
                        <>
                            Saving {syncDetail.ops || 'your latest'}{' '}
                            {syncDetail.ops === 1 ? 'change' : 'changes'} to your
                            account…
                        </>
                    )}
                    {syncDetail.state === 'held' && (
                        <p>{syncDetail.detail ?? 'These changes are saved in this browser. The relay cannot confirm them. ' +
                            'Later edits on this page also stay here until the earlier changes are confirmed.'}</p>
                    )}
                    {syncDetail.state === 'offline' && (
                        <>
                            You are offline. {syncDetail.ops > 0
                                ? controller.hasGuardedOutbox
                                    ? 'Your queued changes are saved in this browser and are waiting for confirmation from the relay.'
                                    : `${syncDetail.ops} ${syncDetail.ops === 1 ? 'change is' : 'changes are'} stored safely in this browser and will upload the moment you are back.`
                                : 'Edits keep working and are stored in this browser until you are back.'}
                        </>
                    )}
                    {syncDetail.state !== 'synced' &&
                        syncDetail.state !== 'pending' &&
                        syncDetail.state !== 'offline' &&
                        syncDetail.state !== 'held' &&
                        syncDetail.state !== 'saving-locally' &&
                        syncDetail.state !== 'local-save-failed' &&
                        syncDetail.state !== 'text-save-failed' && (
                            <>
                                Syncing hit a problem: {syncDetail.detail ?? 'unknown'}.
                            </>
                        )}
                    {labelDrafts !== 'none' && (
                        <p>
                            {labelDrafts === 'failed' ? 'Some labels could not be saved or read. Download a copy before closing this tab.'
                                : labelDrafts === 'saving' ? 'Saving the label in this browser. Keep this tab open.'
                                : 'This browser has a copy of a label that was waiting for its font or layout.'}{' '}
                            <button type="button" onClick={() => {
                                setDraftDownloadFailed(false)
                                void controller.exportLabelDrafts().then(bytes => {
                                    if (!controller.canDownloadLabelDrafts) return
                                    if (bytes) downloadBytes(bytes, `${pageId}-label-drafts.json`, 'application/json')
                                    else setDraftDownloadFailed(true)
                                }, () => { if (controller.canDownloadLabelDrafts) setDraftDownloadFailed(true) })
                            }}>Download label drafts</button>
                            {draftDownloadFailed && <span role="alert"> The saved label could not be read.</span>}
                        </p>
                    )}
                    {controller.hasGuardedOutbox && (
                        <p>
                            <button type="button" onClick={() => {
                                setDraftDownloadFailed(false)
                                void controller.exportGuardedOutbox().then(bytes => {
                                    if (bytes && controller.hasGuardedOutbox) {
                                        downloadBytes(bytes, `${pageId}-queued-changes.json`, 'application/json')
                                    } else if (controller.hasGuardedOutbox) setDraftDownloadFailed(true)
                                }, () => {
                                    if (controller.hasGuardedOutbox) setDraftDownloadFailed(true)
                                })
                            }}>Download queued changes</button>
                            {draftDownloadFailed && <span role="alert"> The saved changes could not be read.</span>}
                        </p>
                    )}
                    {localSnapshots.length > 0 && (
                        <div>
                            <p>Local snapshot drafts are available to download. The relay may already have received these edits.</p>
                            {localSnapshots.map(({ id, queued }) => (
                                <p key={id}><button type="button" onClick={() => {
                                    setDraftDownloadFailed(false)
                                    void controller.exportLocalSnapshotDraft(id).then(bytes => {
                                        if (!controller.canRecoverLocalSnapshots) return
                                        if (bytes) downloadBytes(bytes, `${pageId}-${id}.weft-snapshot`, 'application/octet-stream')
                                        else setDraftDownloadFailed(true)
                                    }, () => {
                                        if (controller.canRecoverLocalSnapshots) setDraftDownloadFailed(true)
                                    })
                                }}>Download snapshot draft</button>
                                {queued && <button type="button" onClick={() => {
                                    setDraftDownloadFailed(false)
                                    void controller.exportLocalSnapshotDraftQueue(id).then(bytes => {
                                        if (!controller.canRecoverLocalSnapshots) return
                                        if (bytes) downloadBytes(bytes, `${pageId}-${id}-queued-changes.json`, 'application/json')
                                        else setDraftDownloadFailed(true)
                                    }, () => {
                                        if (controller.canRecoverLocalSnapshots) setDraftDownloadFailed(true)
                                    })
                                }}>Download queued changes</button>}</p>
                            ))}
                            {draftDownloadFailed && <span role="alert"> The saved draft could not be read.</span>}
                        </div>
                    )}
                    {readyController === controller && recoveryScope && (
                        <RelaySnapshotRecovery scope={recoveryScope} docId={docId} pageId={pageId}
                            notebookSignal={replica?.signal} downloadBytes={downloadBytes} />
                    )}
                    {controller.hasUnreadableShapes && (
                        <p>
                            This version of Weft can’t display some browser shapes.
                            Their saved records are still available.{' '}
                            <button onClick={() => {
                                const bytes = controller.exportUnreadableShapes()
                                if (bytes) downloadBytes(bytes, `${pageId}-unreadable-shapes.json`, 'application/json')
                            }}>
                                Download shape records
                            </button>
                        </p>
                    )}
                </div>
            </div>
        )}
        </>}
        </div>
    )

    return (
        <div
            className={`wf-editor-surface fixed inset-0${switchingPage ? ' wf-editor-switching' : ''}`}
            data-testid="editor-root"
        >
            <div
                style={{ position: 'absolute', inset: 0 }}
                inert={pageBlocked}
            >
            {/* acceptedImage/VideoMimeTypes are TOP-LEVEL <Tldraw> props in
                tldraw 5 (NOT `options` — that's silently ignored and the picker
                falls back to gif/webp/svg/video). Here they gate the file
                picker/paste/drop to the only image types RM + our asset path
                support. */}
            <InkControllerContext.Provider value={controller}>
            <CanvasPageContext.Provider value={underlay}>
                <Tldraw
                    licenseKey={env.PUBLIC_TLDRAW_LICENSE_KEY || undefined}
                    {...weftRendererOptions}
                    options={{ ...weftRendererOptions.options, actionShortcutsLocation: 'toolbar' }}
                    assetUrls={editorAssets}
                    onMount={setEditor}
                    hideUi={!!notebook?.preview}
                    components={components}
                    overrides={uiOverrides}
                    acceptedImageMimeTypes={ACCEPTED_IMAGE_MIME_TYPES}
                    acceptedVideoMimeTypes={NO_VIDEO}
                >
                    {/* SDK layout slots unmount in focus mode. Notebook actions
                        and save status stay accessible through our header. */}
                    {!notebook && <WeftMainMenu />}
                    {!notebook?.preview && dock}
                </Tldraw>
            </CanvasPageContext.Provider>
            </InkControllerContext.Provider>
            </div>
            {pageBlocked && (openProblem === null ? (
                <div role="status" className={switchingPage
                    ? 'wf-editor-opening wf-editor-opening--switch'
                    : 'wf-editor-opening wf-editor-surface z-[10000]'}>
                    <span>Opening this page</span>
                </div>
            ) : (
                <div
                    role="alert"
                    className="wf-editor-surface"
                    style={{
                        position: 'fixed',
                        inset: 0,
                        zIndex: 10000,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                    }}
                >
                    <div
                        style={{
                            maxWidth: 480,
                            padding: 28,
                            borderRadius: 4,
                            border: '1px solid var(--gray-3)',
                            background: 'var(--gray-1)',
                            color: 'var(--gray-b)',
                            fontFamily: MONO,
                            fontSize: 14,
                        }}
                    >
                        <p
                            style={{
                                fontFamily: MONO,
                                fontSize: 11,
                                letterSpacing: '0.14em',
                                textTransform: 'uppercase',
                                color: 'var(--red)',
                                margin: 0,
                            }}
                        >
                            {openOffline ? 'Offline' : 'Error'}
                        </p>
                        <strong
                            style={{
                                display: 'block',
                                marginTop: 6,
                                fontFamily: MONO,
                                fontWeight: 700,
                                fontSize: 20,
                                color: 'var(--gray-f)',
                            }}
                        >
                            Couldn't open this page
                        </strong>
                        <pre
                            style={{
                                whiteSpace: 'pre-wrap',
                                marginTop: 12,
                                padding: 10,
                                borderRadius: 3,
                                border: '1px solid var(--gray-2)',
                                background: 'var(--gray-0)',
                                fontFamily: MONO,
                                fontSize: 12,
                                color: 'var(--gray-7)',
                            }}
                        >
                            {openProblem}
                        </pre>
                        <a
                            href="/library"
                            style={{
                                display: 'inline-block',
                                marginTop: 16,
                                color: 'var(--blue)',
                                textDecoration: 'none',
                            }}
                        >
                            ← Back to Library
                        </a>
                    </div>
                </div>
            ))}
        </div>
    )
}
