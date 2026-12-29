import { hasUnresolvedLayer } from '@weft/sync-engine'
import { downloadBytes } from '../download'
import { PaperProInk } from './PaperProInk'
import { PaperProPreview } from './PaperProPreview'
import { extractPlainText } from './shape-projection'
import { DeviceTextDraft } from './DeviceTextDraft'
import { DetachedActions } from './DetachedActions'

import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { createPortal } from 'react-dom'
import { Eye, EyeOff } from 'lucide-react'
import { env } from '$env/dynamic/public'
import { editorAssets } from './editor-assets'
import { ProjectionFontLoader } from './projection-fonts'
import {
    AccessibilityMenu,
    ArrowDownToolbarItem,
    ArrowLeftToolbarItem,
    ArrowRightToolbarItem,
    ArrowToolbarItem,
    ArrowUpToolbarItem,
    AssetToolbarItem,
    CheckBoxToolbarItem,
    CloudToolbarItem,
    CommandPaletteActionGroup,
    CommandPaletteMenuItem,
    CommandPaletteArrangeGroup,
    CommandPaletteEditGroup,
    CommandPaletteExportGroup,
    CommandPaletteHelpGroup,
    CommandPalettePreferencesGroup,
    CommandPaletteSelectionGroup,
    CommandPaletteStylesGroup,
    CommandPaletteToolsGroup,
    computed,
    createTLCurrentUser,
    DefaultCommandPalette,
    DefaultImageToolbar,
    DefaultKeyboardShortcutsDialog,
    DefaultKeyboardShortcutsDialogContent,
    DefaultToolbar,
    DiamondToolbarItem,
    EditSubmenu,
    ExportFileContentSubMenu,
    ExtrasGroup,
    DrawToolbarItem,
    EllipseToolbarItem,
    EraserToolbarItem,
    getUserPreferences,
    HandToolbarItem,
    HeartToolbarItem,
    HexagonToolbarItem,
    HighlightToolbarItem,
    InputModeMenu,
    KeyboardShortcutsMenuItem,
    LanguageMenu,
    LaserToolbarItem,
    LineToolbarItem,
    NoteToolbarItem,
    OvalToolbarItem,
    RectangleToolbarItem,
    RhombusToolbarItem,
    SelectToolbarItem,
    setUserPreferences,
    renderHtmlFromRichText,
    StarToolbarItem,
    TextToolbarItem,
    ToggleDebugModeItem,
    ToggleDynamicSizeModeItem,
    ToggleEdgeScrollingItem,
    ToggleFocusModeItem,
    ToggleGridItem,
    TogglePasteAtCursorItem,
    ToggleSnapModeItem,
    ToggleToolLockItem,
    ToggleTooltipsItem,
    ToggleWrapModeItem,
    Tldraw,
    type TldrawOptions,
    TldrawUiButton,
    TldrawUiButtonIcon,
    TldrawUiButtonLabel,
    TldrawUiDropdownMenuContent,
    TldrawUiDropdownMenuItem,
    TldrawUiDropdownMenuRoot,
    TldrawUiDropdownMenuTrigger,
    TldrawUiMenuContextProvider,
    TldrawUiMenuGroup,
    TldrawUiMenuItem,
    TldrawUiMenuToolItem,
    TldrawUiMenuSubmenu,
    TldrawUiToolbarButton,
    TldrawUiTranslationProvider,
    TrapezoidToolbarItem,
    ViewSubmenu,
    TriangleToolbarItem,
    XBoxToolbarItem,
    useActions,
    useCurrentTranslation,
    useDialogs,
    useEditor,
    useReadonly,
    useToasts,
    useValue,
    type Editor,
    type TLShape,
    type TLUiCommandPaletteProps,
    type TLUiKeyboardShortcutsDialogProps,
    type TLUiOverrides,
} from 'tldraw'

const controllers = new WeakMap<Editor, StudioController>()

// Keep paper light across tabs without changing the stored SDK theme.
const lightUser = createTLCurrentUser({
    userPreferences: computed('weftLightPreferences', () => ({
        ...getUserPreferences(),
        colorScheme: 'light' as const,
    })),
    setUserPreferences: preferences => {
        const { colorScheme } = getUserPreferences()
        if (colorScheme === undefined) {
            const { colorScheme: _theme, ...rest } = preferences
            setUserPreferences(rest)
        } else setUserPreferences({ ...preferences, colorScheme })
    },
})

// The SDK keeps this callback for the lifetime of the editor, across page switches.
function getShapeVisibility(shape: TLShape, editor: Editor): 'hidden' | 'inherit' {
    return shape.meta.detached || controllers.get(editor)?.isLayerHidden(shape.id) ? 'hidden' : 'inherit'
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
        delete actions['crop-image']
        // Frame selection also has its own shortcut and palette entry. Only
        // groups can round-trip as editable containers in the page overlay.
        delete actions['frame-selection']
        delete actions['toggle-frame']
        delete actions['remove-frame']
        delete actions['fit-frame-to-content']
        // toggle-group and the menu both consult the final group action.
        const group = actions.group!
        actions.group = { ...group, isEnabled: current =>
            (group.isEnabled?.(current) ?? true) && (controllers.get(current)?.canGroupInLayerOrder() ?? true) }
        // Alt+Right would create an SDK page outside this notebook.
        delete actions['change-page-next']
        delete actions['change-page-prev']
        delete actions['toggle-dark-mode']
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

const guestOverrides: TLUiOverrides = {
    ...uiOverrides,
    actions(editor, actions, helpers) {
        delete actions['edit-link']
        return uiOverrides.actions!(editor, actions, helpers)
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

// Paper Pro validates unit-square texture coordinates and paints the entire
// registered bitmap. Fractional texture coordinates can lose the placement.
function PhotoToolbar() {
    const actions = useActions()
    const readonly = useReadonly()
    const { addToast } = useToasts()
    return (
        <DefaultImageToolbar>
            {!readonly && <TldrawUiToolbarButton type="icon" title="Why cropping is unavailable" data-testid="tool.image-crop-info"
                onClick={() => addToast({
                    title: 'Paper Pro needs the full image',
                    description: 'A saved crop can make the photo disappear on the tablet. Crop it before adding it to the page.',
                })}>
                <TldrawUiButtonIcon small icon="crop" />
            </TldrawUiToolbarButton>}
            <TldrawUiToolbarButton type="icon" title="Download original" data-testid="tool.image-download"
                onClick={() => actions['download-original']!.onSelect('image-toolbar')}>
                <TldrawUiButtonIcon small icon="download" />
            </TldrawUiToolbarButton>
        </DefaultImageToolbar>
    )
}

function WeftMainMenuContent() {
    return (
        <>
            <TldrawUiMenuGroup id="basic">
                <EditSubmenu />
                <ViewSubmenu />
                <ExportFileContentSubMenu />
                <ExtrasGroup />
            </TldrawUiMenuGroup>
            <TldrawUiMenuGroup id="preferences">
                <TldrawUiMenuSubmenu id="preferences" label="menu.preferences">
                    <TldrawUiMenuGroup id="preferences-actions">
                        <ToggleSnapModeItem />
                        <ToggleToolLockItem />
                        <ToggleGridItem />
                        <ToggleWrapModeItem />
                        <ToggleFocusModeItem />
                        <ToggleEdgeScrollingItem />
                        <ToggleDynamicSizeModeItem />
                        <TogglePasteAtCursorItem />
                        <ToggleTooltipsItem />
                        <ToggleDebugModeItem />
                    </TldrawUiMenuGroup>
                    <TldrawUiMenuGroup id="user-interface-submenus">
                        <AccessibilityMenu />
                        <InputModeMenu />
                    </TldrawUiMenuGroup>
                </TldrawUiMenuSubmenu>
                <LanguageMenu />
                <KeyboardShortcutsMenuItem />
                <CommandPaletteMenuItem />
            </TldrawUiMenuGroup>
        </>
    )
}

function WeftCommandPaletteViewGroup() {
    return (
        <TldrawUiMenuGroup id="command-palette-view" label="menu.view">
            <CommandPaletteActionGroup group="view" />
        </TldrawUiMenuGroup>
    )
}

function WeftCommandPalette(props: TLUiCommandPaletteProps) {
    // The SDK skips registration of submenus with an empty label, including
    // their searchable children. Keep the other localized style commands.
    const { locale } = useCurrentTranslation()
    const styles = useMemo(() => ({
        [locale]: { 'style-panel.opacity': '' },
    }), [locale])
    return (
        <DefaultCommandPalette {...props}>
            <CommandPaletteSelectionGroup />
            <CommandPaletteArrangeGroup />
            <TldrawUiTranslationProvider locale={locale} overrides={styles}>
                <CommandPaletteStylesGroup />
            </TldrawUiTranslationProvider>
            <CommandPaletteEditGroup />
            <WeftCommandPaletteViewGroup />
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

// Derive this from the saved source as well as fresh edits. On reopen the
// browser can restore accepted ink without measuring the glyphs again.
function canvasTextNotice(editor: Editor) {
    const labels = editor.getCurrentPageShapes().some(shape =>
        !shape.meta.detached && (shape.type === 'text' || shape.type === 'geo' ||
            shape.type === 'arrow' || shape.type === 'note') && extractPlainText(shape.props).trim())
    return labels ? 'Canvas text becomes pen strokes on the tablet. Edit the text in Weft. Color emoji and symbols use one ink color and can lose detail.' : ''
}

function NativeDownload({ download }: { download: () => void }) {
    const editor = useEditor()
    const notice = useId()
    const text = useValue('canvas text notice', () => canvasTextNotice(editor), [editor])
    // Subscribe only while the File submenu is mounted, including shapes in
    // groups and on hidden layers. Detached sources are hidden by Weft.
    const faded = useValue('browser opacity', () => editor.getCurrentPageShapes().some(shape =>
        shape.opacity < 1 && !shape.meta.detached && !shape.meta.rmBrush &&
        shape.type !== 'device-text' && shape.type !== 'pdf-highlight'), [editor])
    return <>
        <TldrawUiDropdownMenuItem>
            <TldrawUiButton type="menu" data-testid="main-menu.export-rm" onClick={download}
                aria-describedby={faded || text ? notice : undefined}>
                <TldrawUiButtonLabel>Download .rm (reMarkable)</TldrawUiButtonLabel>
            </TldrawUiButton>
        </TldrawUiDropdownMenuItem>
        {(faded || text) && <div id={notice} role="note" style={{ padding: '4px 10px 8px', maxWidth: 232, whiteSpace: 'normal', lineHeight: 1.4 }}>
            {faded && <div>Shape and group opacity only affect the browser. The tablet and .rm file keep the original ink and photos, even at 0%.</div>}
            {text && <div>{text}</div>}
        </div>}
    </>
}

/** The default main menu plus a "Download .rm" item: the native reMarkable v6
 *  page file, alongside tldraw's PNG/SVG/JSON exports. */
function weftMainMenu(controller: StudioController, notebook: NotebookPage, pageId: string, target?: HTMLElement, templates?: boolean) {
    return function WeftMainMenu({ template }: { template?: string | undefined }) {
        const { addDialog } = useDialogs()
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
                                <TldrawUiMenuItem id="paper-pro-preview" label="Paper Pro preview" readonlyOk
                                    onSelect={() => void addDialog({
                                        id: 'paper-pro-preview',
                                        component: () => <PaperProPreview {...{ controller, notebook, template }} textNotice={canvasTextNotice(editor)} />,
                                    })} />
                                <NativeDownload download={async () => {
                                    const bytes = await controller.exportRmBytes()
                                    if (bytes) downloadBytes(bytes, `${pageId}.rm`, 'application/octet-stream')
                                }} />
                            </TldrawUiMenuSubmenu>
                            {notebookActions}
                        </TldrawUiMenuGroup>
                        <WeftMainMenuContent />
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
    if (!interacting) return null
    const half = (geo.templateSize?.[0] ?? PAPER_PRO_SCREEN_WIDTH) * RM_SCALE / 2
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
        {controller.canChangeLayers && hidden && (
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
                        {controller.canChangeLayers && <TldrawUiButton type="icon" data-testid={`layer-eye-${layer.label}`}
                            aria-label={`${layer.visible ? 'Hide' : 'Show'} ${layer.label}`}
                            tooltip={`${layer.visible ? 'Hide' : 'Show'} ${layer.label}`}
                            onClick={() => void controller.setLayerVisible(layer.ref, !layer.visible).catch(() => {})}>
                            {layer.visible ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
                        </TldrawUiButton>}
                    </div>
                ))}
            </div>
            {controller.canChangeLayers && <div className="tlui-menu__group">
                <TldrawUiButton type="menu" data-testid="layer-add" disabled={layers.length === 0}
                    onClick={() => void controller.createLayer(`Layer ${layers.length + 1}`).catch(() => {})}>
                    <TldrawUiButtonLabel>New layer</TldrawUiButtonLabel>
                    <TldrawUiButtonIcon icon="plus" small />
                </TldrawUiButton>
            </div>}
        </NotebookPanel>
    </>
}

export interface TldrawAppProps {
    pageId: string
    notebook: NotebookPage
    onController: (controller: StudioController | null) => void
    menuTarget?: HTMLElement | undefined
    draftTarget?: HTMLElement | undefined
    suspended?: boolean
    inline?: boolean
    failed?: (message: string) => void
}

const fonts = new ProjectionFontLoader(editorAssets.fonts)

export function TldrawApp({ pageId, notebook: source, onController, menuTarget, draftTarget, suspended, inline, failed }: TldrawAppProps) {
    const [failure, setFailure] = useState('')
    const unresolved = useMemo(() => hasUnresolvedLayer(source.journal.doc), [source])
    const notebook = useMemo(() => unresolved && !source.preview ? { ...source, preview: true } : source, [source, unresolved])
    const preview = !!notebook.preview
    const [hiddenText, setHiddenText] = useState(false)
    const [unstableHeadings, setUnstableHeadings] = useState<number | 'blocked'>(0)
    const [conflictDraft, setConflict] = useState<DeviceTextConflict | null>(null)
    const [draftCopied, setDraftCopied] = useState(false)
    const discardedWhileReadOnly = useRef(false)
    const [canvasPage, setCanvasPage] = useState<PageGeometry | null>(null)
    const [editor, setEditor] = useState<Editor | null>(null)
    const controller = useMemo(() => new StudioController({
        // Tabs can share a native author, but their object edits need
        // different tie breakers when both observe the same timestamp.
        notebook, clientId: crypto.randomUUID(),
        fonts,
        onHiddenText: setHiddenText,
        onUnstableHeadings: setUnstableHeadings,
        onDeviceTextConflict: draft => {
            setConflict(draft)
            setDraftCopied(false)
        },
    }), [notebook])
    const pageBlocked = !canvasPage || !!failure
    // Report readiness only after React has installed the usable page. A
    // controller can exist while fonts, the camera or the page still fail.
    useLayoutEffect(() => {
        if (!pageBlocked) notebook.ready?.()
    }, [pageBlocked, notebook])
    // Native text remains in the editor until onEditEnd commits the paragraph.
    const typing = useValue('editing device text', () => editor?.getEditingShapeId() === 'shape:device-text', [editor])
    useEffect(() => notebook.editingText?.(typing), [notebook, typing])

    // A History preview has its own read-only canvas. Keep the original
    // SDK history intact without letting global shortcuts edit the page.
    useLayoutEffect(() => {
        // A new page can mount inside a modal switch. The SDK also blocks
        // its initial createShapes calls while read-only. Keep the surface
        // inert until it is populated, then suspend interactive editing.
        if (!editor || pageBlocked) return
        if (!suspended) {
            // SDK shape updates are ignored in read-only mode. Repaint the
            // existing journal text when the owner restores this notebook.
            if (discardedWhileReadOnly.current && !preview && notebook.current()) {
                discardedWhileReadOnly.current = false
                controller.syncDeviceTextShape()
            }
            return
        }
        editor.blur()
        editor.updateInstanceState({ isReadonly: true })
        return () => {
            if (editor.isDisposed) return
            editor.updateInstanceState({ isReadonly: preview })
            // The SDK registers shortcuts when focused. Waiting for the
            // next canvas click can lose the first shortcut after a dialog.
            // Leave DOM focus where the browser restored it.
            if (!preview) editor.focus({ focusContainer: false })
        }
    }, [editor, suspended, preview, pageBlocked, controller, notebook])

    // A pointer drag can leave DOM focus on the body while the SDK still
    // owns the interaction. Escape then misses its container listener and
    // pointer-up would commit the position the user tried to cancel.
    useLayoutEffect(() => {
        if (!editor || preview || suspended || pageBlocked) return
        const container = editor.getContainer()
        const doc = container.ownerDocument
        // A held key starts repeating on the refocused container. Mirror
        // the SDK's Escape latch and release it even if focus moves again.
        let held = false
        const release = () => {
            if (held) editor.inputs.keys.delete('Escape')
            held = false
        }
        const onKeyUp = (event: KeyboardEvent) => {
            if (event.key === 'Escape') release()
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.target !== doc.body || doc.activeElement !== doc.body ||
                event.defaultPrevented || event.repeat || event.isComposing || doc.body.isContentEditable ||
                editor.isDisposed || !notebook.current() || !editor.getIsFocused() || editor.getIsReadonly() ||
                !controller.isTransformingSelection(editor) || editor.getEditingShapeId() || editor.menus.getOpenMenus().length ||
                editor.wasEventAlreadyHandled(event) || doc.querySelector('dialog[open], [aria-modal="true"]')) return
            event.preventDefault()
            editor.markEventAsHandled(event)
            editor.cancel()
            if (doc.activeElement === doc.body) container.focus({ preventScroll: true })
            if (doc.activeElement === container && !editor.inputs.keys.has('Escape')) {
                held = true
                editor.inputs.keys.add('Escape')
            }
        }
        doc.addEventListener('keydown', onKeyDown)
        doc.addEventListener('keyup', onKeyUp, true)
        doc.defaultView?.addEventListener('blur', release)
        return () => {
            release()
            doc.removeEventListener('keydown', onKeyDown)
            doc.removeEventListener('keyup', onKeyUp, true)
            doc.defaultView?.removeEventListener('blur', release)
        }
    }, [controller, editor, notebook, preview, suspended, pageBlocked])

    // Carry only drawing preferences between pages, never shapes or Undo.
    useLayoutEffect(() => {
        const tools = notebook.tools
        if (!editor || !tools) return
        if (tools.saved) {
            const { tool, ...styles } = tools.saved
            editor.updateInstanceState({ ...styles, opacityForNextShape: 1 })
            if (tool !== 'frame' && editor.getStateDescendant(tool)) editor.setCurrentTool(tool)
        }
        return () => {
            const { stylesForNextShape, isToolLocked } = editor.getInstanceState()
            tools.saved = { stylesForNextShape, isToolLocked, tool: editor.getCurrentToolId() }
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
        }).catch(() => {
            if (cancelled) return
            const message = 'Couldn’t open this page.'
            setFailure(message)
            failed?.(message)
        })
        return () => {
            cancelled = true
            stopCamera?.()
            clearInterval(grow)
            onController(null)
            controllers.delete(editor)
            controller.dispose()
        }
    }, [controller, editor, notebook, onController, failed])

    const canChangeTemplate = !!notebook.templates && !('readOnly' in notebook.templates && notebook.templates.readOnly)
    const WeftMainMenu = useMemo(() => weftMainMenu(controller, notebook, pageId, menuTarget, canChangeTemplate),
        [controller, notebook, pageId, menuTarget, canChangeTemplate])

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

    const { image, savedImage, panel } = useTemplates(notebook.templates, canvasPage)
    const underlay = useMemo(() => canvasPage && { geo: canvasPage, visiblePdf: notebook.paper?.data, template: image },
        [canvasPage, notebook, image])
    const splitOrder = useValue('split layer order', () => controller.splitGroupOrder.get(), [controller])
    const textNotice = !conflictDraft && (hiddenText || unresolved || !!unstableHeadings || splitOrder) && (
        <div role="status" className="wf-panel">
            <div className="wf-panel-body" style={panelProse}>
                {unresolved && <div>This page is read-only because a layer’s author is missing or ambiguous. Some marks may be hidden. Reopen the page after syncing.</div>}
                {splitOrder && <div>Some objects cross reMarkable layers and overlap differently on the tablet. Ungroup them to restore the native order.</div>}
                {hiddenText && <div>This page has too many text edits to display Device text. The text stays in the .rm file.</div>}
                {!!unstableHeadings && <div>
                    {unstableHeadings === 'blocked'
                        ? 'reMarkable may turn headings into list items when it saves this page. Weft cannot safely remove the hidden list formatting from this text.'
                        : <>
                            reMarkable may turn {unstableHeadings === 1 ? 'a heading into a list item' : unstableHeadings + ' headings into list items'} when it saves this page.
                            {!preview && !suspended && !typing && <>
                                {' '}Remove hidden list formatting from these headings.{' '}
                                <button type="button" onClick={() => void controller.keepDeviceHeadings().catch(() => {})}>Keep headings</button>
                            </>}
                        </>}
                </div>}
            </div>
        </div>
    )
    const ownerTarget = draftTarget && conflictDraft && suspended && !preview && !pageBlocked && !notebook.sharedEditor && notebook.current()
        ? draftTarget : undefined
    const conflict = conflictDraft && (
        <DeviceTextDraft draft={conflictDraft} copied={draftCopied}
            copy={() => { if (notebook.current()) void copyConflictDraft() }}
            edit={suspended ? undefined : () => controller.editDeviceTextDraft()}
            discard={() => {
                if (!notebook.current()) return
                discardedWhileReadOnly.current = !!ownerTarget
                controller.useCurrentDeviceText()
            }} />
    )
    const dock = (
        <div className="wf-dock" role="document" inert={pageBlocked}>
        {!ownerTarget && conflict}
        {textNotice}
        <LayersPanel controller={controller} />
        {panel}
        </div>
    )

    return (
        <div
            className={'wf-editor-surface inset-0 ' + (inline ? 'absolute' : 'fixed')}
            data-testid="editor-root"
        >
            {ownerTarget && conflict && createPortal(conflict, ownerTarget)}
            <div
                style={{ position: 'absolute', inset: 0 }}
                inert={pageBlocked}
                onPointerUpCapture={event => {
                    // WebKit can leave focus on the body after selecting a label.
                    // tldraw handles arrow keys on its container. Leave inputs,
                    // dialogs and active text editors in control of their focus.
                    if (!editor || preview || suspended || pageBlocked || !event.isPrimary || event.button !== 0 ||
                        !(event.target instanceof Element) || !event.target.closest('.tl-canvas') ||
                        editor.getEditingShapeId()) return
                    const container = editor.getContainer()
                    const doc = container.ownerDocument
                    if (doc.activeElement === doc.body) container.focus({ preventScroll: true })
                }}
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
                    colorScheme="light"
                    user={lightUser}
                    {...weftRendererOptions}
                    getShapeVisibility={getShapeVisibility}
                    options={editorOptions}
                    assetUrls={editorAssets}
                    onMount={setEditor}
                    hideUi={preview}
                    components={components}
                    overrides={notebook.sharedEditor ? guestOverrides : uiOverrides}
                    acceptedImageMimeTypes={ACCEPTED_IMAGE_MIME_TYPES}
                    acceptedVideoMimeTypes={NO_VIDEO}
                >
                    {/* SDK layout slots unmount in focus mode. Notebook actions
                        and save status stay accessible through our header. */}
                    {!preview && !pageBlocked && <><WeftMainMenu template={savedImage} />{dock}</>}
                    {preview && textNotice && <div className="wf-dock">{textNotice}</div>}
                </Tldraw>
            </CanvasPageContext.Provider>
            </InkControllerContext.Provider>
            </div>
            {failure ? (
                <div role="alert" className="wf-editor-opening wf-editor-surface z-[10000]" style={inline ? { position: 'absolute' } : undefined}>
                    <span>{failure}</span>
                    {['ink', 'overlay'].map(name => (
                        <button key={name} className="wf-link" onClick={async () => {
                            const bytes = await notebook.asset(name).catch(() => undefined)
                            if (!notebook.current()) return
                            if (bytes) downloadBytes(bytes, pageId + (name === 'ink' ? '.rm' : '.json'), 'application/octet-stream')
                            else notebook.status({ error: 'Couldn’t download this file.' })
                        }}>{name === 'ink' ? 'Download .rm' : 'Download shapes'}</button>
                    ))}
                    {!inline && <a className="wf-link" href="/library">Back to library</a>}
                </div>
            ) : pageBlocked && (
                <div role="status" className="wf-editor-opening wf-editor-surface z-[10000]" style={inline ? { position: 'absolute' } : undefined}>
                    <span>Opening this page</span>
                </div>
            )}
        </div>
    )
}
