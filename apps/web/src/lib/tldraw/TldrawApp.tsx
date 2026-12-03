/**
 * The React island: tldraw canvas + studio controller + page chrome
 * (border, reMarkable template underlay, PDF underlay, sync status).
 */

import { DockPanel } from './DockPanel'
import type { LabelDraftState } from './label-drafts'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { env } from '$env/dynamic/public'
import { editorAssets } from './editor-assets'
import './toolbar.css'
import { registerNotebookWorker } from '../notebook-offline'
import {
    ArrowDownToolbarItem,
    ArrowLeftToolbarItem,
    ArrowRightToolbarItem,
    ArrowToolbarItem,
    ArrowUpToolbarItem,
    AssetToolbarItem,
    CheckBoxToolbarItem,
    ClipboardMenuGroup,
    CloudToolbarItem,
    ConversionsMenuGroup,
    DefaultActionsMenuContent,
    DefaultMainMenu,
    DefaultStylePanel,
    DefaultStylePanelContent,
    DefaultToolbar,
    DefaultZoomMenu,
    DefaultZoomMenuContent,
    DiamondToolbarItem,
    DrawToolbarItem,
    EllipseToolbarItem,
    EraserToolbarItem,
    ExportFileContentSubMenu,
    ExtrasGroup,
    HandToolbarItem,
    HeartToolbarItem,
    HexagonToolbarItem,
    HighlightToolbarItem,
    LaserToolbarItem,
    LockGroup,
    MiscMenuGroup,
    MobileStylePanel,
    LineToolbarItem,
    PORTRAIT_BREAKPOINT,
    PreferencesGroup,
    OvalToolbarItem,
    RectangleToolbarItem,
    RhombusToolbarItem,
    SelectAllMenuItem,
    SelectToolbarItem,
    renderHtmlFromRichText,
    StarToolbarItem,
    TextToolbarItem,
    Tldraw,
    TldrawUiButton,
    TldrawUiMenuActionItem,
    TldrawUiMenuGroup,
    TldrawUiMenuItem,
    TldrawUiMenuSubmenu,
    TldrawUiMenuToolItem,
    TldrawUiToolbarButton,
    TrapezoidToolbarItem,
    TriangleToolbarItem,
    UndoRedoGroup,
    ViewSubmenu,
    XBoxToolbarItem,
    useActions,
    useBreakpoint,
    useEditor,
    useReadonly,
    useValue,
    type Editor,
    type TLUiOverrides,
    type TLUiStylePanelProps,
} from 'tldraw'

function beginDeviceTextEdit(editor: Editor, selectTool: boolean): void {
    const win = window as typeof window & {
        __weftController?: StudioController
    }
    const api = win.__weftController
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
        if (win.__weftController === api) begin()
    }).catch(() => {})
}

// Only tools whose shapes reach the tablet are offered; anything else would
// produce web-only content that looks saved but never syncs. Laser stays
// (ephemeral); eraser stays (operates on syncable shapes).
const uiOverrides: TLUiOverrides = {
    translations: {
        en: {
            'focus-mode.toggle-focus-mode': 'Show tools',
            'tool.text': 'Canvas text',
        },
    },
    tools(editor, tools) {
        // frames and notes are not ink, so nothing faithful projects to RM.
        delete tools.frame
        delete tools.note
        // device text: the page's typed-text column, as a toolbar button.
        tools['device-text'] = {
            id: 'device-text',
            label: 'reMarkable text',
            icon: (
                <div className="wf-device-text-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                        <rect x="4" y="3.5" width="16" height="17" rx="2" />
                        <path d="M8 8h8m-8 4h8m-8 4h5" />
                    </svg>
                </div>
            ),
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
import { StudioController, pdfSourcePageIndex, type DeviceTextConflict, type NotebookReplica, type PageGeometry, type PageMeta } from './controller'
import { setDeviceTextCommit } from './DeviceTextShapeUtil'
import { DeviceRichTextToolbar } from './DeviceTextToolbar'
import { restorePageCamera } from './page-camera'
import { librarySheetFrame } from '../notebook-frame'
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
import { RelaySnapshotRecovery } from './RelaySnapshotRecovery'
import { announceDockOpen, onOtherDockOpen, watchDockOpen } from './dock'
import { panelProse, panelRow, rowAction } from './panel-styles'
import { TemplatePanel } from './TemplatePanel'
import { renderTemplateSvg, RM_SCALE } from '@weft/rm-ink'
import type { TextParagraph } from '@weft/rm-format'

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

function WeftStylePanel(props: TLUiStylePanelProps) {
    if (!props.isMobile) return null
    return (
        <DefaultStylePanel {...props} isMobile>
            <h2 className="wf-style-panel-heading">Style</h2>
            <DefaultStylePanelContent />
        </DefaultStylePanel>
    )
}

function fitPage(editor: Editor, controller: StudioController) {
    const viewport = editor.getViewportScreenBounds()
    // Room for the drawing toolbar, plus its quick actions on compact desks.
    // The inset is shared by both edges of each axis.
    const toolClearance = 144
    editor.zoomToBounds(controller.getPageGeometry(), {
        inset: Math.min(toolClearance, viewport.h / 2, viewport.w * 2 / 3),
        animation: { duration: editor.options.animationMediumMs },
    })
}

function WeftZoomMenu({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    const hasRoom = useBreakpoint() >= PORTRAIT_BREAKPOINT.DESKTOP
    const onFit = () => fitPage(editor, controller)

    return (
        <>
            <DefaultZoomMenu>
                {!hasRoom && (
                    <TldrawUiMenuGroup id="weft-page-view">
                        <TldrawUiMenuItem id="fit-page" label="Fit page" readonlyOk onSelect={onFit} />
                    </TldrawUiMenuGroup>
                )}
                <DefaultZoomMenuContent />
            </DefaultZoomMenu>
            {hasRoom && (
                <TldrawUiToolbarButton type="icon" className="wf-fit-page" title="Fit page" onClick={onFit}>
                    <span>Fit page</span>
                </TldrawUiToolbarButton>
            )}
        </>
    )
}

/** Keep reMarkable text beside the pen tools in the compact toolbar. */
function WeftToolbar() {
    const editor = useEditor()
    const desktopStyle = useBreakpoint() >= PORTRAIT_BREAKPOINT.TABLET_SM
    const toolCount = useValue('visible notebook tools', () => {
        // The SDK adds a visible slot for the last tool chosen from overflow.
        // Save space for Focus on the smallest screens.
        const width = editor.getViewportScreenBounds().w
        return Math.min(7, Math.max(3, Math.floor((width - 32) / 40) - (width < 370 ? 4 : 3)))
    }, [editor])
    const readOnly = useReadonly()
    const focus = useActions()['toggle-focus-mode']
    const hideTools = useRef<HTMLButtonElement>(null)
    useLayoutEffect(() => {
        const button = hideTools.current
        const palette = button?.closest('.wf-tool-palette')
        if (!button || !palette) return
        const container = editor.getContainer()
        const recordAnchor = () => {
            const bounds = button.getBoundingClientRect()
            if (bounds.width > 0) {
                container.style.setProperty('--wf-focus-gutter', `${container.getBoundingClientRect().right - bounds.right}px`)
            }
        }
        recordAnchor()
        const observer = new ResizeObserver(recordAnchor)
        observer.observe(container)
        observer.observe(palette)
        return () => observer.disconnect()
    }, [editor])

    return (
        <div className="wf-tool-palette">
            <DefaultToolbar minItems={toolCount} maxItems={toolCount}>
                {/* The SDK moves later tools into the overflow as space narrows. */}
                <SelectToolbarItem />
                <HandToolbarItem />
                <DrawToolbarItem />
                <HighlightToolbarItem />
                <EraserToolbarItem />
                <TldrawUiMenuToolItem toolId="device-text" />
                <TextToolbarItem />
                <ArrowToolbarItem />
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
            {desktopStyle && !readOnly && (
                <div className="wf-style-trigger"><MobileStylePanel /></div>
            )}
            <TldrawUiButton
                type="icon"
                className="wf-focus-trigger"
                ref={hideTools}
                data-testid="hide-tools"
                title="Hide tools"
                tooltip="Hide tools"
                onClick={() => focus.onSelect('toolbar')}
            >
                <span>Hide<span className="wf-focus-trigger-suffix"> tools</span></span>
            </TldrawUiButton>
        </div>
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

const NotebookNameContext = createContext<string | undefined>(undefined)

/** The default main menu plus a "Download .rm" item: the native reMarkable v6
 *  page file, alongside tldraw's PNG/SVG/JSON exports. */
function weftMainMenu(controller: StudioController, pageId: string) {
    return function WeftMainMenu() {
        const editor = useEditor()
        const breakpoint = useBreakpoint()
        const notebookName = useContext(NotebookNameContext)
        const showFitPage = breakpoint < PORTRAIT_BREAKPOINT.MOBILE
        const hasSelection = useValue('can arrange selection', () => editor.getSelectedShapeIds().length > 0, [editor])
        return (
            <DefaultMainMenu>
                {breakpoint < PORTRAIT_BREAKPOINT.TABLET_SM && notebookName && (
                    <div className="wf-menu-document-name" role="presentation">{notebookName}</div>
                )}
                {showFitPage && (
                    <TldrawUiMenuGroup id="weft-page-view">
                        <TldrawUiMenuItem
                            id="fit-page"
                            label="Fit page"
                            readonlyOk
                            onSelect={() => fitPage(editor, controller)}
                        />
                    </TldrawUiMenuGroup>
                )}
                <TldrawUiMenuGroup id="weft-notebook">
                    <TldrawUiMenuItem id="layers" label="Layers" readonlyOk onSelect={() => announceDockOpen('layers')} />
                    <TldrawUiMenuItem id="history" label="History" readonlyOk onSelect={() => announceDockOpen('history')} />
                    <TldrawUiMenuItem id="template" label="Page template" onSelect={() => announceDockOpen('template')} />
                </TldrawUiMenuGroup>
                <TldrawUiMenuGroup id="weft-export">
                    <TldrawUiMenuItem
                        id="export-rm"
                        label="Download .rm (reMarkable)"
                        icon="share-1"
                        readonlyOk
                        onSelect={() => {
                            const bytes = controller.exportRmBytes()
                            if (!bytes) return
                            downloadBytes(bytes, `${pageId}.rm`, 'application/octet-stream')
                        }}
                    />
                </TldrawUiMenuGroup>
                <TldrawUiMenuGroup id="weft-editor">
                    <TldrawUiMenuSubmenu id="edit" label="Edit">
                        <UndoRedoGroup />
                        <ClipboardMenuGroup />
                        {hasSelection && (
                            <TldrawUiMenuGroup id="weft-selection">
                                <TldrawUiMenuActionItem actionId="delete" />
                                <TldrawUiMenuActionItem actionId="duplicate" />
                                <TldrawUiMenuSubmenu id="arrange" label="Arrange">
                                    <DefaultActionsMenuContent />
                                </TldrawUiMenuSubmenu>
                            </TldrawUiMenuGroup>
                        )}
                        <ConversionsMenuGroup />
                        <MiscMenuGroup />
                        <LockGroup />
                        <TldrawUiMenuGroup id="weft-content">
                            <SelectAllMenuItem />
                            <ExtrasGroup />
                        </TldrawUiMenuGroup>
                    </TldrawUiMenuSubmenu>
                    <ViewSubmenu />
                    <ExportFileContentSubMenu />
                </TldrawUiMenuGroup>
                <PreferencesGroup />
            </DefaultMainMenu>
        )
    }
}

/** Dashed verticals at the tablet's visible width (±810 ink units): what fits
 *  on the physical screen inside the wider writable page. Shown only while
 *  moving/resizing shapes, like the device's own guides. */
function TabletWidthGuides({ geo }: { geo: PageGeometry }) {
    const editor = useEditor()
    const interacting = useInteracting()
    // clamp the guide's y-span to the visible viewport (intersected with the
    // page): geo.h can be tens of thousands of px, and a border that tall is
    // re-rasterized every zoom frame.
    const vp = useValue('viewport', () => editor.getViewportPageBounds(), [editor])
    // visible-width guide only applies to centered Paper Pro pages (legacy
    // uncentered pages span 0..1404).
    if (!interacting || !geo.centered) return null
    const half = 810 * RM_SCALE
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
                        left: x,
                        top,
                        width: 0,
                        height,
                        borderLeft: '1.5px dashed #9a9a9a',
                        pointerEvents: 'none',
                    }}
                />
            ))}
        </>
    )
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
}: {
    geo: PageGeometry
    meta: PageMeta
    docId: string
    onPdfSize?: (w: number, h: number) => void
    firstPreview?: PdfPreview | null
    pdfPreview?: Promise<PdfPreview | null>
    loadTemplate: PageTemplateSource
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
    const templateSelection = useMemo(() => ({ name: meta.template }), [meta.template])
    const [template, setTemplate] = useState<{
        selection: typeof templateSelection
        ready: ReturnType<PageTemplateSource>['ready']
    } | null>(null)

    useLayoutEffect(() => {
        const { name } = templateSelection
        if (!name) return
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

    // Use the same template bytes as the sheet grows. Keep offsets anchored
    // in the native design space while filling the new geometry.
    const background = template?.selection === templateSelection ? template.ready() : null
    const templateSrc = useMemo(() => {
        if (!background) return null
        if ('url' in background) return background.url
        const pageWInk = Math.round(geo.w / RM_SCALE)
        const fillHeight = Math.ceil(geo.h / RM_SCALE)
        const svg = renderTemplateSvg(background.dsl, {
            width: 1404,
            height: 1872,
            fillHeight,
            viewportX: -(pageWInk - 1404) / 2,
            viewportWidth: pageWInk,
            // renderer gaps must be VISIBLE in dev — 16/65 device templates once
            // rendered blank without a whisper
            onSkip: import.meta.env.DEV
                ? (what, err) => console.warn(`template "${meta.template}" skipped ${what}:`, err)
                : undefined,
        })
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    }, [background, geo.h, geo.w, meta.template])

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
                            border: '1px solid var(--wf-line)',
                            background: 'var(--wf-control)',
                            color: 'var(--wf-secondary)',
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

function CanvasPageChrome() {
    const page = useContext(CanvasPageContext)
    return page ? <><PageChrome {...page} /><TabletWidthGuides geo={page.geo} /></> : null
}

/** Layer list: visibility eyes + active-layer selection + add. */
function LayersPanel({ controller }: { controller: StudioController }) {
    const [open, setOpen] = useState(false)
    useEffect(() => watchDockOpen('layers', setOpen), [])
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
        <>
            {open && (
        <DockPanel panel="layers" title="Layers">
            <div className="wf-panel-body">
            {layers.length === 0 && (
                <div style={{ padding: 6, color: 'var(--wf-muted)' }}>loading…</div>
            )}
            {[...layers].reverse().map((layer) => (
                <div
                    key={layer.key}
                    style={{
                        ...panelRow(layer.active),
                        opacity: layer.visible ? 1 : 0.55,
                    }}
                    data-testid={`layer-row-${layer.label}`}
                >
                    <button
                        type="button"
                        className="wf-layer-select"
                        aria-pressed={layer.active}
                        onClick={() => controller.setActiveLayer(layer.ref)}
                    >
                        {layer.label}
                    </button>
                    <button
                        type="button"
                        data-testid={`layer-eye-${layer.label}`}
                        onClick={() => void controller.setLayerVisible(layer.ref, !layer.visible).catch(() => {})}
                        style={rowAction}
                    >
                        {layer.visible ? 'hide' : 'show'}
                    </button>
                </div>
            ))}
            <button
                data-testid="layer-add"
                onClick={() => void controller.createLayer(`Layer ${layers.length + 1}`).catch(() => {})}
                style={{ ...rowAction, marginTop: 6, width: '100%', padding: '4px 0' }}
            >
                + layer
            </button>
            </div>
        </DockPanel>
            )}
        </>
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
        <div className="wf-detached-actions">
            <span>
                Edited on tablet — shape detached
            </span>
            <button
                type="button"
                onClick={() => detachedIds.forEach((id) => void controller.reattachShape(id).catch(() => {}))}
            >
                Re-attach (re-render)
            </button>
            <button
                type="button"
                onClick={() => detachedIds.forEach((id) => void controller.releaseShape(id).catch(() => {}))}
            >
                Keep as ink
            </button>
        </div>
    )
}

const editorOptions = { ...weftRendererOptions.options, actionShortcutsLocation: 'menu' as const }

export interface TldrawAppProps {
    notebookName?: string
    fromLibrary?: boolean
    coverAspect?: number
    docId: string
    pageId: string
    replica?: NotebookReplica
    onController?: (controller: StudioController | null) => void
    pdfPreview?: Promise<PdfPreview | null>
    loadTemplate: PageTemplateSource
}

export function TldrawApp({ docId, pageId, fromLibrary, coverAspect, notebookName, replica, onController, pdfPreview, loadTemplate }: TldrawAppProps) {
    const [status, setStatus] = useState<string>('connecting…')
    // This heartbeat reports tablet contact, not per-page delivery.
    // A null heartbeat means unknown, not disconnected.
    const [tabletStale, setTabletStale] = useState<'' | 'tablet offline' | 'a tablet offline'>('')
    useEffect(() => {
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
    }, [])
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
    useEffect(() => onOtherDockOpen('sync', () => setSyncOpen(false)), [])
    useEffect(() => announceDockOpen(''), [docId, pageId])
    const dockRef = useRef<HTMLDivElement>(null)
    useEffect(() => {
        function openTrigger() {
            const dock = dockRef.current
            if (!dock?.querySelector('.wf-panel')) return undefined
            return dock.querySelector<HTMLButtonElement>('.wf-sync-toggle[aria-expanded="true"]:enabled')
                ?? dock.parentElement?.querySelector<HTMLButtonElement>('[data-testid="main-menu.button"]')
        }
        function closeFromOutside(event: PointerEvent) {
            if (event.target instanceof Element && event.target.closest('.wf-focus-trigger, .tlui-focus-button')) return
            if (event.target instanceof Node && !dockRef.current?.contains(event.target) && openTrigger()) {
                announceDockOpen('')
            }
        }
        function closeOnEscape(event: KeyboardEvent) {
            if (event.key !== 'Escape') return
            const trigger = openTrigger()
            if (!trigger || trigger.closest('[inert]') || trigger.getAttribute('data-state') === 'open') return
            event.preventDefault()
            event.stopPropagation()
            announceDockOpen('')
            trigger.focus()
        }
        document.addEventListener('pointerdown', closeFromOutside)
        document.addEventListener('keydown', closeOnEscape, true)
        return () => {
            document.removeEventListener('pointerdown', closeFromOutside)
            document.removeEventListener('keydown', closeOnEscape, true)
        }
    }, [])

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
    const editorRoot = useRef<HTMLDivElement>(null)
    const focusTools = useRef(false)
    const isFocusMode = useValue('notebook focus mode', () => editor?.getInstanceState().isFocusMode, [editor])
    useLayoutEffect(() => {
        // Close auxiliary notebook panels while keeping any save recovery
        // message and the sync details reachable in focus mode.
        if (isFocusMode) announceDockOpen('sync')
        if (!focusTools.current) return
        focusTools.current = false
        const toggle = isFocusMode ? '.tlui-focus-button' : '[data-testid="hide-tools"]'
        editorRoot.current?.querySelector<HTMLButtonElement>(toggle)?.focus({ preventScroll: true })
    }, [isFocusMode])

    const { controller, relay, closeScopedTransport, recoveryScope } = useMemo(
        () => {
            const scopedTransport = replica ? guardedPageTransport(replica.account, replica.signal) : null
            const sessionTransport = scopedTransport?.transport ?? transport()
            const scope = replica?.account ?? guardedPageScope()
            const controller = new StudioController({
                transport: sessionTransport,
                ...(replica && scopedTransport ? { replica: {
                    ...replica,
                    revoke: scopedTransport.revoke,
                } } : {}),
                docId,
                pageId,
                clientId: clientId(),
                authorUuid: authorUuid(),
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
                controller, relay: sessionTransport.baseUrl,
                closeScopedTransport: scopedTransport?.revoke,
                recoveryScope: scope?.relay === sessionTransport.baseUrl ? scope : null,
            }
        },
        [docId, pageId, replica],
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
        if (pageBlocked) return
        lastOpenedPage.current = pageKey
        // A cold open may have sized the sheet before the relay delivered its
        // ink. Include that ink on the first editable frame of a long page.
        const geo = controller.getPageGeometry()
        setCanvasPage(prev => prev?.controller === controller && !sameRect(prev.geo, geo)
            ? { ...prev, geo } : prev)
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
        live.__weftEditor = editor
        live.__weftController = controller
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
                // Open a library selection at the size of its page preview. Direct
                // links retain the writing zoom, and a saved camera wins in either case.
                const vp = editor.getViewportScreenBounds()
                const frame = fromLibrary ? librarySheetFrame(vp.w, vp.h, coverAspect ?? g.w / g.h) : null
                const z = frame ? frame.width / g.w : vp.w <= 640 ? Math.min(0.6, Math.max(1, vp.w - 32) / g.w) : 0.6
                stopCamera = restorePageCamera(editor, relay, docId, pageId, {
                    x: vp.w / 2 / z - (g.x + g.w / 2),
                    y: (vp.w < 1280 ? 66 : 24) / z - g.y,
                    z,
                })
                // fresh page = fresh undo stack: never undo across a page
                // switch or undo the initial render into an empty page.
                editor.clearHistory()
                stopWorkerRegistration = registerNotebookWorker()
                setReadyController(controller)
            })
            .catch((e: unknown) => {
                if (cancelled || replica?.signal.aborted) return
                console.error('weft: session failed', e)
                setFatal({ controller, detail: String(e) })
            })
        return () => {
            cancelled = true
            if (grow) clearInterval(grow)
            stopCamera?.()
            onController?.(null)
            stopWorkerRegistration?.()
            if (live.__weftController === controller && live.__weftEditor === editor) {
                delete live.__weftEditor
                delete live.__weftController
            }
            controller.dispose()
            closeScopedTransport?.()
        }
    }, [closeScopedTransport, controller, docId, editor, onController, pageId, pdfPreview, relay, replica])

    // Stable main-menu component identity (depends only on controller+pageId),
    // so the geo/meta-driven `components` rebuild below doesn't remount the
    // menu. MUST be declared BEFORE `components`, which references it.
    const WeftMainMenu = useMemo(() => weftMainMenu(controller, pageId), [controller, pageId])

    const components = useMemo(
        () => ({
            InFrontOfTheCanvas: () => <DetachedActions controller={controller} />,
            OnTheCanvas: CanvasPageChrome,
            QuickActions: null,
            ActionsMenu: null,
            // The toolbar hosts the SDK's style popover at every breakpoint.
            MenuPanel: () => <div className="wf-workspace-menu"><WeftMainMenu /></div>,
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
            StylePanel: WeftStylePanel,
            ZoomMenu: () => <WeftZoomMenu controller={controller} />,
            // main menu + a native .rm download (weft's own format).
            // Stable identity (see WeftMainMenu memo) so this doesn't remount
            // when geo/meta change.
            MainMenu: WeftMainMenu,
        }),
        [WeftMainMenu, controller],
    )

    const onPdfSize = useCallback((w: number, h: number) => {
        const current = controller.pdfPtSize
        if (current && Math.abs(current.w - w) < 0.5 && Math.abs(current.h - h) < 0.5) return
        controller.pdfPtSize = { w, h }
        const geo = controller.getPageGeometry()
        setCanvasPage(prev => prev?.controller === controller && !sameRect(prev.geo, geo)
            ? { ...prev, geo } : prev)
    }, [controller])
    const underlay = useMemo(() => canvasPage?.controller === controller
        ? { geo: canvasPage.geo, meta: canvasPage.meta, docId, onPdfSize, firstPreview: canvasPage.firstPreview, pdfPreview, loadTemplate }
        : null, [canvasPage, controller, docId, onPdfSize, pdfPreview, loadTemplate])

    return (
        <div
            className={`wf-editor-root wf-editor-surface fixed inset-0${switchingPage ? ' wf-editor-switching' : ''}`}
            data-testid="editor-root"
            ref={editorRoot}
            onClickCapture={(event) => {
                if (event.target instanceof Element && event.target.closest('.wf-focus-trigger, .tlui-focus-button')) {
                    focusTools.current = true
                }
            }}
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
            <NotebookNameContext.Provider value={notebookName}>
            <CanvasPageContext.Provider value={underlay}>
                <Tldraw
                    licenseKey={env.PUBLIC_TLDRAW_LICENSE_KEY || undefined}
                    {...weftRendererOptions}
                    options={editorOptions}
                    assetUrls={editorAssets}
                    onMount={setEditor}
                    components={components}
                    overrides={uiOverrides}
                    acceptedImageMimeTypes={ACCEPTED_IMAGE_MIME_TYPES}
                    acceptedVideoMimeTypes={NO_VIDEO}
                />
            </CanvasPageContext.Provider>
            </NotebookNameContext.Provider>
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
                        position: 'absolute',
                        inset: 0,
                        zIndex: 10000,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                    }}
                >
                    <div
                        style={{
                            width: 'min(480px, calc(100vw - 32px))',
                            padding: 28,
                            borderRadius: 'var(--wf-ui-radius)',
                            border: '1px solid var(--wf-line)',
                            background: 'var(--wf-control)',
                            color: 'var(--wf-secondary)',
                            fontFamily: 'var(--wf-ui-font)',
                            fontSize: 14,
                        }}
                    >
                        <p
                            style={{
                                fontFamily: 'var(--wf-ui-font)',
                                fontSize: 11,
                                letterSpacing: '0.14em',
                                textTransform: 'uppercase',
                                color: 'var(--wf-error)',
                                margin: 0,
                            }}
                        >
                            {openOffline ? 'Offline' : 'Error'}
                        </p>
                        <strong
                            style={{
                                display: 'block',
                                marginTop: 6,
                                fontFamily: 'var(--wf-ui-font)',
                                fontWeight: 700,
                                fontSize: 20,
                                color: 'var(--wf-ink)',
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
                                border: '1px solid var(--wf-line)',
                                background: 'var(--wf-quiet)',
                                fontFamily: 'var(--font-mono)',
                                fontSize: 12,
                                color: 'var(--wf-muted)',
                            }}
                        >
                            {openProblem}
                        </pre>
                        <a
                            href="/library"
                            style={{
                                display: 'inline-block',
                                marginTop: 16,
                                color: 'var(--wf-accent)',
                                textDecoration: 'none',
                            }}
                        >
                            ← Back to Library
                        </a>
                    </div>
                </div>
            ))}
            <div
                ref={dockRef}
                className="wf-dock"
                inert={pageBlocked}
                role="group"
                aria-label="Notebook controls"
            >
            {conflictDraft && (
                <div id="wf-device-text-conflict" data-testid="device-text-conflict" className="wf-panel">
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
            <HistoryPanel key={`${docId}/${pageId}`} docId={docId} pageId={pageId} />
            {underlay && (
                <TemplatePanel
                    docId={docId}
                    pageId={pageId}
                    current={underlay.meta.template ?? null}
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
            <button
                type="button"
                className="wf-dock-item wf-sync-toggle"
                aria-expanded={syncOpen || !!conflictDraft}
                aria-controls={conflictDraft ? 'wf-device-text-conflict' : syncOpen ? 'wf-sync-panel' : undefined}
                aria-describedby={tabletStale ? 'wf-tablet-status' : undefined}
                title={tabletStale ? 'Sync details · Tablet offline' : 'Sync details'}
                disabled={!!conflictDraft}
                onClick={() => {
                    if (!syncOpen) announceDockOpen('sync')
                    setSyncOpen(!syncOpen)
                }}
            >
                <span
                    className="wf-sync-dot"
                    aria-hidden="true"
                    data-tone={
                        conflictDraft || labelDrafts === 'failed' || syncDetail.state === 'held' || status === 'sync problem'
                            ? 'attention'
                            : status === 'synced' && labelDrafts === 'none'
                              ? 'synced'
                              : status === 'offline'
                                ? 'offline'
                                : 'working'
                    }
                />
                <span className="wf-sync-text" aria-live="polite">
                    {!conflictDraft && labelDrafts === 'none' && status === 'synced' && 'Cloud '}
                    <span data-testid="sync-status">{conflictDraft ? 'text needs review' : labelDrafts === 'failed' ? 'label save failed' : labelDrafts === 'saved' ? 'label draft saved' : labelDrafts === 'saving' ? 'saving label draft' : status}</span>
                    {!conflictDraft && localSnapshots.length > 0 && (
                        <span className="wf-draft-status">Snapshot draft saved locally</span>
                    )}
                </span>
                {tabletStale && (
                    <span className="wf-tablet-indicator" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
                            <path d="M7 14V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v11m-10 2v1a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2M3 20 21 4" />
                        </svg>
                        <span className="wf-tablet-caption">{tabletStale === 'a tablet offline' ? 'A tablet offline' : 'Tablet offline'}</span>
                    </span>
                )}
                {!conflictDraft && <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 9 6 6 6-6" />
                </svg>}
            </button>
            {tabletStale !== '' && (
                <span
                    id="wf-tablet-status"
                    data-testid="tablet-status"
                    className="wf-tablet-status"
                    role="status"
                >
                    {tabletStale}
                </span>
            )}
            {syncOpen && !conflictDraft && (
                <DockPanel panel="sync" title="Sync details">
                    <div className="wf-panel-body" style={panelProse}>
                        {syncDetail.state === 'synced' && labelDrafts === 'none' && (
                            <p>
                                <strong className="wf-sync-detail-label">Cloud synced</strong>
                                This browser has no edits waiting to upload. Check the tablet to confirm its saved edits.
                            </p>
                        )}
                        {tabletStale && <p className="wf-tablet-detail">
                            <strong className="wf-sync-detail-label">{tabletStale === 'a tablet offline' ? 'A tablet is offline.' : 'Tablet offline.'}</strong>
                            Last contact was over a minute ago.
                        </p>}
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
                </DockPanel>
            )}
            </div>
        </div>
    )
}
