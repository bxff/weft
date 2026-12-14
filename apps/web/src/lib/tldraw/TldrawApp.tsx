import { PaperProInk } from './PaperProInk'

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type React from 'react'
import { createPortal } from 'react-dom'
import { Eye, EyeOff } from 'lucide-react'
import { env } from '$env/dynamic/public'
import { editorAssets } from './editor-assets'
import { ProjectionFontLoader } from './projection-fonts'
import {
    ArrowDownToolbarItem,
    ArrowLeftToolbarItem,
    ArrowRightToolbarItem,
    ArrowToolbarItem,
    ArrowUpToolbarItem,
    AssetToolbarItem,
    CheckBoxToolbarItem,
    CloudToolbarItem,
    CommandPaletteActionGroup,
    CommandPaletteArrangeGroup,
    CommandPaletteEditGroup,
    CommandPaletteExportGroup,
    CommandPaletteHelpGroup,
    CommandPalettePreferencesGroup,
    CommandPaletteSelectionGroup,
    CommandPaletteStylesGroup,
    CommandPaletteToolsGroup,
    CommandPaletteViewGroup,
    DefaultCommandPalette,
    DefaultImageToolbar,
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
    NoteToolbarItem,
    OvalToolbarItem,
    RectangleToolbarItem,
    RhombusToolbarItem,
    SelectToolbarItem,
    renderHtmlFromRichText,
    StarToolbarItem,
    TextToolbarItem,
    Tldraw,
    type TldrawOptions,
    TldrawUiButton,
    TldrawUiButtonIcon,
    TldrawUiButtonLabel,
    TldrawUiDropdownMenuContent,
    TldrawUiDropdownMenuRoot,
    TldrawUiDropdownMenuTrigger,
    TldrawUiMenuActionItem,
    TldrawUiMenuContextProvider,
    TldrawUiMenuGroup,
    TldrawUiMenuItem,
    TldrawUiMenuToolItem,
    TldrawUiMenuSubmenu,
    TldrawUiToolbarButton,
    TrapezoidToolbarItem,
    TriangleToolbarItem,
    XBoxToolbarItem,
    useActions,
    useEditor,
    useReadonly,
    useValue,
    type Editor,
    type TLShape,
    type TLUiCommandPaletteProps,
    type TLUiKeyboardShortcutsDialogProps,
    type TLUiOverrides,
} from 'tldraw'

const controllers = new WeakMap<Editor, StudioController>()

// The SDK keeps this callback for the lifetime of the editor, across page switches.
function getShapeVisibility(shape: TLShape, editor: Editor): 'hidden' | 'inherit' {
    return controllers.get(editor)?.isLayerHidden(shape.id) ? 'hidden' : 'inherit'
}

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
        delete tools.frame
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
        delete actions['image-replace']
        // Alt+Right would create an SDK page outside this notebook.
        delete actions['change-page-next']
        delete actions['change-page-prev']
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
import { canPaste, PAPER_PRO_SCREEN_WIDTH, StudioController, type DeviceTextConflict, type NotebookPage, type PageGeometry } from './controller'
import { setDeviceTextCommit } from './DeviceTextShapeUtil'
import { DeviceRichTextToolbar } from './DeviceTextToolbar'
import { pageWidthCamera, restorePageCamera } from './page-camera'
import { weftRendererOptions } from './renderer-options'
import { useInteracting } from './use-interacting'
import { NotebookPanel, useNotebookPanel } from './NotebookPanel'
import { useTemplates } from './TemplatePanel'
import { panelProse } from './panel-styles'
import { RM_SCALE } from '@weft/rm-ink'

const editorOptions: Partial<TldrawOptions> = {
    ...weftRendererOptions.options,
    actionShortcutsLocation: 'toolbar',
    maxPages: 1,
    onBeforeCopyToClipboard: ({ operation, content }) =>
        operation === 'cut' && !canPaste(content) ? false : content,
}

const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, monospace"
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
            <NoteToolbarItem />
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

// Native photos have rectangular texture coordinates, with no mask, alt
// text or replace-in-place operation. Offer the same edits in both menus.
function PhotoToolbar() {
    const editor = useEditor()
    const actions = useActions()
    const readonly = useReadonly()
    const cropping = useValue('cropping', () => editor.isIn('select.crop'), [editor])
    return (
        <DefaultImageToolbar>
            {cropping ? (
                <TldrawUiToolbarButton type="icon" title="Confirm" data-testid="tool.image-crop-confirm"
                    onClick={() => { editor.setCroppingShape(null); editor.setCurrentTool('select.idle') }}>
                    <TldrawUiButtonIcon small icon="check" />
                </TldrawUiToolbarButton>
            ) : <>
                {!readonly && <TldrawUiToolbarButton type="icon" title="Crop image" data-testid="tool.image-crop"
                    onClick={() => actions['crop-image']!.onSelect('image-toolbar')}>
                    <TldrawUiButtonIcon small icon="crop" />
                </TldrawUiToolbarButton>}
                <TldrawUiToolbarButton type="icon" title="Download original" data-testid="tool.image-download"
                    onClick={() => actions['download-original']!.onSelect('image-toolbar')}>
                    <TldrawUiButtonIcon small icon="download" />
                </TldrawUiToolbarButton>
            </>}
        </DefaultImageToolbar>
    )
}

function WeftCommandPalette(props: TLUiCommandPaletteProps) {
    return (
        <DefaultCommandPalette {...props}>
            <CommandPaletteSelectionGroup />
            <CommandPaletteArrangeGroup />
            <TldrawUiMenuActionItem actionId="crop-image" />
            <CommandPaletteStylesGroup />
            <CommandPaletteEditGroup />
            <CommandPaletteViewGroup />
            <CommandPaletteExportGroup />
            <CommandPaletteToolsGroup />
            <CommandPalettePreferencesGroup />
            <CommandPaletteHelpGroup />
            <CommandPaletteActionGroup />
        </DefaultCommandPalette>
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
function weftMainMenu(controller: StudioController, pageId: string, target?: HTMLElement, templates?: boolean) {
    return function WeftMainMenu() {
        const editor = useEditor()
        const [, setLayersOpen] = useNotebookPanel('layers')
        const [, setTemplatesOpen] = useNotebookPanel('template')
        if (!target) return null
        const notebookActions = (
            <>
                <TldrawUiMenuItem id="fit-notebook-width" label="Fit page width" readonlyOk
                    onSelect={() => {
                        editor.setCamera(pageWidthCamera(editor, controller.getPageGeometry()), { immediate: true })
                    }} />
                <TldrawUiMenuItem id="layers" label="Layers" readonlyOk onSelect={() => setLayersOpen(true)} />
                {templates && <TldrawUiMenuItem id="template" label="Page templates" onSelect={() => setTemplatesOpen(true)} />}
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
                                    onSelect={async () => {
                                        const bytes = await controller.exportRmBytes()
                                        if (bytes) downloadBytes(bytes, `${pageId}.rm`, 'application/octet-stream')
                                    }}
                                />
                            </TldrawUiMenuSubmenu>
                            {notebookActions}
                        </TldrawUiMenuGroup>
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

function PageChrome({ geo, visiblePdf, template }: { geo: PageGeometry; visiblePdf?: string | undefined; template?: string | undefined }) {
    const [failed, setFailed] = useState(false)
    return (
        <>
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
            {template && <img src={template} alt="" draggable={false} data-testid="template-underlay"
                style={{ position: 'absolute', left: geo.x, top: geo.y, width: geo.w, height: geo.h,
                    maxWidth: 'none', opacity: 0.9, pointerEvents: 'none' }} />}
            {visiblePdf && (
                <img
                    src={visiblePdf}
                    alt=""
                    data-testid="pdf-underlay"
                    draggable={false}
                    onError={() => setFailed(true)}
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
            {failed && <div role="alert" style={{ position: 'absolute', left: geo.x, top: geo.y }}>
                Couldn’t display this PDF page.
            </div>}
        </>
    )
}

const CanvasPageContext = createContext<React.ComponentProps<typeof PageChrome> | null>(null)
const InkControllerContext = createContext<StudioController | null>(null)

function CanvasPageChrome() {
    const page = useContext(CanvasPageContext)
    const controller = useContext(InkControllerContext)
    const blank = !!page && !!controller?.hasBlankInkPage()
    return <>
        {page && <PageChrome {...page} />}
        {controller && (!page || blank) &&
            <PaperProInk controller={controller} confirmedBlank={blank} />}
        {page && <TabletWidthGuides geo={page.geo} />}
    </>
}

/** Layer list: visibility eyes + active-layer selection + add. */
function LayersPanel({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    const [open, setOpen] = useNotebookPanel('layers')
    const [layers, setLayers] = useState<ReturnType<StudioController['listLayers']>>([])
    useEffect(() => {
        const refresh = () => setLayers(controller.listLayers())
        controller.onLayersChanged = refresh
        refresh()
        return () => { controller.onLayersChanged = null }
    }, [controller])

    const hidden = !open && layers.every(layer => !layer.visible) ? layers.find(layer => layer.active) : undefined
    return <>
        {hidden && (
            <button type="button" className="fixed top-[calc(var(--wf-chrome-top)+48px)] left-1/2 -translate-x-1/2
                cursor-pointer rounded-md bg-gray-0 px-2 py-1 whitespace-nowrap max-sm:mt-10"
                onClick={() => void controller.setLayerVisible(hidden.ref, true).catch(() => {})}>
                All layers hidden. <span className="underline">Show active layer</span>
            </button>
        )}
        <NotebookPanel id="layers" title="Layers">
            <div className="tlui-menu__group tlui-scrollable wf-layer-list">
                {layers.length === 0 && <div className="wf-dock-message" role="status">Loading layers…</div>}
                {[...layers].reverse().map((layer) => (
                    <div key={layer.key} className="wf-layer-row" data-active={layer.active}>
                        <TldrawUiButton type="menu" aria-pressed={layer.active} data-testid={`layer-row-${layer.label}`}
                            onClick={() => {
                                controller.setActiveLayer(layer.ref)
                                if (!layer.visible) void controller.setLayerVisible(layer.ref, true).catch(() => {})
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
    </>
}

function DetachedActions({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    // Any visible detached shape on the page surfaces the bar, even an unselected
    // one. The surviving tablet ink renders on top of the ghost, so a click
    // usually selects loose ink, and a selection-gated bar becomes unreachable
    // exactly when it is needed.
    const detachedIds = useValue(
        'detached-on-page',
        () =>
            editor
                .getCurrentPageShapes()
                .filter((s) => (s.meta as { detached?: boolean })?.detached && !editor.isShapeHidden(s))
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
    pageId: string
    notebook: NotebookPage
    onController: (controller: StudioController | null) => void
    menuTarget?: HTMLElement | undefined
    suspended?: boolean
}

const fonts = new ProjectionFontLoader(editorAssets.fonts)

export function TldrawApp({ pageId, notebook, onController, menuTarget, suspended }: TldrawAppProps) {
    const [failure, setFailure] = useState('')
    const preview = !!notebook.preview
    const [hiddenText, setHiddenText] = useState(false)
    const [conflictDraft, setConflict] = useState<DeviceTextConflict | null>(null)
    const [draftCopied, setDraftCopied] = useState(false)
    const [canvasPage, setCanvasPage] = useState<PageGeometry | null>(null)
    const [editor, setEditor] = useState<Editor | null>(null)
    const controller = useMemo(() => new StudioController({
        // Tabs can share a native author, but their object edits need
        // different tie breakers when both observe the same timestamp.
        notebook, clientId: crypto.randomUUID(),
        fonts,
        onHiddenText: setHiddenText,
        onDeviceTextConflict: draft => {
            setConflict(draft)
            setDraftCopied(false)
        },
    }), [notebook])
    const pageBlocked = !canvasPage || !!failure
    // Native text remains in the editor until onEditEnd commits the paragraph.
    const typing = useValue('editing device text', () => editor?.getEditingShapeId() === 'shape:device-text', [editor])
    useEffect(() => notebook.editingText?.(typing), [notebook, typing])

    // A History preview has its own read-only canvas. Keep the original
    // SDK history intact without letting global shortcuts edit the page.
    useLayoutEffect(() => {
        if (!editor || !suspended) return
        editor.blur()
        editor.updateInstanceState({ isReadonly: true })
        return () => {
            if (!editor.isDisposed) editor.updateInstanceState({ isReadonly: false })
        }
    }, [editor, suspended])

    // Carry only drawing preferences between pages, never shapes or Undo.
    useLayoutEffect(() => {
        const tools = notebook.tools
        if (!editor || !tools) return
        if (tools.saved) {
            const { tool, ...styles } = tools.saved
            editor.updateInstanceState(styles)
            if (editor.getStateDescendant(tool)) editor.setCurrentTool(tool)
        }
        return () => {
            const { stylesForNextShape, opacityForNextShape, isToolLocked } = editor.getInstanceState()
            tools.saved = { stylesForNextShape, opacityForNextShape, isToolLocked, tool: editor.getCurrentToolId() }
        }
    }, [editor, notebook])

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

    useEffect(() => {
        if (!editor) return
        onController(controller)
        controllers.set(editor, controller)
        setDeviceTextCommit(editor, {
            canEdit: () => controller.canEditDeviceText,
            start: () => controller.startDeviceTextEdit(),
            commit: (richText) => void controller.commitDeviceText(richText).catch(() => {}),
        })
        let cancelled = false
        let stopCamera: (() => void) | undefined
        let grow: ReturnType<typeof setInterval> | undefined
        void controller.start(editor).then(started => {
            if (!started || cancelled) return
            const geo = controller.getPageGeometry()
            stopCamera = restorePageCamera(editor, notebook.camera, () => {
                const limit = notebook.preview === 'fit' ? (editor.getViewportScreenBounds().h - 32) / geo.h : 0.6
                return pageWidthCamera(editor, geo, limit)
            })
            controller.initialCameraReady.set(true)
            editor.clearHistory()
            if (notebook.preview) {
                editor.updateInstanceState({ isReadonly: true })
                editor.setCurrentTool('hand')
            }
            setCanvasPage(geo)
            const updateBounds = () => {
                const next = controller.getPageGeometry()
                setCanvasPage(prev => prev && sameRect(prev, next) ? prev : next)
            }
            controller.onMetaChanged = updateBounds
            grow = setInterval(updateBounds, 2000)
            if (!notebook.preview) notebook.ready?.()
        }).catch(() => {
            if (!cancelled) setFailure('Couldn’t open this page.')
        })
        return () => {
            cancelled = true
            stopCamera?.()
            clearInterval(grow)
            onController(null)
            controllers.delete(editor)
            controller.dispose()
        }
    }, [controller, editor, notebook, onController])

    const WeftMainMenu = useMemo(() => weftMainMenu(controller, pageId, menuTarget, !!notebook.templates), [controller, pageId, menuTarget, notebook])

    const components = useMemo(
        () => ({
            InFrontOfTheCanvas: preview ? null : () => <DetachedActions controller={controller} />,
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
            ImageToolbar: PhotoToolbar,
            CommandPalette: WeftCommandPalette,
            KeyboardShortcutsDialog: WeftKeyboardShortcutsDialog,
            // The notebook header supplies the editor menu.
            MenuPanel: null,
        }),
        [controller, preview],
    )

    const { image, panel } = useTemplates(notebook.templates, canvasPage)
    const underlay = useMemo(() => canvasPage && { geo: canvasPage, visiblePdf: notebook.paper?.data, template: image },
        [canvasPage, notebook, image])
    const textNotice = hiddenText && (
        <div role="status" className="wf-panel">
            <div className="wf-panel-body" style={panelProse}>
                This page has too many text edits to display Device text. The text stays in the .rm file.
            </div>
        </div>
    )
    const dock = (
        <div className="wf-dock" role="document" inert={pageBlocked}>
        {conflictDraft && (
            <div data-testid="device-text-conflict" className="wf-panel">
                <div role="alert" className="wf-panel-head">
                    {conflictDraft.problem ? 'Couldn’t save device text' : 'Device text changed'}
                </div>
                <div className="wf-panel-body" style={panelProse}>
                    <p>{conflictDraft.problem ?? 'Another device or tab changed this text. Copy your draft before discarding it, then reapply the edits you want.'}</p>
                    <p>This draft isn’t saved on this device. Copy it before closing this tab.</p>
                    <textarea
                        aria-label="Your unsaved device text"
                        readOnly
                        value={conflictDraft.text}
                        onFocus={(event) => event.currentTarget.select()}
                    />
                    <div>
                        {conflictDraft.editable && (
                            <button type="button" onClick={() => controller.editDeviceTextDraft()}>Edit draft</button>
                        )}{' '}
                        <button type="button" onClick={() => void copyConflictDraft()}>
                            {draftCopied ? 'Copied' : 'Copy draft'}
                        </button>{' '}
                        <button type="button" onClick={() => controller.useCurrentDeviceText()}>
                            Discard my draft
                        </button>
                    </div>
                </div>
            </div>
        )}
        {textNotice}
        <LayersPanel controller={controller} />
        {panel}
        </div>
    )

    return (
        <div
            className="wf-editor-surface fixed inset-0"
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
                    getShapeVisibility={getShapeVisibility}
                    options={editorOptions}
                    assetUrls={editorAssets}
                    onMount={setEditor}
                    hideUi={preview}
                    components={components}
                    overrides={uiOverrides}
                    acceptedImageMimeTypes={ACCEPTED_IMAGE_MIME_TYPES}
                    acceptedVideoMimeTypes={NO_VIDEO}
                >
                    {/* SDK layout slots unmount in focus mode. Notebook actions
                        and save status stay accessible through our header. */}
                    {!preview && !pageBlocked && <><WeftMainMenu />{dock}</>}
                    {preview && textNotice && <div className="wf-dock">{textNotice}</div>}
                </Tldraw>
            </CanvasPageContext.Provider>
            </InkControllerContext.Provider>
            </div>
            {failure ? (
                <div role="alert" className="wf-editor-opening wf-editor-surface z-[10000]">
                    <span>{failure}</span>
                    {['ink', 'overlay'].map(name => (
                        <button key={name} className="wf-link" onClick={async () => {
                            const bytes = await notebook.asset(name).catch(() => undefined)
                            if (!notebook.current()) return
                            if (bytes) downloadBytes(bytes, pageId + (name === 'ink' ? '.rm' : '.json'), 'application/octet-stream')
                            else notebook.status({ error: 'Couldn’t download this file.' })
                        }}>{name === 'ink' ? 'Download .rm' : 'Download shapes'}</button>
                    ))}
                    <a className="wf-link" href="/library">Back to library</a>
                </div>
            ) : pageBlocked && (
                <div role="status" className="wf-editor-opening wf-editor-surface z-[10000]">
                    <span>Opening this page</span>
                </div>
            )}
        </div>
    )
}
