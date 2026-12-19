/**
 * Binds a tldraw Editor to an OfflineSession. Store changes project to
 * ink and apply as LocalOps. Journal refreshes use mergeRemoteChanges.
 */

import { readViewerInkArgb, paperProMaskColor, supportsPaperProInk, type NativeStroke } from '@weft/rm-ink/paper-pro'

import {
    AssetRecordType,
    createShapeId,
    toRichText,
    defaultHandleExternalTldrawContent,
    defaultHandleExternalTextContent,
    getDisplayValues,
    isShapeId,
    isEqual,
    Mat,
    T,
    getIndexBelow,
    getIndicesBetween,
    isPageId,
    type IndexKey,
    type PathBuilder,
    type TLContent,
    type TLInstance,
    type TLAssetId,
    type TLImageShape,
    type TLShapePartial,
    type Editor,
    type ShapeUtil,
    type TLDrawShape,
    type TLEventInfo,
    type TLShape,
    type TLShapeId,
    type TLRichText,
} from 'tldraw'
import {
    OfflineSession,
    hasLayer,
    itemRefKey,
    layerIdToRef,
    shapeOpacity,
    type InkTransform,
    type ItemRef,
    type LayerRef,
    type LocalOp,
    type OpVersion,
    type OverlayShape,
    type PaintPosition,
} from '@weft/sync-engine'
import {
    drawShapeToInk,
    decodeRmPointData,
    readRmPointData,
    penToBrush,
    penColorName,
    lineToDrawShape,
    textToGlyphParts,
    fillContours,
    walkPathCommands,
    pathBuilderCommands,
    flattenSvgD,
    polylineToPoints,
    mapToRmSpace,
    applyDashPattern,
    dottedDots,
    tldrawWidthToRmMarkerWidth,
    RM_SCALE,
    type InkStroke,
    type ShapeTransform,
    type GlyphPart,
} from '@weft/rm-ink'
import { TextHistory, pageText, requireTextLayout, PageTextError, RefResolver, type NativeReplacement, type NativePlacement } from '@weft/sync-engine'
import {
    crdtIdKey,
    type Point,
    diffCodePoints,
    planFormatEdits,
    rootTextCharPositions,
    paragraphStyleShadows,
    END_MARKER,
    Pen,
    PenColor,
    type Line,
    type SceneLineItemBlock,
    type Image,
    type Text,
} from '@weft/rm-format'
import {
    nodeKindForParagraph,
    paragraphsToRichText,
    richTextToLines,
    styleForNodeKind,
    isNativeIndentedPlain,
    listDepthForParagraph,
    type RichLine,
} from './device-text-richtext'
import { arrowRecordProps, restoreArrowLinks, unpackArrowProps } from './arrow-persistence'
import { textFromNode, canonicalRichText } from './richtext-plain'
import {
    nativeTextFontSpecs,
    canvasMeasure,
    layoutText,
    metricsFor,
    DEVICE_TEXT_LEFT_MARGIN_INK,
} from './text-metrics'
import { computeAnchorOffsets } from './text-anchor-layout'
import { imageTexture, imageVertices } from './image-texture'
import { CanvasHistory, guardHistory, isReplayingHistory } from './canvas-history'
import { canvasGroups, displayStack, validIndex } from './canvas-order'
import { maskLabel } from './label-mask'
import type { ProjectionFontLoader, ProjectionFamily, ProjectionFontKey } from './projection-fonts'
import { measureRichProjection, richProjection } from './richtext-projection'
import { atom, getPointsFromDrawSegments } from 'tldraw'
import { linearizeRootText, bytesToUuidLE, paragraphStyleWriteExtra } from '@weft/rm-format'

const EMPTY_PHOTO_SRC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
type AnchorOffset = { dx: number; dy: number }
const NO_ANCHOR: AnchorOffset = { dx: 0, dy: 0 }

function shapeAnchor(shape: TLShape): AnchorOffset {
    const { weftAnchorX, weftAnchorY } = shape.meta
    return {
        dx: typeof weftAnchorX === 'number' ? weftAnchorX : 0,
        dy: typeof weftAnchorY === 'number' ? weftAnchorY : 0,
    }
}

const STROKE_SIZES: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }
// One gesture can update content, opacity and paint order together. Retain
// the first stroke's metadata until completion and the original edit clocks
// across projection retries. Native moves use their original geometry instead.
type OverlayEdit = {
    kind: 'overlay'
    version: OpVersion
    layer: LayerRef | null
    projection: 'metadata' | 'drawing' | 'content' | 'deferred'
    index?: IndexKey
    opacity?: { opacity: number; opacityVersion: OpVersion }
    repaint?: boolean
}
type InkGesture = { kind: 'ink'; before: TLDrawShape | null; layer: LayerRef | null }
type Gesture = OverlayEdit | { kind: 'restore' } | { kind: 'image' } | { kind: 'order' } | InkGesture
type ShapeEdit = Gesture | { kind: 'delete'; version: OpVersion; interrupted: Gesture | undefined }

const SYNCABLE = new Set(['draw', 'geo', 'arrow', 'line', 'text', 'highlight', 'note', 'group'])

function penStyle({ rmTool, rmPenColor, rmThicknessScale, rmBrush }: TLShape['meta']) {
    if (typeof rmTool === 'number' && Object.hasOwn(Pen, rmTool) && penToBrush(rmTool) === rmBrush &&
        typeof rmPenColor === 'number' && Object.hasOwn(PenColor, rmPenColor) &&
        typeof rmThicknessScale === 'number' && Number.isFinite(rmThicknessScale)) {
        return { tool: rmTool, color: rmPenColor, thicknessScale: rmThicknessScale }
    }
}

// Cut must never delete a selection that this editor cannot paste.
export function canPaste({ assets, shapes }: TLContent) {
    return !assets.length && shapes.every(shape => {
        if (shape.meta.detached) return false
        if (!shape.meta.rmBrush) return shape.type === 'group' || SYNCABLE.has(shape.type)
        return shape.type === 'draw' && penStyle(shape.meta) && typeof shape.meta.rmPointData === 'string' &&
            readRmPointData(shape.meta.rmPointData)
    })
}

function overlayShapeType({ kind, props }: OverlayShape): TLShape['type'] {
    if (kind !== 'draw-native') return kind
    // Earlier highlights shared the draw tag but have no pen-only style fields.
    if (props && typeof props === 'object' && 'segments' in props &&
        !('dash' in props || 'fill' in props || 'isClosed' in props)) return 'highlight'
    return 'draw'
}

export type DeviceTextConflict = { text: string; richText: TLRichText; problem?: string; editable?: boolean }
type TextProjection = { state: symbol; richText: TLRichText }
type TextCommand = { richText: TLRichText } & ({ base: TextProjection | null } | { from: TLRichText })
type RootTextEdit = Omit<Extract<LocalOp, { type: 'edit-root-text' }>, 'type'>

function plainParagraph(line: RichLine) {
    return line.kind === 'paragraph' && (line.deviceStyle === null || line.deviceStyle === 0 || line.deviceStyle === 1) &&
        line.indentLevel === undefined && line.segments.every(segment => !segment.bold && !segment.italic)
}

export interface NotebookPage {
    tools?: {
        saved?: Pick<TLInstance, 'stylesForNextShape' | 'opacityForNextShape' | 'isToolLocked'> & { tool: string }
    } | undefined
    camera?: import('./page-camera').PageCamera | undefined
    templates?: {
        current: string
        readOnly?: boolean
        load(): Promise<Uint8Array | undefined>
        pick(name: string): void
        changed?: (name: string) => void
        refresh?: () => void
    } | undefined
    preview?: boolean | 'fit'
    sharedEditor?: boolean
    paper?: import('../pdf-render').PaperImage | undefined
    journal: import('@weft/sync-engine').PageJournal & {
        source?: import('../../../../../device/revisions/client').PageSource | undefined
    }
    current(): boolean
    asset(name: string): Promise<Uint8Array | undefined>
    status(message: 'saving' | 'saved' | { error: string }): void
    ready?(): void
    committed?(revision: string): void
    pendingText?(text: string, final?: boolean): Promise<void>
    hiddenShapes?(shapes: OverlayShape[]): void
    editingText?(active: boolean): void
}

export interface DetachedPreview {
    revision: string
    source: OverlayShape
    proposal: Extract<LocalOp, { type: 'upsert-shape' }>
    before: (InkStroke & { nativeColor: PenColor })[]
    after: InkStroke[]
}

export interface ControllerOptions {
    notebook: NotebookPage
    clientId: string
    fonts: ProjectionFontLoader
    onHiddenText?: (hidden: boolean) => void
    onDeviceTextConflict?: (draft: DeviceTextConflict | null) => void
}

export const PAPER_PRO_SCREEN_WIDTH = 1620
const PAPER_PRO_SCREEN_HEIGHT = 2160
const LEGACY_NOTEBOOK_WIDTH = 1404
const LEGACY_NOTEBOOK_HEIGHT = 1872
export interface PageGeometry {
    /** Writable page rect in tldraw page-space px. */
    x: number
    y: number
    w: number
    h: number
    /** Paper Pro centered-x convention. */
    centered: boolean
    templateSize?: [number, number]
}

/** EVIDENCE E17: ink units per PDF point (exact on Quran customZoom axes). */
export const PDF_INK_PER_PT = 227 / 72

function sameNativeLine(a: Line, b: Line): boolean {
    return a.tool === b.tool && a.color === b.color && a.thicknessScale === b.thicknessScale &&
        a.points.length === b.points.length && a.points.every((point, i) => {
            const other = b.points[i]!
            return Math.fround(point.x) === Math.fround(other.x) &&
                Math.fround(point.y) === Math.fround(other.y) &&
                point.width === other.width && point.pressure === other.pressure &&
                point.speed === other.speed && point.direction === other.direction
        })
}

const EDIT_DEBOUNCE_MS = 180
const RETRY_TEXT_PROJECTION = Symbol('retry-text-projection')

export class StudioController {
    private session!: OfflineSession
    private editor!: Editor
    private readonly fonts: ProjectionFontLoader
    /** tablet ink: itemRefKey -> tldraw shape id */
    private inkShapes = new Map<string, TLShapeId>()
    private completedDrawUnsub: (() => void) | undefined
    private drawStagePending = false
    private drawSaveFailed = false
    private debounce: ReturnType<typeof setTimeout> | null = null
    /** Font-not-ready flush retry (see flush). Cancelled on dispose so it
     *  never fires on a disposed controller. */
    private retryTimer: ReturnType<typeof setTimeout> | null = null
    /** null = the document's default (first) layer */
    private activeLayer: LayerRef | null = null
    /** UI subscription for layer list changes */
    onLayersChanged: (() => void) | null = null
    /** Refresh the page size after journal and text updates. */
    onMetaChanged: (() => void) | null = null
    private pending = new Map<TLShapeId, ShapeEdit>()
    private readonly orderedInk = new Set<TLShapeId>()
    private browserOrderNeedsRefresh = false
    private erased = new Map<TLShapeId, { placement: NativePlacement; interrupted?: Gesture | undefined }>()
    private issuedShapeVersions = new Map<string, number>()
    /** Shapes this session flushed into the overlay. The reconcile delete rule
     *  removes a shape absent from the overlay only if it ever round-tripped
     *  (meta.weft stamp or this set); a stroke that never flushed is never wiped. */
    private projectedShapeIds = new Set<string>()
    /** Anchor offset (ink units) each rendered ink shape was placed with —
     *  renderInkItems shifts the shape by the DELTA when the text reflows. */
    private inkShapeOff = new Map<string, { dx: number; dy: number }>()
    private disposed = false
    private flushing: Promise<void> | null = null
    private sceneRebuildPending = false
    private saveFailure: symbol | null = null
    private pendingCommands = new Set<Promise<void>>()
    private deviceTextWork: Promise<void> | null = null

    private projectedDeviceText: TextProjection | null = null
    private textMark: string | undefined
    private readonly canvasHistory = new CanvasHistory()
    private readonly textHistory = new TextHistory()
    private readonly textCommands: TextCommand[] = []
    private deviceTextConflict: DeviceTextConflict | null = null
    private deviceTextSaveFailed = false
    private releaseHistory?: () => void
    private canvasGuardUnsub?: () => void
    private anchorHistoryUnsub: (() => void) | null = null
    private storeUnsub: (() => void) | null = null
    constructor(private readonly opts: ControllerOptions) {
        this.fonts = opts.fonts
    }

    async start(editor: Editor): Promise<boolean> {
        if (this.disposed || !this.opts.notebook.current()) return false
        this.editor = editor
        const { notebook } = this.opts
        this.session = new OfflineSession(notebook.journal, (before, received, remapped) => {
            if (remapped?.size) this.remapProvisionalInk(remapped)
            this.remote(() => this.canvasHistory.receive(editor, before, received))
            this.refreshPage()
        }, notebook.committed)
        // Default link paste fetches a preview. Only accept plain text and asset-free canvas shapes.
        for (const kind of ['url', 'embed', 'svg-text', 'file-replace', 'excalidraw'] as const) {
            editor.registerExternalContentHandler(kind, null)
        }
        editor.registerExternalAssetHandler('url', null)
        editor.registerExternalAssetHandler('file', null)
        if (notebook.preview) {
            editor.registerExternalContentHandler('tldraw', null)
            editor.registerExternalContentHandler('files', null)
            editor.registerExternalContentHandler('text', null)
            this.renderInitial()
            void this.settleDeviceFonts()
            editor.updateInstanceState({ isReadonly: true })
            return !this.disposed && notebook.current()
        }
        editor.registerExternalContentHandler('tldraw', async input => {
            if (!canPaste(input.content)) return
            if (notebook.sharedEditor) {
                const { safeGuestContent } = await import('../branches/shape-guard')
                if (this.disposed || !input.content.shapes.every(shape => safeGuestContent(shape.props))) return
            }
            await defaultHandleExternalTldrawContent(editor, input)
        })
        // Pasted HTML can carry link marks or remote resources.
        if (notebook.sharedEditor) editor.registerExternalContentHandler('text', ({ text, point }) =>
            defaultHandleExternalTextContent(editor, { text, ...point && { point } }))
        const drawFont = this.ensureFont()
        this.registerImageDrop()
        // Select All bypasses the SDK visibility callback. Keep canvas
        // operations off hidden layers and the page's single text column.
        // The text tool and double-click edit it through editingShapeId.
        this.canvasGuardUnsub = editor.sideEffects.registerBeforeChangeHandler('instance_page_state', (prev, next) => {
            const selectedShapeIds = prev.selectedShapeIds === next.selectedShapeIds
                ? next.selectedShapeIds : this.canvasTargets(next.selectedShapeIds)
            const erasingShapeIds = prev.erasingShapeIds === next.erasingShapeIds
                ? next.erasingShapeIds : this.canvasTargets(next.erasingShapeIds, true)
            return selectedShapeIds === next.selectedShapeIds && erasingShapeIds === next.erasingShapeIds
                ? next : { ...next, selectedShapeIds, erasingShapeIds }
        })
        this.renderInitial()
        // first render measured wraps before the RM webfonts were resident;
        // re-settle device-text layout once they load (no-op if cached)
        void this.settleDeviceFonts()
        this.releaseHistory = guardHistory(editor, this.canvasHistory, (from, richText) => {
            if (this.deviceTextConflict?.richText === from) return
            void this.queueText({ from, richText }).catch(() => {})
        })
        this.anchorHistoryUnsub = this.editor.sideEffects.registerBeforeChangeHandler(
            'shape', (previous, next, source) => {
                if (source !== 'user' || !isReplayingHistory(this.editor) || !previous.meta.rmBrush) return next
                const from = shapeAnchor(next)
                const to = shapeAnchor(previous)
                const staleGeometry = previous.meta.weftNativeGeometry !== next.meta.weftNativeGeometry
                const anchorChanged = from.dx !== to.dx || from.dy !== to.dy
                const imageSourceChanged = previous.type === 'image' && next.type === 'image' &&
                    (previous.props.assetId !== next.props.assetId ||
                        previous.meta.weftNativeImageUuid !== next.meta.weftNativeImageUuid)
                if (!staleGeometry && next.meta.rmBrush !== previous.meta.rmBrush) return next
                if (!staleGeometry && !anchorChanged && !imageSourceChanged) return next
                if (![...this.inkShapes.values()].includes(next.id)) return next
                // SDK history replays captured records. A tablet source change
                // invalidates the old geometry, but local properties like a
                // lock can still be undone.
                if (staleGeometry) return this.retainNativeGeometry(previous, next)
                const updated = anchorChanged ? { ...next, ...this.shiftForAnchor(next, from, to) } : next
                if (imageSourceChanged && previous.type === 'image' && updated.type === 'image') {
                    return {
                        ...updated,
                        props: { ...updated.props, assetId: previous.props.assetId },
                        meta: { ...updated.meta, weftNativeImageUuid: previous.meta.weftNativeImageUuid },
                    }
                }
                return updated
            },
        )
        this.storeUnsub = this.editor.store.listen(
            ({ changes }) => {
                // Discard may roll back a draft, never a later canvas gesture.
                if (this.textMark && (Object.keys(changes.added).length || Object.keys(changes.removed).length ||
                    Object.keys(changes.updated).some(id => id !== 'shape:device-text'))) this.textMark = undefined
                for (const record of Object.values(changes.added)) {
                    this.noteChange(record as TLShape)
                    if (record.typeName === 'binding' && record.type === 'arrow') this.queueArrow(record.fromId)
                }
                for (const [before, after] of Object.values(changes.updated)) {
                    let preservedPose = false
                    if (before.typeName === 'shape' && after.typeName === 'shape' && before.parentId !== after.parentId &&
                        (after.type === 'group' || after.type === 'frame' || after.meta.rmBrush && sameNativeShapeGeometry(before, after))) {
                        const previous = previousPageTransform(before, id => {
                            const record = changes.updated[id]?.[0] ?? changes.removed[id]
                            if (record?.typeName === 'shape') return record
                            if (!changes.added[id]) return this.editor.getShape(id)
                        })
                        preservedPose = !!previous && sameTransform(previous, this.editor.getShapePageTransform(after))
                        if (after.meta.rmBrush && preservedPose) {
                            this.queueNativeOrder(after, before)
                            continue
                        }
                    }
                    this.noteChange(after as TLShape, before as TLShape, preservedPose)
                    if (after.typeName === 'binding' && after.type === 'arrow') this.queueArrow(after.fromId)
                    if (after.typeName === 'shape') {
                        for (const binding of this.editor.getBindingsToShape(after.id, 'arrow')) {
                            this.queueArrow(binding.fromId)
                        }
                    }
                }
                for (const record of Object.values(changes.removed)) {
                    if (record.typeName === 'binding' && record.type === 'arrow') this.queueArrow(record.fromId)
                    if (record.typeName !== 'shape') continue
                    if (record.meta.rmBrush) this.queueGroupMembership(record.parentId)
                    const prior = this.pending.get(record.id)
                    if (prior?.kind !== 'delete') {
                        this.pending.set(record.id, { kind: 'delete', version: this.shapeEditVersion(record.id), interrupted: prior })
                    }
                }
                this.schedule()
            },
            { scope: 'document', source: 'user' },
        )
        const completeDraw = (info: TLEventInfo) => {
            if (this.disposed || info.type !== 'pointer' || info.name !== 'pointer_up' || info.button !== 0 ||
                this.editor.getCurrentToolId() !== 'draw') return
            // The post-event hook sees the settled draw. Process the SDK's
            // deferred store listeners now rather than a frame after release.
            this.editor.store._flushHistory()
            if (!this.hasOnlyFreshCompletedDraws()) return
            if (this.debounce) clearTimeout(this.debounce)
            this.drawStagePending = true
            this.opts.notebook.status('saving')
            void this.flush(true).catch(() => {})
        }
        this.editor.on('event', completeDraw)
        this.completedDrawUnsub = () => this.editor.off('event', completeDraw)
        // The first offline text edit needs the font and its outline parser.
        await drawFont
        return !this.disposed && notebook.current()
    }

    private hasOnlyFreshCompletedDraws(): boolean {
        return this.pending.size > 0 && [...this.pending].every(([id, edit]) => {
            if (edit.kind !== 'overlay') return false
            const shape = this.editor.getShape(id)
            return shape?.type === 'draw' && (shape as TLDrawShape).props.isComplete &&
                !shape.meta.rmBrush && !this.projectedShapeIds.has(id)
        })
    }

    /** Run engine-driven editor mutations as remote-sourced store changes.
     *  The store delivers listener events on the next frame, so a re-entrancy
     *  boolean is unsound (reset before delivery, every programmatic write
     *  leaks into the source:'user' listener as a fake local edit). Source is
     *  recorded at write time, so this holds regardless of delivery timing. */
    private remote(fn: () => void): void {
        this.editor.store.mergeRemoteChanges(fn)
    }

    /** A readable detached shape displays its actual surviving native ink.
     * An unreadable record must never release its original projections. */
    private ownedItemKeys(): Set<string> {
        const owned = new Set<string>()
        for (const s of this.session.currentOverlay.shapes) {
            if (s.state === 'detached' && this.canRenderOverlayShape(s)) continue
            for (const part of s.rendered) for (const i of part.items) owned.add(itemRefKey(i))
        }
        return owned
    }

    private ensureFont(key: ProjectionFontKey = 'draw') {
        return this.fonts.ensure(key, this.editor.getContainer().ownerDocument)
    }

    private projectionReady(shape: TLShape): boolean {
        return [...projectionKeys(shape)].every((key) => this.fonts.get(key))
    }

    private async ensureShapeFonts(shape: TLShape): Promise<boolean> {
        const faces = await Promise.all([...projectionKeys(shape)].map((key) => this.ensureFont(key)))
        return faces.every(Boolean)
    }

    private missingProjectionFonts(): Set<ProjectionFontKey> {
        const missing = new Set<ProjectionFontKey>()
        for (const [id, edit] of this.pending) {
            if (edit.kind !== 'overlay' || edit.projection === 'drawing' || edit.projection === 'metadata') continue
            const shape = this.editor.getShape(id)
            if (!shape) continue
            for (const key of projectionKeys(shape)) {
                if (!this.fonts.get(key)) missing.add(key)
            }
        }
        return missing
    }

    private detachedSource(shapeId: string): OverlayShape | undefined {
        if (this.disposed || this.opts.notebook.preview || this.isLayerHidden(shapeId as TLShapeId)) return
        return this.session.currentOverlay.shapes.find(s => s.shapeId === shapeId && s.state === 'detached')
    }

    /** Preview the exact strokes to be applied. Merely opening or cancelling
     * this dialog must not allocate a native ID or modify the page. */
    async previewReattachment(shapeId: string): Promise<DetachedPreview | undefined> {
        const source = this.detachedSource(shapeId)
        const shape = this.editor.getShape(shapeId as TLShapeId)
        if (!source || !shape?.meta.detached) return
        if (!this.projectionReady(shape) && !await this.ensureShapeFonts(shape)) return
        if (source !== this.detachedSource(shapeId) || this.editor.getShape(shape.id) !== shape) return
        const proposal = this.projectShape(shape)
        if (!proposal || proposal === RETRY_TEXT_PROJECTION || proposal.type !== 'upsert-shape') return
        const before: DetachedPreview['before'] = []
        for (const part of source.rendered) for (const ref of part.items) {
            const key = itemRefKey(ref)
            const line = this.inkLineSources.get(key)
            if (!line) return
            const { dx, dy } = this.inkShapeOff.get(key) ?? NO_ANCHOR
            before.push({
                pen: line.tool, color: penColorName(line.color), nativeColor: line.color,
                points: dx || dy ? line.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy })) : line.points,
            })
        }
        const after = proposal.parts.flatMap(part => part.strokes)
        if (!before.length || !after.length) return
        return { revision: this.session.localRevision, source, proposal, before, after }
    }

    async reattachShape(preview: DetachedPreview): Promise<boolean> {
        const { source, revision, proposal } = preview
        if (source !== this.detachedSource(source.shapeId) || revision !== this.session.localRevision) return false
        const op = { ...proposal, expectedDetached: structuredClone(source) }
        await this.trackCommand(this.applyLocal([op], () => this.reconcileToSessionState()))
        const saved = this.session.currentOverlay.shapes.find(shape => shape.shapeId === source.shapeId)
        return saved?.state === 'live' && isEqual(saved.version, proposal.shape.version)
    }

    /** Release only this shape. Its native strokes retain their IDs and slots. */
    async releaseShape(shapeId: string): Promise<boolean> {
        const source = this.detachedSource(shapeId)
        if (!source) return false
        await this.trackCommand(this.applyLocal([{
            type: 'release-shape', shapeId, expectedDetached: structuredClone(source), version: this.shapeEditVersion(shapeId),
        }], () => this.reconcileToSessionState()))
        return !this.session.currentOverlay.shapes.some(shape => shape.shapeId === shapeId)
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        // editor is shared and persistent: drop the store listener so a
        // switched-away controller stops reacting to the next page's edits
        this.releaseHistory?.()
        this.canvasGuardUnsub?.()
        this.anchorHistoryUnsub?.()
        this.anchorHistoryUnsub = null
        this.storeUnsub?.()
        this.storeUnsub = null
        this.completedDrawUnsub?.()
        this.completedDrawUnsub = undefined
        for (const loading of this.loadingNativeImages.values()) loading.abort()
        this.onMetaChanged = null
        this.onLayersChanged = null
        if (this.debounce) clearTimeout(this.debounce)
        if (this.retryTimer) clearTimeout(this.retryTimer)
        void this.session?.disposeAndDrainLocalWrites()
    }

    async exportRmBytes() {
        if (!this.session) return
        try {
            await this.saveBeforeNavigation()
            if (!this.disposed && this.opts.notebook.current()) return this.session.document.serialize()
        } catch {
            if (!this.disposed) this.opts.notebook.status({ error: 'Couldn’t save the current page for download.' })
        }
    }

    private readonly overlayPropsChecks = new Map<TLShape['type'], (props: object) => boolean>()

    private canRenderOverlayShape(shape: OverlayShape): boolean {
        const type = overlayShapeType(shape)
        if (typeof shape.shapeId !== 'string' || !isShapeId(shape.shapeId) ||
            shape.shapeId === 'shape:device-text' || !this.editor.hasShapeUtil(type) ||
            ![shape.x, shape.y, shape.rotation].every(Number.isFinite) ||
            !shape.props || typeof shape.props !== 'object' || Array.isArray(shape.props)) return false
        let check = this.overlayPropsChecks.get(type)
        if (!check) {
            const util = this.editor.getShapeUtil(type)
            const schema = (util.constructor as typeof ShapeUtil).props
            const validator = schema && T.object(schema)
            const defaults = util.getDefaultProps()
            // Accepted props are immutable and can be large drawing arrays.
            // Reuse validation while unrelated ink changes or the canvas repaints.
            const checked = new WeakMap<object, boolean>()
            check = props => {
                const previous = checked.get(props)
                if (previous !== undefined) return previous
                const valid = validator?.isValid({ ...defaults, ...props }) ?? true
                checked.set(props, valid)
                return valid
            }
            this.overlayPropsChecks.set(type, check)
        }
        return check(type === 'arrow' ? unpackArrowProps(shape.props).props : shape.props)
    }

    private unreadableShapes() {
        const shapes = this.session.currentOverlay.shapes.filter(shape => !this.canRenderOverlayShape(shape))
        this.opts.notebook.hiddenShapes?.(shapes)
        return new Set(shapes.map(s => s.shapeId))
    }

    private centered?: boolean

    /** Page rect derived from the native paper size and visible content. */
    getPageGeometry(): PageGeometry {
        let minX = Infinity
        let maxY = -Infinity
        let isPaperProScene = false
        // text-anchored ink renders at (x + anchorX, y + anchor line Y); extents
        // must use the rendered positions or the centered latch reads the wrong
        // minX and the page bottom lands mid-drawing
        const anchorOff = this.anchorOffsetByItem()
        for (const block of this.session.document.blocks) {
            if (block.type === 'sceneInfo' && block.paperSize) {
                isPaperProScene ||= block.paperSize.includes(PAPER_PRO_SCREEN_WIDTH) &&
                    block.paperSize.includes(PAPER_PRO_SCREEN_HEIGHT)
            } else if (block.type === 'sceneLineItem' && block.deletedLength === 0 && block.line) {
                const off = anchorOff.get(crdtIdKey(block.itemId))
                const dx = off?.dx ?? 0
                const dy = off?.dy ?? 0
                for (const p of block.line.points) {
                    if (p.x + dx < minX) minX = p.x + dx
                    if (p.y + dy > maxY) maxY = p.y + dy
                }
            } else if (
                block.type === 'sceneImageItem' &&
                block.deletedLength === 0 &&
                block.image
            ) {
                // an image near the bottom must grow the page like ink.
                // Quad = 4 corners x (x,y,u,v).
                const off = anchorOff.get(crdtIdKey(block.itemId))
                const dx = off?.dx ?? 0
                const dy = off?.dy ?? 0
                const v = block.image.vertices
                for (let i = 0; i + 1 < v.length && i < 16; i += 4) {
                    if (v[i]! + dx < minX) minX = v[i]! + dx
                    if (v[i + 1]! + dy > maxY) maxY = v[i + 1]! + dy
                }
            }
        }
        // the typed-text column's bottom is content too: a long text page with
        // little ink must still grow past its last line. Cached per doc
        // reference: this runs on a 2s poll, and a full canvas layout per
        // tick stalls pointer interactions on text-heavy pages.
        try {
            const cacheKey = `${this.session.viewKey}|f${this.layoutGen}`
            if (this.textBottomCache?.key !== cacheKey) {
                const text = this.session.visibleText
                let bottom = -Infinity
                if (text) {
                    const paragraphs = linearizeRootText(text)
                    const layout = layoutText(paragraphs, text.width, canvasMeasure())
                    bottom = text.posY + layout.bottomInk
                }
                this.textBottomCache = { key: cacheKey, bottom }
            }
            if (this.textBottomCache.bottom > maxY) maxY = this.textBottomCache.bottom
        } catch {
            // no DOM (tests) or layout failure: ink/image extents stand alone
        }

        const { paper, journal } = this.opts.notebook
        if (journal.source && journal.source.fileIndex !== null) {
            const { zoom } = journal.source
            const wInk = paper ? paper.w * PDF_INK_PER_PT : (zoom?.pageWidth ?? 1404)
            const hPage = paper ? paper.h * PDF_INK_PER_PT : (zoom?.pageHeight ?? 1872)
            const s = RM_SCALE
            const hRm = Math.max(hPage, Number.isFinite(maxY) ? maxY + 60 : 0)
            const w = wInk * s
            const x = (-wInk / 2) * s
            return { x, y: 0, w, h: hRm * s, centered: true }
        }
        // Stock Xochitl shows the long side of the stored portrait paper as
        // the writable width on centered notebooks. The 1620-wide viewport
        // guides are separate. Older pages can store the classic size even
        // when viewed on a Paper Pro, so only its explicit size proves that a
        // right-only or empty page uses the newer centered coordinates.
        const rootTextPosX = this.session.document.tree().rootText?.posX
        if (rootTextPosX !== undefined && rootTextPosX < minX) minX = rootTextPosX
        // Erasing the last mark removes our only clue on a classic page.
        // Keep its coordinate system alongside the encrypted view, even at fit zoom.
        const view = this.opts.notebook.camera
        const prior = this.centered ?? view?.centered ?? true
        const centered = isPaperProScene || (Number.isFinite(minX) ? minX < -50 : prior)
        if (prior !== centered) void view?.save({ centered }).catch(() => {})
        this.centered = centered
        const wRm = centered
            ? (isPaperProScene ? PAPER_PRO_SCREEN_HEIGHT : LEGACY_NOTEBOOK_HEIGHT)
            : LEGACY_NOTEBOOK_WIDTH
        // Pages scroll indefinitely on-device, but the box must end somewhere
        // visible: one nominal screen minimum, modest room below the last
        // stroke; growth keeps extending it.
        const hRm = Math.max(2954, Number.isFinite(maxY) ? maxY + 400 : 0)
        const s = RM_SCALE
        const x = centered ? (-wRm / 2) * s : 0
        return {
            x,
            y: 0,
            w: wRm * s,
            h: hRm * s,
            centered,
            templateSize: isPaperProScene ? [PAPER_PRO_SCREEN_WIDTH, PAPER_PRO_SCREEN_HEIGHT]
                : [LEGACY_NOTEBOOK_WIDTH, LEGACY_NOTEBOOK_HEIGHT],
        }
    }

    // ----- initial render -----

    private renderInitial(): void {
        this.remote(() => this.editor.run(() => this.renderSceneShapes(), { history: 'ignore', ignoreShapeLock: true }))
    }

    /** Device-text wrap points are measured with canvas measureText, which
     *  substitutes a fallback face until the bundled webfonts load, so the
     *  first render after a cold open can wrap/size against wrong metrics. Await
     *  the fonts once and re-render. No-op when fonts are cached, there is no
     *  device text, or there is no FontFaceSet (tests). */
    private readonly settlingDeviceFonts = new Set<string>()
    private async settleDeviceFonts(): Promise<void> {
        const text = this.session?.visibleText
        if (!text || typeof document === 'undefined' || !document.fonts) return
        const specs = [...nativeTextFontSpecs(linearizeRootText(text))]
            .filter(spec => !this.settlingDeviceFonts.has(spec) && !document.fonts.check(spec))
        if (!specs.length) return
        for (const spec of specs) this.settlingDeviceFonts.add(spec)
        const loaded = await Promise.allSettled(specs.map((s) => document.fonts.load(s)))
        for (const spec of specs) this.settlingDeviceFonts.delete(spec)
        if (loaded.every((r) => r.status === 'rejected')) return
        // A missing optional face must not suppress reflow for the ones that did load.
        if (this.disposed || !this.session || !this.opts.notebook.current()) return
        if (!this.session.document.tree().rootText) return // nothing to re-lay out
        this.layoutGen++
        this.requestSceneRebuild()
    }

    private requestSceneRebuild(): void {
        this.sceneRebuildPending = true
        if (!this.rebuildSceneWhenIdle()) this.syncDeviceTextShape()
    }

    private rebuildSceneWhenIdle(): boolean {
        if (!this.sceneRebuildPending || this.disposed || this.flushing || this.saveFailure) return false
        // The SDK hasn't necessarily delivered changes made in this frame.
        // Drain its listeners now, and don't yield between this check and the
        // wipe: moves/deletes still need their original native ink bindings.
        this.editor.store._flushHistory()
        if (this.pending.size > 0) return false
        this.sceneRebuildPending = false
        this.refreshTextLayout()
        this.syncDeviceTextShape()
        return true
    }

    private refreshTextLayout(): void {
        this.remote(() => this.renderInkItems(this.ownedItemKeys()))
        this.applyLayerVisibility()
    }

    private hideUnreadableShapes(ids: TLShapeId[]): void {
        if (!ids.length) return
        // Remote changes can supersede even a locally locked projection.
        this.editor.run(() => this.editor.deleteShapes(ids), { ignoreShapeLock: true, history: 'ignore' })
    }

    /** Reconcile in place so a new revision preserves selection and undo history. */
    private reconcileToSessionState(): void {
        const overlay = this.session.currentOverlay
        const unreadable = this.unreadableShapes()
        const wantOverlay = new Set(overlay.shapes.filter(s => !unreadable.has(s.shapeId)).map(s => s.shapeId))
        const excluded = this.ownedItemKeys()
        const doc = this.session.document
        const resolver = new RefResolver(doc)
        const wantInk = new Set<string>()
        for (const [itemId, item] of doc.tree().walk()) {
            if (item.kind !== 'line' && item.kind !== 'image') continue
            const ref = resolver.toRef(itemId)
            if (!ref) continue
            const key = itemRefKey(ref)
            if (!excluded.has(key)) wantInk.add(key)
        }
        // reverse map: editor shape id -> its ink item key (for stale-ink checks)
        const inkIdToKey = new Map<string, string>()
        for (const [key, id] of this.inkShapes) inkIdToKey.set(id, key)
        const toDelete: TLShapeId[] = []
        const toHide: TLShapeId[] = []
        for (const s of this.editor.getCurrentPageShapes()) {
            // an un-flushed local edit lives only in the editor until its
            // debounce projects it: never wipe it. The device-text shape is
            // owned by syncDeviceTextShape, not here.
            if (s.id === ('shape:device-text' as TLShapeId)) continue
            const inkKey = inkIdToKey.get(s.id)
            if (inkKey !== undefined) {
                // tablet ink whose item left the doc (erase / re-key), except an
                // rm-image being moved/resized now: leave it under the pointer
                // until the flush can resolve its exact source.
                if (!wantInk.has(inkKey) && this.pending.get(s.id)?.kind !== 'image') {
                    if (excluded.has(inkKey)) toHide.push(s.id)
                    else toDelete.push(s.id)
                }
                continue
            }
            if (this.pending.has(s.id)) continue
            // The first stroke event may not have reached our listener yet.
            if (
                (s.type === 'draw' || s.type === 'highlight') &&
                !(s as TLDrawShape).props.isComplete
            )
                continue
            // any other editor shape is an overlay object (incl. one the user
            // drew: tldraw mints those with no meta.weft, weft adopts by id and
            // stamps meta.weft on the first echo). Deleted only if it ever
            // round-tripped (meta.weft, flush record, or tombstone); work that
            // never flushed is not wiped by an echo.
            if (!wantOverlay.has(s.id)) {
                const adopted =
                    (s.meta as { weft?: boolean })?.weft === true ||
                    this.projectedShapeIds.has(s.id)
                if (!adopted && !overlay.tombstones?.[s.id]) continue
                if (unreadable.has(s.id)) toHide.push(s.id)
                else toDelete.push(s.id)
            }
        }
        // keep inkShapes consistent with the new doc for renderInkItems' has()
        // (spare a mid-move rm-image's binding for the same reason as above)
        for (const [key, id] of [...this.inkShapes]) {
            if (!wantInk.has(key) && this.pending.get(id)?.kind !== 'image') this.dropInkBinding(key)
        }
        this.remote(() => this.editor.run(() => {
            // SDK deletion cascades to descendants. A remote ungroup or
            // partial page may leave every child intact.
            const retiring = new Set([...toDelete, ...toHide])
            for (const id of retiring) {
                if (this.editor.getShape(id)?.type !== 'group') continue
                const children = this.editor.getSortedChildIdsForParent(id).filter(child => !retiring.has(child))
                if (children.length) this.editor.reparentShapes(children, this.editor.getCurrentPageId())
            }
            if (toDelete.length) this.editor.deleteShapes(toDelete)
            this.hideUnreadableShapes(toHide)
            this.renderSceneShapes(unreadable, wantInk)
        }, { history: 'ignore', ignoreShapeLock: true }))
    }

    /** Create the ink + overlay shapes for the current session state. Caller
     *  owns the remote() wrapper (so it composes inside onPatch). */
    private renderSceneShapes(unreadable = this.unreadableShapes(), loose?: Set<string>): void {
        const _t = performance.now()
        const _lap = (l: string) =>
            console.debug(`weft:render ${l} +${(performance.now() - _t).toFixed(0)}ms`)
        const overlay = this.session.currentOverlay
        _lap('buildView')
        // 1. tablet ink (items owned by no attached shape)
        const owned = this.ownedItemKeys()
        const readable = overlay.shapes.filter(shape => !unreadable.has(shape.shapeId))
        if (!loose && readable.some(shape => shape.kind === 'group')) {
            loose = new Set()
            const doc = this.session.document
            const resolver = new RefResolver(doc)
            for (const [id, item] of doc.tree().walk()) {
                if (item.kind !== 'line' && item.kind !== 'image') continue
                const ref = resolver.toRef(id)
                if (ref && !owned.has(itemRefKey(ref))) loose.add(itemRefKey(ref))
            }
        }
        const { groups, ink } = canvasGroups(readable, loose ?? new Set())
        this.renderInkItems(owned, undefined, ink)
        // Snapshot page poses before changing the parent transforms. A
        // separately moved native stroke retains its own placement.
        const poses = new Map<TLShapeId, { parentId: TLShape['parentId']; pose: Mat }>()
        for (const [key, id] of this.inkShapes) {
            const live = this.editor.getShape(id)
            if (!live || this.pending.has(id)) continue
            const parentId = ink.get(key)?.parentId ?? this.editor.getCurrentPageId()
            if (isPageId(parentId) && isPageId(live.parentId)) continue
            poses.set(id, { parentId, pose: this.editor.getShapePageTransform(live) })
        }
        _lap('ink-shapes')
        // 2. overlay shapes restored as native tldraw shapes (text stays text).
        //    A shape with an un-flushed local edit is SKIPPED: the rebuild
        //    preserved it in the editor, and overwriting it with session state
        //    would clobber the pending edit before the debounce projects it.
        const defs = readable
            .filter(shape => !this.deferOpacityWhilePending(shape.shapeId) &&
                (shape.kind !== 'group' || groups.has(shape.shapeId)))
            .map((shape) => ({
                id: shape.shapeId as TLShapeId,
                type: overlayShapeType(shape),
                ...this.displayOverlayPose(shape, groups),
                index: validIndex(shape.browserIndex) ? shape.browserIndex : undefined,
                props: browserOverlayProps(shape) as never,
                opacity: displayOpacity(shape),
                meta: { weft: true, detached: shape.state === 'detached', weftHistory: this.canvasHistory.stamps(shape.shapeId) },
            }))
        const toCreate = defs.filter((d) => !this.editor.getShape(d.id))
        // Skip no-op updates: every device echo re-renders the scene, and
        // updateShapes with identical values still mints new records (fresh
        // props identity), churning the store + React on every round-trip.
        // renderRevision describes the projection that authored these props,
        // while native reconciliation may move its authoritative pose.
        const revByShape = new Map(overlay.shapes.map((s) => [s.shapeId, s.renderRevision]))
        const toUpdate = defs.filter((d) => {
            const live = this.editor.getShape(d.id)
            if (!live) return false
            if (live.opacity !== d.opacity || live.parentId !== d.parentId ||
                live.meta.weft !== true || live.meta.detached !== d.meta.detached ||
                !isEqual(live.meta.weftHistory, d.meta.weftHistory)) return true
            // A tablet move changes the accepted pose independently of the hash.
            const desired = Mat.Translate(d.x, d.y).rotate(d.rotation)
            return !sameTransform(this.editor.getShapeLocalTransform(live), desired) ||
                hashOf(live, this.editor) !== revByShape.get(d.id)
        })
        if (toCreate.length) this.editor.createShapes(toCreate as never[])
        if (toUpdate.length) this.editor.updateShapes(toUpdate as never[])
        const reparent: TLShapePartial[] = []
        for (const [id, { parentId, pose }] of poses) {
            const live = this.editor.getShape(id)
            if (!live || (live.parentId === parentId && sameTransform(pose, this.editor.getShapePageTransform(live)))) continue
            const parent = isPageId(parentId) ? undefined : this.editor.getShape(parentId)
            const local = parent ? Mat.Compose(Mat.Inverse(this.editor.getShapePageTransform(parent)), pose) : pose
            reparent.push({ id, type: live.type, parentId: parent?.id ?? this.editor.getCurrentPageId(),
                x: local.e, y: local.f, rotation: Math.atan2(local.b, local.a) })
        }
        if (reparent.length) this.editor.updateShapes(reparent)
        this.restoreOverlayArrowLinks()
        this.applyBrowserOrder()
        // Re-apply per-layer visibility on every render: the scene walk yields
        // hidden-layer items too, so without this a hidden layer renders VISIBLE
        // on open / re-bootstrap / editRootText. Idempotent (reads the doc).
        this.applyLayerVisibility()
        // A cold editor can open on an empty replica and receive its first
        // real drawing through document-replaced in a later transaction.
        this.onPaperProInkImported?.()
    }

    private restoreOverlayArrowLinks(): void {
        for (const shape of this.session.currentOverlay.shapes) {
            const id = shape.shapeId as TLShapeId
            if (shape.kind === 'arrow' && shape.state === 'live' && !this.pending.has(id) &&
                shape.props && typeof shape.props === 'object') {
                const targets = shape.inkTargets && new Map(shape.inkTargets.map(target =>
                    [target.shapeId, this.inkShapes.get(itemRefKey(target.item))]))
                restoreArrowLinks(this.editor, id, shape.props, targets)
            }
        }
    }

    private displayOverlayPose(shape: OverlayShape, groups: ReadonlyMap<string, OverlayShape>) {
        const { x, y, rotation } = shape
        const parent = shape.parentId && groups.get(shape.parentId)
        if (!parent) return { x, y, rotation, parentId: this.editor.getCurrentPageId() }
        const local = Mat.Compose(
            Mat.Inverse(Mat.Translate(parent.x, parent.y).rotate(parent.rotation)),
            Mat.Translate(x, y).rotate(rotation),
        )
        return { x: local.e, y: local.f, rotation: Math.atan2(local.b, local.a), parentId: parent.shapeId as TLShapeId }
    }

    /** Native sequence order, including pen marks and photos, is authoritative.
     * A received revision only changes the SDK display. It cannot emit another
     * journal operation or replace a user's still-pending placement. */
    private applyBrowserOrder(): void {
        this.browserOrderNeedsRefresh = this.pending.size > 0
        if (this.browserOrderNeedsRefresh) return
        const doc = this.session.document
        const refs = new RefResolver(doc)
        const owners = new Map(this.inkShapes)
        const keys = new Map<TLShapeId, IndexKey>()
        for (const shape of this.session.currentOverlay.shapes) {
            const id = shape.shapeId as TLShapeId
            if (validIndex(shape.browserIndex)) keys.set(id, shape.browserIndex)
            if (shape.state !== 'live') continue
            for (const part of shape.rendered) for (const item of part.items) owners.set(itemRefKey(item), id)
            for (const child of shape.inkChildren ?? []) {
                const assigned = this.inkShapes.get(itemRefKey(child.item))
                if (assigned && validIndex(child.index)) keys.set(assigned, child.index)
            }
        }
        const ordered: TLShapeId[] = []
        for (const [id, item] of doc.tree().walk()) {
            if (item.kind !== 'line' && item.kind !== 'image') continue
            const ref = refs.toRef(id)
            const owner = ref && owners.get(itemRefKey(ref))
            if (owner) ordered.push(owner)
        }
        const updates = displayStack(this.editor.getCurrentPageShapes(), ordered, keys)
        if (updates.length) this.editor.run(() => this.editor.updateShapes(updates), {
            history: 'ignore', ignoreShapeLock: true,
        })
    }

    /**
     * (dx, dy) in ink units per ITEM id for text-anchored groups: xochitl
     * positions those groups relative to the anchor POINT (the text line's
     * laid-out position), so their children must shift by it or the page
     * renders scrambled (Mako p1). Read-side only: erases are id-keyed and
     * tablet ink is never move-projected, so raw stored coordinates are
     * untouched on write.
     */
    private anchorOffCache: { key: string; map: Map<string, { dx: number; dy: number }> } | null =
        null
    private textBottomCache: { key: string; bottom: number } | null = null
    /** Bumped when the text layout environment changes (device fonts settle),
     *  so view-keyed caches recompute with the real metrics. */
    private layoutGen = 0
    private pendingAnchorReflow = false

    private anchorOffsetByItem(): Map<string, { dx: number; dy: number }> {
        const cacheKey = `${this.session.viewKey}|f${this.layoutGen}`
        const cached = this.anchorOffCache
        if (cached && cached.key === cacheKey) return cached.map
        const out = new Map<string, { dx: number; dy: number }>()
        const doc = this.session.document
        let groupOff: Map<string, { dx: number; dy: number }>
        try {
            groupOff = computeAnchorOffsets(doc)
        } catch {
            return cached?.map ?? out // keep the last measured layout on a transient failure
        }
        if (groupOff.size === 0) {
            this.anchorOffCache = { key: cacheKey, map: out }
            return out
        }
        for (const block of doc.blocks) {
            if (
                block.type !== 'sceneLineItem' &&
                block.type !== 'sceneImageItem' &&
                block.type !== 'sceneGlyphItem'
            )
                continue
            const off = groupOff.get(crdtIdKey(block.parentId))
            if (off !== undefined) out.set(crdtIdKey(block.itemId), off)
        }
        this.anchorOffCache = { key: cacheKey, map: out }
        return out
    }

    private readonly inkLineSources = new Map<string, Line>()
    private readonly inkImageSources = new Map<string, Image>()

    readonly initialCameraReady = atom('Notebook camera restored', false)
    onPaperProInkImported?: () => void
    private readonly nativePaintBounds = new WeakMap<Line, { x: number; y: number; placement?: { dx: number; dy: number; line: Line } }>()
    private paintColors?: { document: OfflineSession['document']; values: Map<string, number | undefined> }

    private nativeColors(document: OfflineSession['document']) {
        if (this.paintColors?.document !== document) {
            const values = new Map<string, number | undefined>()
            const resolver = new RefResolver(document)
            for (const b of document.blocks) {
                if (b.type !== 'sceneLineItem' || !b.line || !b.extraValueData.length) continue
                const ref = resolver.toRef(b.itemId)
                if (ref) values.set(itemRefKey(ref), readViewerInkArgb(b.extraValueData))
            }
            this.paintColors = { document, values }
        }
        return this.paintColors.values
    }

    hasBlankInkPage(): boolean {
        return this.opts.notebook.journal.source?.fileIndex == null
    }

    /** Original native records for an ordered ink layer beneath ordinary shapes. */
    paperProInkScene(withTextPaint = false): {
        strokes: NativeStroke[]
        foreground?: { rgb: number; zIndex: number }
        textZIndex?: number
    } | undefined {
        if (!this.session || this.disposed) return
        const keys = new Map([...this.inkShapes].map(([key, id]) => [id, key]))
        const document = this.session.document
        const colors = this.nativeColors(document)
        const strokes: NativeStroke[] = []
        let aboveInk = false
        let textBelow = false
        let firstInk: TLShapeId | undefined
        for (const shape of this.editor.getCurrentPageShapesSorted()) {
            if (!shape.opacity || this.isLayerHidden(shape.id)) continue
            const key = keys.get(shape.id)
            const line = key && this.inkLineSources.get(key)
            if (!line) {
                if (shape.meta.rmBrush) return
                // Blank paragraph and heading records carry native ink anchors even
                // when the column has no glyphs, list markers or other paint.
                if (shape.type === 'device-text' &&
                    shape.props.richText.content.every(node => {
                        if (!node || typeof node !== 'object' || !('type' in node)) return false
                        if (node.type !== 'paragraph' && node.type !== 'heading') return false
                        return !('content' in node) || (Array.isArray(node.content) && !node.content.length)
                    })) continue
                if (shape.type === 'device-text' && !firstInk) {
                    textBelow = true
                    continue
                }
                if (textBelow) return
                aboveInk = true
                continue
            }
            if (aboveInk || shape.type !== 'draw' || !isPageId(shape.parentId) || shape.opacity !== 1 ||
                shape.rotation || shape.props.scaleX !== 1 || shape.props.scaleY !== 1 || shape.props.scale !== 1) return
            const argb = colors.get(key)
            if (!supportsPaperProInk(line.tool, line.color, argb)) return
            firstInk ??= shape.id
            let origin = this.nativePaintBounds.get(line)
            if (!origin) {
                origin = { x: Infinity, y: Infinity }
                for (const p of line.points) {
                    origin.x = Math.min(origin.x, p.x)
                    origin.y = Math.min(origin.y, p.y)
                }
                this.nativePaintBounds.set(line, origin)
            }
            const { x, y } = origin
            const dx = (shape.x - x * RM_SCALE) / RM_SCALE
            const dy = (shape.y - y * RM_SCALE) / RM_SCALE
            let placed = line
            if (dx || dy) {
                if (origin.placement?.dx !== dx || origin.placement.dy !== dy) {
                    origin.placement = { dx, dy, line: {
                        ...line, points: line.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy })),
                    } }
                }
                placed = origin.placement.line
            }
            strokes.push({ line: placed, argb })
        }
        if (withTextPaint) {
            if (!textBelow) return
            const text = this.editor.getRenderingShapes().find(shape => shape.id === 'shape:device-text')
            if (!text) return
            return { strokes, textZIndex: text.index }
        }
        if (!textBelow || !firstInk) return { strokes }
        // A one-color source-over group can retain its exact coverage above live
        // text. Destination-dependent brushes still need the real backdrop.
        let rgb: number | undefined
        for (const { line, argb } of strokes) {
            const color = paperProMaskColor(line.tool, line.color, argb)
            if (color === undefined || (rgb !== undefined && color !== rgb)) return
            rgb = color
        }
        const slot = this.editor.getRenderingShapes().find(s => s.id === firstInk)
        if (rgb === undefined || !slot) return
        return { strokes, foreground: { rgb, zIndex: slot.index } }
    }

    private dropInkBinding(key: string): void {
        this.inkShapes.delete(key)
        this.inkShapeOff.delete(key)
        this.inkLineSources.delete(key)
        this.inkImageSources.delete(key)
    }

    // A multi-selection can shift by one clock. Remove all old bindings
    // before installing any replacements, including those kept for Undo.
    private remapProvisionalInk(remapped: ReadonlyMap<string, ItemRef>): void {
        const move = <T>(bindings: Map<string, T>) => {
            const shifted = new Map<string, T>()
            for (const [key, target] of remapped) {
                const value = bindings.get(key)
                if (value === undefined) continue
                bindings.delete(key)
                shifted.set(itemRefKey(target), value)
            }
            for (const [key, value] of shifted) bindings.set(key, value)
        }
        move(this.inkShapes)
        move(this.inkShapeOff)
        move(this.inkLineSources)
        move(this.inkImageSources)
        for (const erased of this.erased.values()) {
            const item = remapped.get(itemRefKey(erased.placement.item))
            if (item) erased.placement = { ...erased.placement, item }
        }
    }

    private retainNativeGeometry(previous: TLShape, next: TLShape): TLShape {
        const { x, y, rotation, parentId } = previous
        const { rmBrush, weftAnchorX, weftAnchorY, weftNativeGeometry } = previous.meta
        const geometry = { x, y, rotation, parentId, ...(parentId !== next.parentId && { index: previous.index }) }
        const meta = { ...next.meta, rmBrush, weftAnchorX, weftAnchorY, weftNativeGeometry }
        if (previous.type === 'draw' && next.type === 'draw') {
            const { segments, scale, scaleX, scaleY } = previous.props
            const { rmPointData, rmColor, rmThicknessScale, rmTool, rmPenColor, rmArgb = null } = previous.meta
            return { ...next, ...geometry, props: { ...next.props, segments, scale, scaleX, scaleY },
                meta: { ...meta, rmPointData, rmColor, rmThicknessScale, rmTool, rmPenColor, rmArgb } }
        }
        if (previous.type === 'image' && next.type === 'image') {
            const { assetId, w, h, crop, flipX, flipY } = previous.props
            return { ...next, ...geometry, props: { ...next.props, assetId, w, h, crop, flipX, flipY },
                meta: { ...meta, weftNativeImageUuid: previous.meta.weftNativeImageUuid } }
        }
        return next
    }

    private shiftForAnchor(shape: TLShape, from: AnchorOffset, to: AnchorOffset) {
        const dx = (to.dx - from.dx) * RM_SCALE
        const dy = (to.dy - from.dy) * RM_SCALE
        const parent = this.editor.getShape(shape.parentId as TLShapeId)
        const inverse = parent && Mat.Inverse(this.editor.getShapePageTransform(parent))
        // Convert a vector, so the parent's translation is irrelevant.
        return {
            x: shape.x + (inverse ? inverse.a * dx + inverse.c * dy : dx),
            y: shape.y + (inverse ? inverse.b * dx + inverse.d * dy : dy),
            meta: { ...shape.meta, weftAnchorX: to.dx, weftAnchorY: to.dy },
        }
    }

    private readonly insertingPhotos = new Set<string>()

    private renderInkItems(
        excluded: Set<string>, localPhoto?: string, grouped?: ReturnType<typeof canvasGroups>['ink'],
    ): void {
        const _t = performance.now()
        const doc = this.session.document
        const resolver = new RefResolver(doc)
        const colors = this.nativeColors(doc)
        const anchorOff = this.anchorOffsetByItem()
        // DOCUMENT (CRDT) order, not file order: xochitl lays the file out
        // grouped by (author, clock) — a storage convention — but renders the
        // scene-tree walk. tldraw stacks createShape calls bottom-to-top, so
        // iterating the walk makes both sides layer identically (pinned by
        // the Z-LAYERING test in sync-engine/test/session.test.ts).
        const page = this.editor.getCurrentPageId()
        const records: {
            shape: TLShapePartial<TLDrawShape | TLImageShape>
            key: string
            offset: AnchorOffset
            line: Line | undefined
            image?: Image
        }[] = []
        const gaps: { start: number; end: number; upper: IndexKey }[] = []
        let pendingStart = 0
        const moves: { key: string; offset: AnchorOffset; change: TLShapePartial }[] = []
        const selected = this.editor.inputs.getIsPointing() ? new Set(this.editor.getSelectedShapeIds()) : null
        const reserved = new Set(this.session.currentOverlay.shapes.map(s => s.shapeId))
        for (const [itemId, item] of doc.tree().walk()) {
            if (item.kind !== 'line' && item.kind !== 'image') continue
            const ref = resolver.toRef(itemId)
            if (!ref) continue
            const key = itemRefKey(ref)
            if (excluded.has(key)) continue
            const off = anchorOff.get(crdtIdKey(itemId)) ?? NO_ANCHOR
            const rmArgb = colors.get(key) ?? null
            const existing = this.inkShapes.get(key)
            if (existing !== undefined) {
                const live = this.editor.getShape(existing)
                if (!live) continue
                if (pendingStart < records.length && live.parentId === page) {
                    gaps.push({ start: pendingStart, end: records.length, upper: live.index })
                    pendingStart = records.length
                }
                if (localPhoto) continue
                const prev = this.inkShapeOff.get(key) ?? NO_ANCHOR
                const lineSource = this.inkLineSources.get(key)
                const lineChanged = item.kind === 'line' && live.type === 'draw' &&
                    (live.meta.rmArgb !== rmArgb || !lineSource || (lineSource !== item && !sameNativeLine(lineSource, item)))
                if (selected?.has(existing) || this.pending.has(existing)) {
                    if (lineChanged || prev.dx !== off.dx || prev.dy !== off.dy || item.kind === 'image') {
                        this.pendingAnchorReflow = true
                        this.schedule()
                    }
                    continue
                }
                let change: TLShapePartial | undefined
                if (item.kind === 'image' && live.type === 'image') {
                    const geometry = this.nativeImageGeometry(item, off, live)
                    const asset = live.props.assetId ? this.editor.getAsset(live.props.assetId) : undefined
                    // A pasted or duplicated image may still use the old asset.
                    // Rebind only the native placement to a fresh source record.
                    const assetId = item.filename && (asset?.type !== 'image' || asset.props.name !== item.filename)
                        ? this.createNativeImageAsset(item.filename, geometry?.w ?? live.props.w, geometry?.h ?? live.props.h)
                        : live.props.assetId
                    const uuid = bytesToUuidLE(item.uuid.value)
                    const texture = imageTexture(item.vertices) ?? { crop: null, flipX: false, flipY: false }
                    const geometryChanged = geometry && (live.x !== geometry.x || live.y !== geometry.y ||
                        live.rotation !== geometry.rotation || live.props.w !== geometry.w || live.props.h !== geometry.h)
                    const previousQuad = this.inkImageSources.get(key)?.vertices
                    // Native files store quad coordinates as float32. Compare
                    // the source, not rounding differences in SDK geometry.
                    const sourceGeometryChanged = previousQuad && (previousQuad.length !== item.vertices.length ||
                        previousQuad.some((value, i) => Math.fround(value) !== Math.fround(item.vertices[i]!)))
                    if (assetId !== live.props.assetId || live.meta.weftNativeImageUuid !== uuid ||
                        prev.dx !== off.dx || prev.dy !== off.dy || geometryChanged || sourceGeometryChanged) {
                        const { w, h, ...position } = geometry ?? { w: live.props.w, h: live.props.h }
                        change = { id: existing, type: 'image', ...position, props: { w, h, assetId, ...texture },
                            meta: { ...live.meta, weftNativeImageUuid: uuid, weftAnchorX: off.dx, weftAnchorY: off.dy,
                                ...(sourceGeometryChanged &&
                                    { weftNativeGeometry: Number(live.meta.weftNativeGeometry ?? 0) + 1 }) } }
                    }
                    this.inkImageSources.set(key, item)
                    if (assetId && item.filename) this.loadNativeImage(assetId, item.filename)
                } else if (lineChanged) {
                    const points = this.nativePointsInParent(item.points, off, live)
                    const record = lineToDrawShape(existing, { ...item, points: item.points.map((point, index) => ({
                        ...point, x: points[index]!.x / RM_SCALE, y: points[index]!.y / RM_SCALE,
                    })) })
                    if (record) change = { ...record, rotation: 0,
                        props: { ...record.props, scaleX: 1, scaleY: 1 },
                        meta: { ...live.meta, ...record.meta, rmArgb, weftAnchorX: off.dx, weftAnchorY: off.dy,
                            weftNativeGeometry: Number(live.meta.weftNativeGeometry ?? 0) + 1 } }
                } else if (prev.dx !== off.dx || prev.dy !== off.dy) {
                    change = { id: existing, type: live.type, ...this.shiftForAnchor(live, prev, off) }
                }
                if (change) moves.push({ key, offset: off, change })
                if (item.kind === 'line') this.inkLineSources.set(key, item)
                continue
            }
            // A rebase may refresh the page before the local commit returns.
            // Leave this one placement for its own user-sourced Undo step.
            if (localPhoto ? item.kind !== 'image' || item.filename !== localPhoto :
                item.kind === 'image' && item.filename && this.insertingPhotos.has(item.filename)) continue
            const native = 'native-' + ref.authorUuid + '-' + ref.clock
            let id = grouped?.get(key)?.id ?? createShapeId(native)
            for (let i = 1; reserved.has(id) || this.editor.getShape(id); i++) id = createShapeId(native + '-' + i)
            reserved.add(id)
            const record = item.kind === 'image' ? this.imageRecord(id, item, off) : lineToDrawShape(id, item)
            if (!record) continue
            if (record.type === 'draw') {
                record.x += off.dx * RM_SCALE
                record.y += off.dy * RM_SCALE
                record.meta = { ...record.meta, rmArgb, weftAnchorX: off.dx, weftAnchorY: off.dy }
            }
            // Imported geometry is already in page space. Avoid SDK auto-parenting
            // to a local frame or focused group when a remote item arrives.
            record.parentId = page
            records.push({ shape: record, key, offset: off, line: item.kind === 'line' ? item : undefined,
                ...(item.kind === 'image' && { image: item }) })
        }
        console.debug(
            `weft:render ink-walk ${records.length} recs ${moves.length} moves +${(performance.now() - _t).toFixed(0)}ms`,
        )
        // ONE batched insert preserves the walk order (createShapes stacks
        // the array bottom-to-top the same way sequential calls did) and
        // costs one store transaction instead of one per stroke.
        const _c = performance.now()
        if (gaps.length) {
            // Pick a free interval immediately before each existing native
            // sibling. Include unrelated page shapes when finding occupied indices.
            const predecessor = new Map<IndexKey, IndexKey | null>()
            let previous: IndexKey | null = null
            for (const id of this.editor.getSortedChildIdsForParent(page)) {
                const index = this.editor.getShape(id)!.index
                if (index === previous) continue
                predecessor.set(index, previous)
                previous = index
            }
            for (const { start, end, upper } of gaps) {
                const indices = getIndicesBetween(predecessor.get(upper), upper, end - start)
                for (let i = start; i < end; i++) records[i]!.shape.index = indices[i - start]!
                predecessor.set(upper, indices.at(-1)!)
            }
        }
        if (records.length) {
            const shapes = records.map(({ shape }) => shape)
            const room = this.editor.options.maxShapesPerPage - this.editor.getCurrentPageShapeIds().size
            if (localPhoto) this.editor.markHistoryStoppingPoint('insert photo')
            this.editor.createShapes(shapes)
            if (room > 0 && shapes.length > room) {
                // The SDK rejects oversized batches atomically. Before the mixed
                // batch, photos used their available slots before the ink batch.
                const photos = shapes.filter(shape => shape.type === 'image').slice(0, room)
                if (photos.length) this.editor.createShapes(photos)
            }

            const created = this.editor.getCurrentPageShapeIds()
            const unusedAssets: TLAssetId[] = []
            for (const { shape, key, offset, line, image } of records) {
                if (created.has(shape.id)) {
                    this.inkShapes.set(key, shape.id)
                    this.inkShapeOff.set(key, offset)
                    if (line) this.inkLineSources.set(key, line)
                    if (image) this.inkImageSources.set(key, image)
                } else if (shape.type === 'image' && shape.props?.assetId) {
                    unusedAssets.push(shape.props.assetId)
                }
            }
            if (unusedAssets.length) this.editor.deleteAssets(unusedAssets)
        }
        if (moves.length) {
            this.editor.run(() => this.editor.updateShapes(moves.map(({ change }) => change)), {
                history: 'ignore',
                ignoreShapeLock: true,
            })
            for (const { key, offset, change } of moves) {
                const shape = this.editor.getShape(change.id)
                if (shape && shape.meta.weftAnchorX === offset.dx && shape.meta.weftAnchorY === offset.dy) {
                    this.inkShapeOff.set(key, offset)
                }
            }
        }
        console.debug(`weft:render ink-createShapes +${(performance.now() - _c).toFixed(0)}ms`)
        if (!localPhoto) this.syncDeviceTextShape()
    }

    private nativePointsInParent(
        points: readonly { x: number; y: number }[],
        off: { dx: number; dy: number },
        shape?: TLShape,
    ) {
        const parent = shape && !isPageId(shape.parentId)
            ? Mat.Inverse(this.editor.getShapeParentTransform(shape)) : undefined
        return points.map(({ x, y }) => {
            const point = { x: (x + off.dx) * RM_SCALE, y: (y + off.dy) * RM_SCALE }
            return parent ? Mat.applyToPoint(parent, point) : point
        })
    }

    private nativeImageGeometry(
        item: { vertices: number[] },
        off: { dx: number; dy: number },
        shape?: TLShape,
    ) {
        const v = item.vertices
        if (v.length < 14) return
        const [top, right, bottom] = this.nativePointsInParent([
            { x: v[0]!, y: v[1]! }, { x: v[4]!, y: v[5]! }, { x: v[12]!, y: v[13]! },
        ], off, shape)
        const dx = right!.x - top!.x
        const dy = right!.y - top!.y
        const w = Math.hypot(dx, dy)
        const h = Math.hypot(bottom!.x - top!.x, bottom!.y - top!.y)
        if (!(w > 0) || !(h > 0)) return
        return { x: top!.x, y: top!.y, rotation: Math.atan2(dy, dx), w, h }
    }

    private imageRecord(
        id: TLShapeId,
        item: { filename: string | null; vertices: number[]; uuid: { value: Uint8Array } },
        anchorOff?: { dx: number; dy: number },
    ): TLShapePartial<TLImageShape> | null {
        if (!item.filename) return null
        const filename = item.filename
        const geometry = this.nativeImageGeometry(item, anchorOff ?? NO_ANCHOR)
        if (!geometry) return null
        const { w, h, ...position } = geometry
        const assetId = this.createNativeImageAsset(filename, w, h)
        // Admission is synchronous. Do not fetch assets for rejected shapes.
        queueMicrotask(() => {
            if (!this.disposed) this.loadNativeImage(assetId, filename)
        })
        return {
            id,
            type: 'image',
            ...position,
            props: { assetId, w, h, ...imageTexture(item.vertices) },
            meta: { rmBrush: 'rm-image', weftNativeImageUuid: bytesToUuidLE(item.uuid.value),
                weftAnchorX: anchorOff?.dx ?? 0, weftAnchorY: anchorOff?.dy ?? 0 },
        }
    }

    private createNativeImageAsset(filename: string, w: number, h: number): TLAssetId {
        const mime = /\.jpe?g$/i.test(filename) ? 'image/jpeg' : 'image/png'
        // tldraw accepts a data URL. Replace the placeholder once the journal decrypts the asset.
        const assetId = AssetRecordType.createId()
        this.editor.createAssets([
            {
                id: assetId,
                typeName: 'asset',
                type: 'image',
                props: {
                    // 1x1 transparent PNG: an empty src renders tldraw's
                    // BLACK broken-image box for the whole fetch (owner:
                    // "images are black for a LONG time"); blank beats black
                    src: EMPTY_PHOTO_SRC,
                    w,
                    h,
                    name: filename,
                    isAnimated: false,
                    mimeType: mime,
                },
                meta: {},
            },
        ])
        return assetId
    }

    private readonly nativeImageFiles = new Map<TLAssetId, string>()
    private readonly loadingNativeImages = new Map<TLAssetId, AbortController>()

    private loadNativeImage(id: TLAssetId, filename: string, refresh = false): void {
        if (!this.opts.notebook.current()) return
        const asset = this.editor.getAsset(id)
        if (asset?.type !== 'image' || asset.props.name !== filename) {
            this.nativeImageFiles.delete(id)
            return
        }
        const existing = this.loadingNativeImages.get(id)
        if (refresh) existing?.abort()
        else if (existing || asset.props.src !== EMPTY_PHOTO_SRC) return
        this.nativeImageFiles.set(id, filename)
        const loading = new AbortController()
        this.loadingNativeImages.set(id, loading)
        const install = (url: string | null) => {
            if (this.disposed || !this.opts.notebook.current() || loading.signal.aborted || !url) return
            const live = this.editor.getAsset(id)
            if (live?.type === 'image' && live.props.name === filename && live.props.src !== url) {
                // An authenticated image may finish loading in a read-only preview.
                this.remote(() => this.editor.store.put([{ ...live, props: { ...live.props, src: url } }]))
            }
        }
        void this.notebookImage(this.opts.notebook, filename).then(install).catch(() => {
            if (!this.disposed && !loading.signal.aborted) this.opts.notebook.status({ error: 'Couldn’t load an image.' })
        }).finally(() => {
            if (this.loadingNativeImages.get(id) === loading) this.loadingNativeImages.delete(id)
        })
    }

    private async notebookImage(notebook: NotebookPage, name: string): Promise<string> {
        if (!/^[a-z0-9_-]{1,128}\.(png|jpe?g)$/i.test(name)) throw Error()
        const data = await notebook.asset(name)
        if (!data) throw Error()
        const blob = new Blob([data.slice()], { type: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg' })
        return new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result as string)
            reader.onerror = () => reject(reader.error)
            reader.readAsDataURL(blob)
        })
    }

    // ----- local edits -> engine -----

    private editOverlay(id: TLShapeId): OverlayEdit {
        const prior = this.pending.get(id)
        const version = this.shapeEditVersion(id)
        if (prior?.kind === 'overlay') {
            prior.version = version
            return prior
        }
        const edit: OverlayEdit = { kind: 'overlay', version, layer: this.activeLayer, projection: 'metadata' }
        this.pending.set(id, edit)
        return edit
    }

    private queueArrow(id: TLShapeId): void {
        const arrow = this.editor.getShape(id)
        if (arrow?.type === 'arrow' && !arrow.meta.detached) this.editOverlay(id).projection = 'content'
    }

    private queueInk(id: TLShapeId, before: TLDrawShape | null): void {
        const edit = this.pending.get(id)
        // A pasted stroke belongs to the layer selected at the gesture.
        // A later group transform needs the full pose but keeps that layer.
        if (edit?.kind !== 'ink') this.pending.set(id, { kind: 'ink', before, layer: this.activeLayer })
        else if (!before) edit.before = null
    }

    private queueGroupMembership(parent: TLShape['parentId']): void {
        if (isShapeId(parent) && this.editor.getShape(parent)?.type === 'group') {
            this.editOverlay(parent).projection = 'content'
        }
    }

    private queueNativeOrder(shape: TLShape, before?: TLShape): void {
        if (before && before.parentId !== shape.parentId) this.queueGroupMembership(before.parentId)
        this.queueGroupMembership(shape.parentId)
        this.orderedInk.add(shape.id)
        if (!this.pending.has(shape.id)) this.pending.set(shape.id, { kind: 'order' })
    }

    private noteChange(record: TLShape, before?: TLShape, preservedPose = false): void {
        if (record.typeName !== 'shape') return
        const prior = this.pending.get(record.id)
        if (prior?.kind === 'delete') {
            // Undo before the erase flushes resumes any earlier gesture.
            if (prior.interrupted) this.pending.set(record.id, prior.interrupted)
            else this.pending.delete(record.id)
        }
        if (record.meta.rmBrush && !before) {
            this.queueGroupMembership(record.parentId)
            if (prior?.kind === 'delete') return
            const erased = this.erased.get(record.id)
            if (erased) this.pending.set(record.id, erased.interrupted ?? { kind: 'restore' })
            else if (record.meta.weftCopyOf) {
                if (record.type === 'image') this.pending.set(record.id, { kind: 'image' })
                else this.queueInk(record.id, null)
            }
            return
        }
        if (record.meta.rmBrush && before && (record.index !== before.index || record.parentId !== before.parentId)) {
            this.queueNativeOrder(record, before)
        }
        if (record.meta.rmBrush && before && record.x === before.x && record.y === before.y &&
            record.rotation === before.rotation && record.parentId === before.parentId) {
            if (sameNativeShapeGeometry(before, record)) return
        }
        if (record.meta.rmBrush) {
            if (record.type === 'image' && record.meta.rmBrush === 'rm-image') {
                this.pending.set(record.id, { kind: 'image' })
            } else if (record.type === 'draw') {
                this.queueInk(record.id, before?.type === 'draw' ? before : null)
            }
            return
        }
        // A container can move or cross a sibling without an event on its
        // children. Keep geometry and ordering separate so grouping an
        // untouched native pen stroke does not round-trip its samples.
        if (record.type === 'group' || record.type === 'frame') {
            const moved = !preservedPose && before && (record.x !== before.x || record.y !== before.y ||
                record.rotation !== before.rotation || record.parentId !== before.parentId)
            const ordered = !before || record.index !== before.index || record.parentId !== before.parentId
            if (moved || ordered) for (const id of this.editor.getShapeAndDescendantIds([record.id])) {
                if (id === record.id) continue
                const child = this.editor.getShape(id)
                if (!child || child.meta.detached) continue
                if (child.meta.rmBrush) {
                    if (ordered) this.queueNativeOrder(child)
                    if (moved) {
                        if (child.type === 'image') this.pending.set(id, { kind: 'image' })
                        else this.queueInk(id, null)
                    }
                } else if (SYNCABLE.has(child.type)) {
                    const edit = this.editOverlay(id)
                    if (ordered) edit.index = child.index
                    if (moved) edit.projection = 'content'
                }
                for (const binding of this.editor.getBindingsToShape(id, 'arrow')) this.queueArrow(binding.fromId)
            }
        }
        if (!SYNCABLE.has(record.type)) return
        // a detached shape is FROZEN: re-projecting it would re-render stale
        // props over the tablet's diverged ink and push erased strokes back
        // to the device. Only an explicit RE-ATTACH re-projects it.
        if ((record.meta as { detached?: boolean })?.detached) return
        // Store user intent before any display mask or asynchronous projection.
        const edit = this.editOverlay(record.id)
        if (!before || before.opacity !== record.opacity) {
            edit.opacity = { opacity: record.opacity, opacityVersion: edit.version }
        }
        if (!before || before.index !== record.index || before.parentId !== record.parentId) {
            edit.index = record.index
        }
        if ((record.type === 'draw' || record.type === 'highlight') && !(record as TLDrawShape).props.isComplete) {
            edit.projection = 'drawing'
            return
        }
        // A metadata change never cancels an earlier content projection.
        if (edit.projection === 'metadata' && (edit.index || edit.opacity) && before &&
            before.parentId === record.parentId && before.type === record.type && before.x === record.x &&
            before.y === record.y && before.rotation === record.rotation && isEqual(before.props, record.props)) return
        edit.projection = 'content'
    }

    private schedule(): void {
        if (this.debounce) clearTimeout(this.debounce)
        // A burst of edits shares a single journal revision.
        this.debounce = setTimeout(() => void this.flush().catch(() => {}), EDIT_DEBOUNCE_MS)
    }

    private deferOpacityWhilePending(id: string): boolean {
        const edit = this.pending.get(id as TLShapeId)
        if (edit?.kind === 'overlay') edit.repaint = true
        return edit?.kind === 'overlay' || edit?.kind === 'delete'
    }

    private get hasDeferredText(): boolean {
        return [...this.pending.values()].some(edit => edit.kind === 'overlay' && edit.projection === 'deferred')
    }

    private trackCommand(work: Promise<void>): Promise<void> {
        this.pendingCommands.add(work)
        void work.finally(() => this.pendingCommands.delete(work)).catch(() => {})
        return work
    }

    private async applyLocal(ops: LocalOp[], render?: () => void): Promise<void> {
        if (this.disposed || this.opts.notebook.preview) return
        const failure = this.saveFailure
        try {
            await this.session.apply(ops, () => {
                if (!this.disposed) render?.()
            })
        } catch (error) {
            if (!this.disposed) {
                this.saveFailure = Symbol()
                if (this.drawStagePending) this.drawSaveFailed = true
                this.opts.notebook.status({ error: 'Couldn’t save edits.' })
            }
            throw error
        }
        // The journal writes the whole queue, including any previous failure.
        if (!this.disposed && failure) this.clearSaveFailure(failure)
    }

    private clearSaveFailure(failure: symbol | null): void {
        if (this.saveFailure !== failure) return
        this.saveFailure = null
        if (this.drawSaveFailed) {
            this.drawSaveFailed = false
            if (!this.drawStagePending) this.opts.notebook.status('saved')
        }
    }

    get idleNotebook() {
        if (!this.opts.notebook.preview && !this.disposed && this.initialCameraReady.get() &&
            !this.editor.inputs.getIsPointing() && !this.hasUnsavedEdits && !this.session.pendingCount) return this.session
        return undefined
    }

    completeNavigationGesture(): void {
        if (!this.disposed && this.editor?.inputs.getIsPointing()) this.editor.complete()
    }

    blurForNavigation(): void {
        // tldraw also handles keyboard shortcuts above the canvas container.
        this.editor?.blur()
    }

    restoreNavigationFocus(): void {
        if (!this.disposed) this.editor?.focus({ focusContainer: false })
    }

    get hasUnsavedEdits(): boolean {
        if (this.disposed) return false
        // tldraw batches store listeners until the next animation frame.
        // Navigation must observe edits made in the same event as the click.
        this.editor?.store._flushHistory()
        return !!this.editor?.getEditingShapeId() || this.textCommands.length > 0 ||
            !!this.deviceTextConflict || !!this.deviceTextWork || !!this.saveFailure || this.pendingCommands.size > 0 ||
            !!this.flushing || this.pending.size > 0
    }

    private deferredLabels() {
        return [...this.pending].flatMap(([id, edit]) => {
            if (edit.kind !== 'overlay' || edit.projection !== 'deferred') return []
            const shape = this.editor.getShape(id)
            const text = shape && extractPlainText(shape.props as { richText?: unknown; text?: string })
            return text ? [{ id, edit, shape, text }] : []
        })
    }

    /** Keep the outgoing editor alive until its completed edits reach local storage. */
    async saveBeforeNavigation(): Promise<void> {
        if (!this.session || this.disposed || this.opts.notebook.preview) return
        try {
            do {
                this.editor.complete()
                if (this.editor.getEditingShapeId()) this.editor.setEditingShape(null)
                this.editor.store._flushHistory()
                if (this.debounce) clearTimeout(this.debounce)
                if (this.textCommands.length || this.deviceTextWork) await this.flushText()
                if (this.deviceTextConflict && this.opts.notebook.current()) throw new Error('Copy your text draft before leaving')
                await Promise.all([...this.pendingCommands])
                await this.flush()
                if (this.disposed) return
                // A sign-out hides the editor before draining it. The owner
                // can no longer correct rejected text in that tab.
                const { notebook } = this.opts
                if (!notebook.current() && notebook.pendingText && (this.deviceTextConflict || this.hasDeferredText)) {
                    const draft = this.deviceTextConflict
                    const labels = this.deferredLabels().filter(l => l.shape?.type === 'text')
                    const text = [draft?.text, ...labels.map(l => l.text)].filter(Boolean).join('\n\n')
                    if (text) await notebook.pendingText(text, true)
                    if (draft && this.deviceTextConflict === draft) this.setDeviceTextConflict(null)
                    for (const { id, edit, shape } of labels) {
                        if (this.pending.get(id) === edit && this.editor.getShape(id) === shape) this.pending.delete(id)
                    }
                }
                const missingFont = this.missingProjectionFonts().size > 0
                const gestureInProgress = [...this.pending.values()].some(edit =>
                    edit.kind === 'overlay' ? edit.projection === 'drawing' :
                        (edit.kind === 'ink' || edit.kind === 'image') && this.editor.inputs.getIsPointing())
                if (missingFont || this.hasDeferredText || gestureInProgress) throw new Error('Some edits could not be projected yet')
                const failure = this.saveFailure
                await this.session.savePending()
                if (this.disposed) return
                this.clearSaveFailure(failure)
                this.rebuildSceneWhenIdle()
                this.finishDrawStageIfDrained()
                // Input can arrive while the IndexedDB transaction commits.
            } while (!this.disposed && this.hasUnsavedEdits)
        } catch (e) {
            if (!this.deviceTextConflict && !this.textCommands.length) this.saveFailure = Symbol()
            throw e
        }
    }

    private flush(stageDraw = false): Promise<void> {
        if (this.flushing) return this.flushing.then(
            () => this.flush(stageDraw),
            (error) => {
                if (stageDraw && !this.disposed && this.pending.size > 0) this.schedule()
                throw error
            },
        )
        if (stageDraw && !this.hasOnlyFreshCompletedDraws()) {
            if (this.pending.size > 0) this.schedule()
            return Promise.resolve()
        }
        const work = this.flushBatch(stageDraw)
        this.flushing = work
        const clear = () => { if (this.flushing === work) this.flushing = null }
        void work.then(() => {
            clear()
            this.rebuildSceneWhenIdle()
            this.finishDrawStageIfDrained()
        }, clear).catch(() => {})
        return work
    }

    private finishDrawStageIfDrained(): void {
        // The pen fast path can hand the edits back to the normal debounce
        // if mixed work joins while a prior write commits. A resolved fast
        // path is not a durability signal. Only a successful drain is.
        if (this.disposed || !this.drawStagePending || this.drawSaveFailed ||
            this.flushing || this.pending.size > 0) return
        this.drawStagePending = false
        this.opts.notebook.status('saved')
    }

    private async flushBatch(stageDraw: boolean): Promise<void> {
        if (this.disposed) return
        // A pending refresh can fire between pointer-up and the next frame.
        if (this.pendingAnchorReflow && !stageDraw) this.editor.store._flushHistory()
        const missing = this.missingProjectionFonts()
        if (missing.size) {
            await Promise.all([...missing].map(key => this.ensureFont(key)))
            if (this.disposed) return
        }
        const ops: LocalOp[] = []

        // Detach the batch before any journal await. New gestures always
        // enter a fresh queue. Deferred edits keep all their fields.
        const batch = this.pending
        this.pending = new Map()
        const overlay = new Map<TLShapeId, OverlayEdit>()
        const replacements = new Map<TLShapeId, NativeReplacement>()
        const inkMoves = new Map<TLShapeId, InkGesture>()
        const ordered = new Set<TLShapeId>()
        let deleting = false
        let moving = false
        for (const [id, edit] of batch) {
            if (edit.kind === 'delete') {
                deleting = true
                if (this.session.currentOverlay.shapes.some(s => s.shapeId === id)) {
                    ops.push({ type: 'remove-shape', shapeId: id, version: edit.version })
                }
            } else if (edit.kind === 'overlay') {
                if (edit.projection === 'drawing') this.pending.set(id, edit)
                else overlay.set(id, edit)
            } else if (this.editor.getShape(id)) {
                // A move and its erase can share a save. Bake the restored
                // pose into one replacement, just as for an ordinary move.
                if (this.editor.inputs.getIsPointing()) {
                    this.pending.set(id, edit)
                    moving = true
                } else if (edit.kind === 'restore') {
                    const erased = this.erased.get(id)
                    if (erased) replacements.set(id, erased.placement)
                } else if (edit.kind === 'ink') inkMoves.set(id, edit)
                else if (edit.kind === 'image') {
                    const op = this.projectImageMove(id)
                    if (op) replacements.set(id, op)
                }
            }
            if (!this.pending.has(id) && this.orderedInk.delete(id) && edit.kind !== 'delete') ordered.add(id)
        }
        if (moving) this.schedule() // pointer release may emit no store change
        const transforms = this.projectInkTransforms(ops, inkMoves, replacements)
        for (const id of this.projectionOrder(replacements)) ops.push(replacements.get(id)!)
        if (deleting && this.inkShapes.size) this.eraseNative(batch, ops)
        const projected: string[] = []
        let orders: Map<string, OverlayShape> | undefined
        for (const shapeId of this.projectionOrder(overlay)) {
            const shape = this.editor.getShape(shapeId)
            // A tablet detach can arrive between capture and projection.
            if (!shape || shape.meta.detached) continue
            const edit = overlay.get(shapeId)!
            const { index, version, opacity } = edit
            const orderVersion = index === shape.index ? version : undefined
            if (edit.projection === 'metadata') {
                if (opacity) ops.push({ type: 'set-opacity', shapeId, opacity: opacity.opacity, version: opacity.opacityVersion })
                if (orderVersion && index !== undefined) {
                    orders ??= new Map(this.session.currentOverlay.shapes.map(s => [s.shapeId, s]))
                    const stored = orders.get(shapeId)
                    if (stored) ops.push({ type: 'set-browser-index', shapeId, index, version })
                }
                continue
            }
            const op = this.projectionReady(shape)
                ? this.projectShape(shape, orderVersion, opacity, version, edit.layer)
                : RETRY_TEXT_PROJECTION
            if (op === RETRY_TEXT_PROJECTION) {
                edit.projection = 'deferred'
                this.pending.set(shapeId, edit)
            } else if (op) {
                ops.push(op)
                projected.push(shapeId)
            }
        }
        if (this.hasDeferredText) {
            if (this.retryTimer) clearTimeout(this.retryTimer)
            this.retryTimer = setTimeout(() => void this.schedule(), 2000)
            const text = this.deferredLabels().map(label => label.text).join('\n\n')
            if (text) await this.opts.notebook.pendingText?.(text)
        }

        const orderChanged = this.capturePaintOrder(ops, replacements, transforms, ordered)
        if (ops.length && !this.disposed) {
            await this.applyLocal(ops, () => {
                if (this.disposed) return
                if (transforms.length) this.rebindTransformedInk(transforms)
                if (replacements.size) this.rebindNative(replacements)
                for (const id of projected) this.projectedShapeIds.add(id)
                const accepted = this.session.currentOverlay
                const wonByPeer = ops.some(op => {
                    if (op.type !== 'upsert-shape' && op.type !== 'remove-shape') return false
                    const id = op.type === 'upsert-shape' ? op.shape.shapeId : op.shapeId
                    const submitted = op.type === 'upsert-shape' ? op.shape.version : op.version
                    const shape = accepted.shapes.find(candidate => candidate.shapeId === id)
                    const winner = shape?.version ?? accepted.tombstones?.[id]
                    return winner && (winner.ts > submitted.ts ||
                        (winner.ts === submitted.ts && winner.actor > submitted.actor))
                })
                if (wonByPeer) this.reconcileToSessionState()
                else if (this.hasHiddenLayers) this.applyLayerVisibility()
                else for (const op of ops) {
                    // Avoid walking the page on every stroke when all layers are visible.
                    if (op.type === 'upsert-shape' && op.layer) {
                        const layer = accepted.shapes.find(s => s.shapeId === op.shape.shapeId)?.layer
                        if (layer) this.overlayLayers.set(op.shape.shapeId, layer)
                    }
                }
                if (orderChanged || this.browserOrderNeedsRefresh) {
                    this.remote(() => this.applyBrowserOrder())
                }
            })
        }
        if (!this.disposed && !this.pending.size && !this.session.pendingCount) await this.opts.notebook.pendingText?.('')
        if (!this.disposed) this.applyDeferredOpacity(overlay)
        if (!this.disposed && this.pendingAnchorReflow) {
            if (this.editor.inputs.getIsPointing()) {
                this.schedule()
            } else {
                // Another drag may have landed while this batch was saving.
                this.editor.store._flushHistory()
                this.pendingAnchorReflow = false
                this.refreshTextLayout()
            }
        }
    }

    /** A tombstone no longer carries a value. Keep the original samples
     * or placement for Undo on this canvas. */
    private eraseNative(batch: ReadonlyMap<TLShapeId, ShapeEdit>, ops: LocalOp[]): void {
        const doc = this.session.document
        const resolver = new RefResolver(doc)
        for (const [id, source] of doc.tree().walk()) {
            if (source.kind !== 'image' && source.kind !== 'line') continue
            const item = resolver.toRef(id)
            if (!item) continue
            const key = itemRefKey(item)
            const shape = this.inkShapes.get(key)
            const edit = shape && batch.get(shape)
            if (!shape || edit?.kind !== 'delete') continue
            this.erased.set(shape, {
                placement: { type: 'restore-ink', source, item, argb: this.nativeColors(doc).get(key) },
                interrupted: edit.interrupted,
            })
            this.dropInkBinding(key)
            ops.push({ type: 'remove-ink', items: [item] })
        }
    }

    private applyDeferredOpacity(batch: ReadonlyMap<TLShapeId, OverlayEdit>): void {
        // A peer patch skipped during a local edit may not be sent again.
        const deferred = [...batch].flatMap(([id, edit]) => edit.repaint ? [id] : [])
        if (!deferred.length) return
        this.editor.store._flushHistory()
        const ready = deferred.filter(id => !this.deferOpacityWhilePending(id))
        if (!ready.length) return
        const accepted = new Map(this.session.currentOverlay.shapes.map(shape => [shape.shapeId, shape]))
        const updates: { id: TLShapeId; type: string; opacity: number }[] = []
        for (const id of ready) {
            const winner = accepted.get(id)
            const live = this.editor.getShape(id)
            if (!winner || !live || live.type !== overlayShapeType(winner)) continue
            const opacity = displayOpacity(winner)
            if (live.opacity !== opacity) updates.push({ id: live.id, type: live.type, opacity })
        }
        if (updates.length) {
            this.remote(() => this.editor.run(() => this.editor.updateShapes(updates as never), { ignoreShapeLock: true }))
        }
    }

    editRootText(edit: RootTextEdit): Promise<void> {
        return this.trackCommand(this.applyRootText(edit))
    }

    private async prepareRootTextEdit(): Promise<void> {
        // Project edits against their original anchor offsets before
        // applying the text change that will reflow the scene.
        if (this.debounce) clearTimeout(this.debounce)
        await this.ensureFont()
        if (this.disposed) return
        this.editor.store._flushHistory()
        await this.flush()
    }

    private async applyRootText(edit: RootTextEdit): Promise<void> {
        await this.prepareRootTextEdit()
        if (this.disposed) return
        await this.applyLocal([{ type: 'edit-root-text', ...edit }], () => {
            this.requestSceneRebuild()
            void this.settleDeviceFonts()
            this.onMetaChanged?.()
        })
    }

    /** Ordered live char id keys of the root text — the positional map the
     *  device-text commit diff aligns against the editor string (one entry
     *  per visible code point). */
    rootTextPositions(): { key: string }[] {
        const text = this.session.visibleText
        if (!text) return []
        return rootTextCharPositions(text)
            .filter((c) => !c.deleted)
            .map((c) => ({ key: crdtIdKey(c.id) }))
    }

    /** Keep the device-text SHAPE in lockstep with the root text: one shape
     *  per page, pinned at the column rect, sized by the shared layout (the
     *  same math the ink anchors use). */
    syncDeviceTextShape(): void {
        const id = 'shape:device-text' as TLShapeId
        // NEVER rewrite the shape while the user is typing in it: replacing
        // richText mid-edit resets the TipTap caret to the document start, so
        // an echo landing between keystrokes teleported the cursor and the
        // next characters landed at position 0 (" EDITEDHello device...").
        // Remember the exact native state behind the shape the user saw.
        // A rejected draft keeps its rich text and the revision it was typed against.
        if (this.editor.getEditingShapeId() === id || this.textCommands.length || this.deviceTextConflict?.editable) return
        const doc = this.session.document
        const text = this.session.visibleText
        this.opts.onHiddenText?.(!this.session.canEditText)
        const block = doc.rootTextBlock
        const existing = this.editor.getShape(id)
        if (!text || !block) {
            this.projectedDeviceText = null
            if (existing) this.remote(() => this.editor.deleteShapes([id]))
            return
        }
        const paragraphs = linearizeRootText(text)
        const richText = paragraphsToRichText(paragraphs)
        const measure = canvasMeasure()
        const layout = layoutText(paragraphs, text.width, measure)
        // per-LINE hit boxes (shape-space px): the shape is clickable on its
        // text and nowhere else — empty typed lines must not eat ink clicks
        const lines: { x: number; y: number; w: number; h: number }[] = []
        paragraphs.forEach((p, pi) => {
            const para = layout.paras[pi]!
            const m = metricsFor(p.style, p.sizeCode, p.indentLevel)
            const full = p.spans.map((s) => s.text).join('')
            para.lineStarts.forEach((start, li) => {
                const end =
                    li + 1 < para.lineStarts.length ? para.lineStarts[li + 1]! : full.length
                const lineText = full.slice(start, end).trimEnd()
                if (!lineText) return
                // plain paragraphs render inset by the device text pad
                const markerX = m.checkbox?.xInk ?? m.marker?.xInk
                const leftInk =
                    markerX !== undefined
                        ? Math.min(markerX, m.indentInk)
                        : m.indentInk || DEVICE_TEXT_LEFT_MARGIN_INK
                const textStartInk = m.indentInk || DEVICE_TEXT_LEFT_MARGIN_INK
                const wInk = textStartInk - leftInk + para.lineWidthsInk[li]!
                lines.push({
                    x: Math.round(leftInk * RM_SCALE * 100) / 100,
                    y: Math.round((para.topInk + li * para.lineStrideInk) * RM_SCALE * 100) / 100,
                    w: Math.round(wInk * RM_SCALE * 100) / 100,
                    h: Math.round(para.lineStrideInk * RM_SCALE * 100) / 100,
                })
            })
        })
        const record = {
            id,
            type: 'device-text' as const,
            // the column origin is posX exactly; the device's left text pad
            // applies to PLAIN paragraphs only (list/checkbox indents are
            // absolute from posX) and lives in the stylesheet, not here
            x: text.posX * RM_SCALE,
            y: text.posY * RM_SCALE,
            isLocked: false,
            props: {
                w: text.width * RM_SCALE,
                h: Math.max(layout.bottomInk * RM_SCALE, 24),
                richText,
                lines,
            },
            meta: { weft: true, layoutGen: this.layoutGen },
        }
        this.remote(() => {
            if (existing) this.editor.updateShape(record as never)
            else {
                // Native ink paints above the root text. Insert the column
                // beneath existing page shapes even when ink projected first.
                const parentId = this.editor.getCurrentPageId()
                const [firstId] = this.editor.getSortedChildIdsForParent(parentId)
                const index = getIndexBelow(firstId ? this.editor.getShape(firstId)?.index : null)
                this.editor.createShape({ ...record, parentId, index } as never)
            }
        })
        const shape = this.editor.getShape(id)
        this.projectedDeviceText = {
            state: this.textHistory.observe(doc),
            richText: shape?.type === 'device-text' ? shape.props.richText : richText,
        }
    }

    get canEditDeviceText(): boolean {
        return !this.opts?.notebook?.preview && !!this.session?.canEditText &&
            !this.textCommands.length && !this.deviceTextWork && !this.deviceTextConflict
    }

    private setDeviceTextConflict(conflict: StudioController['deviceTextConflict']): void {
        this.deviceTextConflict = conflict
        if (!this.disposed) this.opts.onDeviceTextConflict?.(conflict)
    }

    startDeviceTextEdit() {
        this.textMark = this.editor.markHistoryStoppingPoint('reMarkable text')
    }

    editDeviceTextDraft(): void {
        const draft = this.deviceTextConflict
        const id = 'shape:device-text' as TLShapeId
        const base = this.projectedDeviceText
        if (!draft?.editable || !base || !this.editor.getShape(id)) return
        this.setDeviceTextConflict(null)
        this.editor.setCurrentTool('select')
        // Re-enter from the original projection. Undo of the corrected edit
        // must return there, even if the user drew between attempts.
        this.remote(() => this.editor.updateShape({ id, type: 'device-text', props: { richText: base.richText } }))
        this.editor.setEditingShape(id)
        if (this.editor.getEditingShapeId() !== id) this.setDeviceTextConflict(draft)
        else this.editor.updateShape({ id, type: 'device-text', props: { richText: draft.richText } })
    }

    useCurrentDeviceText(): void {
        this.setDeviceTextConflict(null)
        this.syncDeviceTextShape()
    }

    /** Commit a finished device-text edit (tldraw's TipTap doc): flatten to
     *  lines, diff the text (one insert + one delete range), then align
     *  paragraph styles where the user changed a node KIND. */
    commitDeviceText(richText: TLRichText): Promise<void> {
        if (!this.canEditDeviceText) return this.deviceTextWork ?? Promise.resolve()
        return this.queueText({ richText, base: this.projectedDeviceText })
    }

    // The canvas moves its history cursor synchronously. Keep every command
    // until the corresponding local save finishes, including back-to-back Undo.
    private queueText(command: TextCommand) {
        this.textCommands.push(command)
        return this.flushText()
    }

    private flushText(): Promise<void> {
        return this.deviceTextWork ??= this.drainText().finally(() => { this.deviceTextWork = null })
    }

    private async drainText(): Promise<void> {
        try {
            while (this.textCommands.length && !this.disposed) {
                await this.prepareRootTextEdit()
                if (this.disposed) return
                await this.saveText(this.textCommands[0]!)
                this.textCommands.shift()
            }
        } catch (error) {
            this.deviceTextSaveFailed = true
            if (!this.disposed) this.opts.notebook.status({ error: 'Couldn’t save text.' })
            throw error
        }
        if (this.disposed) return
        if (this.deviceTextSaveFailed) {
            this.deviceTextSaveFailed = false
            this.opts.notebook.status('saved')
        }
        this.requestSceneRebuild()
        void this.settleDeviceFonts()
        this.onMetaChanged?.()
    }

    private async saveText(command: TextCommand) {
        const { richText } = command
        const lines = richTextToLines(richText)
        const previous = 'from' in command ? command.from : command.base?.richText
        const formatted = !lines.every(plainParagraph) || (!!previous && !richTextToLines(previous).every(plainParagraph))
        const result = await this.session.applyStableLocalBatch(stage => {
            if (this.disposed) return false
            const before = this.session.document
            requireTextLayout(before)
            const current = before.rootTextBlock
            if ('from' in command) {
                const inverse = this.textHistory.inverse(command.from, richText, before)
                if (!inverse) return false
                const { deleteKeys, inserts } = inverse
                if (deleteKeys.length || inserts.length) stage({ type: 'edit-root-text', deleteKeys, inserts })
                if (!inverse.formatted) return false
            } else {
                const { base } = command
                if (base ? base.state !== this.textHistory.observe(before) : !!current) {
                    return !base || !isEqual(lines, richTextToLines(base.richText))
                }
                const edit = this.planDeviceTextContent(pageText(before), lines, !!current,
                    () => this.rootTextPositions().map(p => p.key))
                if (edit) stage({ type: 'edit-root-text', ...edit })
            }
            this.stageDeviceFormatting(requireTextLayout(this.session.document), lines, stage)
            return false
        }).catch((error: unknown) => {
            // An invalid edit needs a correction. Retrying only helps if
            // the local write failed, so leave those errors in the queue.
            if (!(error instanceof PageTextError)) throw error
            return error
        })
        if (result instanceof PageTextError || result.result) {
            const issue = result instanceof PageTextError ? { problem: result.message, editable: 'base' in command } : {}
            this.setDeviceTextConflict({ richText, text: lines.map(line => line.text).join('\n'), ...issue })
            if ('base' in command && !this.disposed) {
                this.editor.store._flushHistory()
                if (this.textMark) this.editor.bailToMark(this.textMark)
            }
        } else if (result.saved && previous) this.textHistory.remember(richText, previous, result.saved, formatted)
        this.textMark = undefined
    }

    private planDeviceTextContent(current: string, lines: RichLine[], hasText: boolean, keys: () => readonly string[]) {
        const draft = lines.map(line => line.text).join('\n')
        if (draft === current && hasText) return null
        // Native IDs are indexed by code points, including newline separators.
        // Untouched separators keep their paragraph style and anchored ink.
        const currentCp = [...current]
        const positions = keys()
        if (positions.length !== currentCp.length) throw new PageTextError(422, 'Weft couldn’t match this text to the page.')
        const diff = diffCodePoints(currentCp, [...draft])
        const deleteKeys = diff.deletes.map(index => positions[index]!)
        const inserts = diff.inserts.map(ins => ({
            afterKey: ins.after >= 0 ? positions[ins.after]! : null,
            text: ins.text,
        }))
        return {
            ...(hasText ? {} : { create: {} }),
            ...(inserts.length ? { inserts } : {}),
            ...(deleteKeys.length ? { deleteKeys } : {}),
        }
    }

    // Use the paragraph openers and character IDs after the text edit.
    private stageDeviceFormatting(
        after: Text | undefined,
        lines: RichLine[],
        stage: (edit: Extract<LocalOp, { type: 'edit-root-text' }>) => void,
    ) {
        if (!after) throw new Error('Missing native text')
        const paras = linearizeRootText(after)
        // TipTap displays one empty paragraph for a native column with no items.
        if (!paras.length && lines.length === 1 && !lines[0]!.text) return
        if (paras.length !== lines.length) throw new PageTextError(422, 'Weft couldn’t save this paragraph layout.')
        const anchors: string[] = [crdtIdKey(END_MARKER)]
        for (const c of rootTextCharPositions(after)) {
            if (c.offset === -1 && !c.deleted) anchors.push(crdtIdKey(c.id))
        }
        // xochitl keys EACH paragraph's style to its opener id, which can be
        // a TOMBSTONED char (restyle-then-retype leaves the old style on the
        // dead opener — a first-char for para 0, a '\n' for later ones). A
        // stale style on that shadow OVERRIDES the anchor the web writes to,
        // so the device renders the wrong style forever even though our own
        // read agrees with our write (no kind-diff fires). Reconcile every
        // paragraph's shadow anchors to its target style (device-probed
        // 2026-07-10/12, PROBE-v1..v4 / PROBE-nonfirst / PROBE-npfix).
        const shadowsByPara = paragraphStyleShadows(after)
        const styles: NonNullable<Extract<LocalOp, { type: 'edit-root-text' }>['styles']> = []
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!
            const old = line.deviceStyle ?? paras[i]!.style
            const prior = paras[i]!
            const priorKind = nodeKindForParagraph(prior)
            const bullet = line.kind === 'bullet' || line.kind === 'bullet2'
            const priorDepth = listDepthForParagraph(prior, priorKind)
            const sameStyle = priorKind === line.kind && (!bullet || priorDepth === line.listDepth)
            const nativeList = (priorKind === 'bullet' || priorKind === 'bullet2') &&
                isNativeIndentedPlain(prior.style, prior.indentLevel)
            const deeperBullet = bullet && (line.listDepth ?? 0) >= 2
            const write = (sameStyle && nativeList) || deeperBullet
                ? { value: nativeList ? prior.style : 1 }
                : styleForNodeKind(line.kind, old)
            const extra = write.extra ? [...write.extra] : undefined
            // Numbered lists ignore a carried bullet depth, but leaving it on
            // an explicitly unlisted paragraph would turn it back into a bullet.
            const unlisting = line.kind === 'paragraph' && priorDepth !== undefined &&
                prior.indentLevel !== undefined
            const indent = bullet && !sameStyle
                ? deeperBullet ? line.listDepth : null
                : unlisting ? null : undefined
            // Omit an unspecified indent so a local JSON draft keeps it
            // unspecified. A null fourth slot deliberately clears indentation.
            const styleEdit = (key: string): (typeof styles)[number] =>
                indent === undefined ? [key, write.value, extra] : [key, write.value, extra, indent]
            if (!sameStyle) styles.push(styleEdit(anchors[i]!))
            // Reconcile this paragraph's shadow anchors. Fires independent of
            // the kind-diff above, since the device can disagree with our
            // anchor read while our model looks self-consistent.
            for (const key of shadowsByPara.get(i) ?? []) {
                const cur = after.styles.get(key)
                // compare VALUE and the style EXTRA (size/indent): H2/H3 are
                // value 1 + a size extra, so a shadow already at value 1
                // (plain) still needs the extra or it renders as plain.
                const curExtra = cur?.extra
                const expected = paragraphStyleWriteExtra(curExtra, write.extra, indent)
                const differs =
                    !cur ||
                    cur.value !== write.value ||
                    (curExtra?.length ?? 0) !== (expected?.length ?? 0) ||
                    (expected?.some((b, j) => b !== curExtra![j]) ?? false)
                if (differs) styles.push(styleEdit(key))
            }
        }
        if (styles.length) stage({ type: 'edit-root-text', styles })

        // Inline marks refer to the same character IDs as paragraph styles.
        const target: { bold: boolean; italic: boolean }[] = []
        for (const line of lines) {
            for (const seg of line.segments) {
                // Formatting uses visible code points. An astral character
                // occupies two native clocks but one formatting position.
                for (const _ch of seg.text) {
                    target.push({ bold: seg.bold, italic: seg.italic })
                }
            }
        }
        const plan = planFormatEdits(after, target)
        if (!plan) throw new PageTextError(422, 'Weft couldn’t save this formatting.')
        if (plan.deleteIds.length === 0 && plan.inserts.length === 0) return
        stage({
            type: 'edit-root-text',
            ...(plan.deleteIds.length
                ? { deleteKeys: plan.deleteIds.map((id) => crdtIdKey(id)) }
                : {}),
            ...(plan.inserts.length
                ? {
                      inserts: plan.inserts.map((ins) => ({
                          afterKey: ins.afterId ? crdtIdKey(ins.afterId) : null,
                          codes: ins.codes,
                      })),
                  }
                : {}),
        })
    }

    // ----- layers -----

    listLayers(): {
        ref: LayerRef
        key: string
        label: string
        visible: boolean
        active: boolean
    }[] {
        const doc = this.session.document
        const layers = doc.layers()
        const activeKey = this.activeLayerKey(layers)
        return layers.map((l, i) => {
            const ref = layerIdToRef(doc, l.nodeId)
            const key = `${ref.authorUuid ?? '@'}:${ref.clock}`
            return {
                ref,
                key,
                label: l.label || `Layer ${i + 1}`,
                visible: l.visible,
                active: key === activeKey,
            }
        })
    }

    private activeLayerKey(layers: { nodeId: { part1: number; part2: number } }[]): string {
        if (this.activeLayer) {
            return `${this.activeLayer.authorUuid ?? '@'}:${this.activeLayer.clock}`
        }
        const first = layers[0]
        if (!first) return ''
        const ref = layerIdToRef(this.session.document, first.nodeId as never)
        return `${ref.authorUuid ?? '@'}:${ref.clock}`
    }

    setActiveLayer(ref: LayerRef): void {
        this.editor.store._flushHistory()
        this.activeLayer = ref
        this.onLayersChanged?.()
    }

    get canChangeLayers() {
        return !this.opts.notebook.preview && !this.opts.notebook.sharedEditor
    }

    async createLayer(label: string): Promise<void> {
        if (!this.canChangeLayers) return
        await this.trackCommand(this.applyLocal([{ type: 'create-layer', label }], () => {
            this.applyLayerVisibility()
            this.onLayersChanged?.()
        }))
    }

    async setLayerVisible(ref: LayerRef, visible: boolean): Promise<void> {
        if (!this.canChangeLayers) return
        await this.trackCommand(this.applyLocal([{ type: 'set-layer-visible', layer: ref, visible }], () => {
            this.applyLayerVisibility()
            this.onLayersChanged?.()
        }))
    }

    private hasHiddenLayers = false
    private multiLayer = false
    private readonly overlayLayers = new Map<string, LayerRef>()
    private readonly hiddenShapes = atom<ReadonlySet<TLShapeId>>('Hidden notebook shapes', new Set())

    isLayerHidden(id: TLShapeId): boolean {
        return this.hiddenShapes.get().has(id)
    }

    private readonly detachedInk = new Set<TLShapeId>()
    private readonly detachedShapes = new Set<TLShapeId>()

    private canvasTargets(ids: TLShapeId[], erasing = false): TLShapeId[] {
        const hidden = this.hiddenShapes.get()
        if (!hidden.size && !this.detachedShapes.size && !ids.includes('shape:device-text' as TLShapeId)) return ids
        const blocked = (id: TLShapeId) => id === 'shape:device-text' || hidden.has(id) ||
            this.detachedShapes.has(id) || !erasing && this.detachedInk.has(id)
        const allowed = ids.filter(id => {
            if (blocked(id)) return false
            if (this.editor.getShape(id)?.type !== 'group') return true
            for (const child of this.editor.getShapeAndDescendantIds([id])) {
                if (blocked(child)) return false
            }
            return true
        })
        return allowed.length === ids.length ? ids : allowed
    }

    private setHiddenShapes(ids: Set<TLShapeId>): void {
        const previous = this.hiddenShapes.get()
        if (previous.size !== ids.size || [...ids].some(id => !previous.has(id))) this.hiddenShapes.set(ids)
        else if (!this.detachedShapes.size) return
        // Visibility is display state. Leave the stored opacity, bindings and
        // Undo history untouched, including for an edit waiting to be saved.
        if (ids.size || this.detachedShapes.size) this.editor.run(() => {
            this.editor.setSelectedShapes(this.canvasTargets(this.editor.getSelectedShapeIds()))
            this.editor.setErasingShapes(this.canvasTargets(this.editor.getErasingShapeIds(), true))
        }, { history: 'ignore' })
        this.onPaperProInkImported?.()
    }

    /** Hide/show every editor shape according to its layer's visibility. */
    private applyLayerVisibility(): void {
        const doc = this.session.document
        const layers = doc.layers()
        this.detachedInk.clear()
        this.detachedShapes.clear()
        for (const shape of this.session.currentOverlay.shapes) {
            if (shape.state !== 'detached') continue
            this.detachedShapes.add(shape.shapeId as TLShapeId)
            for (const part of shape.rendered) for (const item of part.items) {
                const id = this.inkShapes.get(itemRefKey(item))
                if (id) this.detachedInk.add(id)
            }
        }
        this.hasHiddenLayers = layers.some(layer => !layer.visible)
        this.multiLayer = layers.length > 1
        if (!this.hasHiddenLayers && layers.length < 2) {
            this.overlayLayers.clear()
            return this.setHiddenShapes(new Set())
        }
        // Resolve each native group to its containing layer once for the page.
        const owners = new Map(layers.map(layer => [crdtIdKey(layer.nodeId), {
            ref: layerIdToRef(doc, layer.nodeId), visible: layer.visible,
        }]))
        // Only new drawings follow the active layer. Keep the user's
        // selection unless it is hidden and another layer can accept ink.
        if (this.hasHiddenLayers) {
            const active = this.activeLayer
            const roots = [...owners.values()]
            const selected = active ? roots.find(({ ref }) =>
                ref.authorUuid === active.authorUuid && ref.clock === active.clock) : roots[0]
            if (!selected?.visible) this.activeLayer = roots.find(layer => layer.visible)?.ref ?? active
        }
        const children = new Map<string, string[]>()
        const parentOf = new Map<string, string>()
        const resolver = new RefResolver(doc)
        for (const block of doc.blocks) {
            if (block.type === 'sceneGroupItem' && !block.deletedLength && block.nodeId) {
                const parent = crdtIdKey(block.parentId)
                const group = crdtIdKey(block.nodeId)
                const siblings = children.get(parent)
                if (siblings) siblings.push(group)
                else children.set(parent, [group])
            }
            if (
                block.type !== 'sceneLineItem' &&
                block.type !== 'sceneGlyphItem' &&
                block.type !== 'sceneImageItem'
            )
                continue
            const ref = resolver.toRef(block.itemId)
            if (ref) {
                parentOf.set(itemRefKey(ref), crdtIdKey(block.parentId))
            }
        }
        const pending = [...owners.keys()]
        while (pending.length) {
            const parent = pending.pop()!
            for (const group of children.get(parent) ?? []) {
                if (owners.has(group)) continue
                owners.set(group, owners.get(parent)!)
                pending.push(group)
            }
        }
        const masked = new Set<TLShapeId>()
        const layerOf = (key: string) => owners.get(parentOf.get(key) ?? '')
        for (const [key, id] of this.inkShapes) {
            if (layerOf(key)?.visible === false) masked.add(id)
        }
        // An overlay edit can replace all of its native parts together.
        for (const shape of this.session.currentOverlay.shapes) {
            // Refresh live placements, leaving erased shapes for local Undo.
            this.overlayLayers.delete(shape.shapeId)
            for (const part of shape.rendered) for (const item of part.items) {
                const owner = layerOf(itemRefKey(item))
                if (!owner) continue
                if (!this.overlayLayers.has(shape.shapeId)) this.overlayLayers.set(shape.shapeId, owner.ref)
                if (!owner.visible) masked.add(shape.shapeId as TLShapeId)
            }
            if (!this.overlayLayers.has(shape.shapeId) && shape.layer) {
                const { authorUuid, clock } = shape.layer
                const owner = [...owners.values()].find(({ ref }) => ref.authorUuid === authorUuid && ref.clock === clock)
                if (owner) {
                    this.overlayLayers.set(shape.shapeId, owner.ref)
                    if (!owner.visible) masked.add(shape.shapeId as TLShapeId)
                }
            }
        }
        this.setHiddenShapes(masked)
    }

    /** The image bytes and placement commit in one notebook revision. */
    private registerImageDrop(): void {
        type FilesContent = {
            type: 'files'
            files: File[]
            point?: { x: number; y: number }
        }
        const editor = this.editor as Editor & {
            registerExternalContentHandler?: (
                type: 'files',
                handler: (content: FilesContent) => Promise<void>,
            ) => void
        }
        editor.registerExternalContentHandler?.('files', (content) => {
            const file = content.files.find((f) => /^image\/(png|jpeg)$/.test(f.type))
            if (!file || this.disposed) return Promise.resolve()
            const center = content.point ?? this.editor.getViewportPageBounds().center
            const { x, y } = center
            const target = this.listLayers().find((layer) => layer.active)
            const insert = async () => {
                const notebook = this.opts.notebook
                const ownerIsCurrent = () => !this.disposed && notebook.current()
                const checkTarget = () => {
                    if (!ownerIsCurrent()) throw new Error('The notebook account changed')
                    const layers = this.listLayers()
                    if (target ? !layers.some((layer) => layer.key === target.key) : layers.length !== 0) {
                        throw new Error('The original layer is no longer available')
                    }
                }
                const ext = file.type === 'image/jpeg' ? 'jpg' : 'png'
                const assetUuid = crypto.randomUUID()
                const filename = `${assetUuid}.${ext}`
                if (file.size > 20 * 1024 * 1024) throw Error('Photo exceeds 20 MiB')
                checkTarget()
                const buffer = await file.arrayBuffer()
                const bytes = new Uint8Array(buffer)
                const bitmap = await createImageBitmap(file)
                const { width, height } = bitmap
                bitmap.close()
                checkTarget()

                // Natural pixels as ink units, capped to a sane page footprint.
                const scale = Math.min(1, 900 / Math.max(width, height))
                const w = width * scale
                const h = height * scale
                const x0 = x / RM_SCALE - w / 2
                const y0 = Math.max(0, y / RM_SCALE - h / 2)
                const placement: Extract<LocalOp, { type: 'insert-image' }> = {
                    type: 'insert-image',
                    assetUuid,
                    filename,
                    ...(target ? { layer: target.ref } : {}),
                    vertices: [x0, y0, 0, 0, x0 + w, y0, 1, 0, x0 + w, y0 + h, 1, 1, x0, y0 + h, 0, 1],
                }
                this.insertingPhotos.add(filename)
                try {
                    await this.session.insertJournalImage(placement, bytes)
                    if (ownerIsCurrent()) {
                        this.renderInkItems(this.ownedItemKeys(), filename)
                        if (this.hasHiddenLayers) this.applyLayerVisibility()
                    }
                } finally {
                    this.insertingPhotos.delete(filename)
                }
            }
            return this.trackCommand(insert()).catch(() => {
                if (!this.disposed) this.opts.notebook.status({ error: 'Couldn’t add this image. Paste or drop it again to retry.' })
            })
        })
    }

    /** Project a dragged/resized/rotated rm-image shape to a move-image op. */
    private projectImageMove(shapeId: TLShapeId): NativeReplacement | null {
        const shape = this.editor.getShape(shapeId)
        if (!shape || shape.type !== 'image') return null
        // Undo and Duplicate can share one flush. The source may still
        // be a tombstone, but only the original gets its old paint slot.
        const entries = [...this.inkShapes]
        const live = entries.find(([, id]) => id === shapeId)
        const restore = this.erased.get(shapeId)?.placement
        const copy = shape.meta.weftCopyOf
        const origin = !live && !restore && typeof copy === 'string' && isShapeId(copy) ? copy : undefined
        const erased = restore ?? (origin && this.erased.get(origin)?.placement)
        const entry = live ?? (origin && entries.find(([, id]) => id === origin))
        const item = erased?.item ?? (entry && itemFromKey(entry[0]))
        const source = erased?.source ?? (entry && this.inkImageSources.get(entry[0]))
        if (!item || source?.kind !== 'image') return null
        const props = shape.props
        const t = this.editor.getShapePageTransform(shape)
        const off = (live && this.inkShapeOff.get(live[0])) ?? shapeAnchor(shape)
        const corners = mapToRmSpace(
            [
                { x: 0, y: 0 },
                { x: props.w, y: 0 },
                { x: props.w, y: props.h },
                { x: 0, y: props.h },
            ],
            { x: shape.x, y: shape.y, rotation: shape.rotation,
                m: [t.a, t.b, t.c, t.d, t.e - off.dx * RM_SCALE, t.f - off.dy * RM_SCALE] },
        )
        const vertices = imageVertices(source.vertices, corners, props)
        if (live) return { type: 'move-image', item, vertices }
        return { type: restore ? 'restore-ink' : 'copy-ink', item, source: { ...source, vertices } }
    }

    /** Keep the exact replacement bound to its editor ID and Undo history.
     * One asset may have many placements. Never borrow a sibling's ID. */
    private rebindNative(replacements: ReadonlyMap<TLShapeId, NativeReplacement>): void {
        let needsRefresh = false
        for (const [id, op] of replacements) {
            const replacement = this.session.nativeTarget(op)
            const key = replacement && itemRefKey(replacement)
            if ('source' in op) {
                this.erased.delete(id)
                if (!key || this.inkShapes.has(key)) {
                    this.remote(() => this.editor.deleteShape(id))
                    continue
                }
                const shape = this.editor.getShape(id)
                if (shape) {
                    this.inkShapeOff.set(key, shapeAnchor(shape))
                    // The new placement now has its own native identity.
                    if (shape.meta.weftCopyOf) this.remote(() => {
                        const meta = { ...shape.meta }
                        delete meta.weftCopyOf
                        this.editor.store.put([{ ...shape, meta }])
                    })
                }
                if (op.source.kind === 'line') this.inkLineSources.set(key, op.source)
                else this.inkImageSources.set(key, op.source)
            } else {
                const oldKey = itemRefKey(op.item)
                if (key === oldKey && this.inkShapes.get(oldKey) === id) continue
                if (!key || this.inkShapes.has(key) || this.inkShapes.get(oldKey) !== id) {
                    needsRefresh = true
                    continue
                }
                const off = this.inkShapeOff.get(oldKey)
                const image = this.inkImageSources.get(oldKey)
                const line = this.inkLineSources.get(oldKey)
                this.dropInkBinding(oldKey)
                if (off) this.inkShapeOff.set(key, off)
                if (image) this.inkImageSources.set(key, op.type === 'move-image' ? { ...image, vertices: op.vertices } : image)
                if (line) this.inkLineSources.set(key, line)
            }
            this.inkShapes.set(key, id)
        }
        if (needsRefresh) this.reconcileToSessionState()
    }

    /** Bake user move/resize/rotate of tablet ink into the doc: one
     *  transform-ink op replaces each touched item's points with its current
     *  on-canvas geometry (ink units, anchor offset removed; widths from the
     *  ORIGINAL per-point meta so repeated bakes never compound). Returns the
     *  operations for post-apply rebinding. */
    private projectInkTransforms(
        ops: LocalOp[], moves: ReadonlyMap<TLShapeId, InkGesture>, placements: Map<TLShapeId, NativeReplacement>,
    ): InkTransform[] {
        if (!moves.size) return []
        const doc = this.session.document
        const resolver = new RefResolver(doc)
        const keyByShape = new Map<string, string>()
        for (const [key, id] of this.inkShapes) keyByShape.set(id, key)
        // items referenced by ANY overlay shape (detached included) stay
        // FROZEN: re-keying them would orphan the shape's rendered refs and
        // re-attach would then double-render. Only page-owned ink (device
        // strokes, released strokes) is movable.
        const referenced = new Set<string>()
        for (const sh of this.session.currentOverlay.shapes)
            for (const part of sh.rendered) for (const i of part.items) referenced.add(itemRefKey(i))
        const items: InkTransform[] = []
        const lines = new Map<string, SceneLineItemBlock>()
        if (moves.size > 1) for (const block of doc.blocks) {
            if (block.type === 'sceneLineItem') lines.set(crdtIdKey(block.itemId), block)
        }
        for (const shapeId of this.projectionOrder(moves)) {
            const { before, layer } = moves.get(shapeId)!
            const shape = this.editor.getShape(shapeId)
            if (!shape || shape.type !== 'draw') continue
            const key = keyByShape.get(shapeId)
            const restore = this.erased.get(shapeId)?.placement
            if (key && referenced.has(key)) continue
            const ref = key ? itemFromKey(key) : null
            const id = ref && resolver.toId(ref)
            const block = id ? moves.size > 1 ? lines.get(crdtIdKey(id)) : doc.findLineItem(id) : null
            if (key && (!block?.line || block.deletedLength > 0)) continue
            // Portable replay can represent a plain v2 block exactly.
            // Other native records still use the existing transform path.
            if (key && ref && block?.line && before && before.parentId === shape.parentId && before.rotation === shape.rotation &&
                sameNativeShapeGeometry(before, shape) && block.version.min === 0 && block.version.current === 2 &&
                block.extraData.length === 0 && block.extraValueData.length === 0) {
                const dx = shape.x - before.x
                const dy = shape.y - before.y
                if (dx !== 0 || dy !== 0) {
                    const parent = this.editor.getShapeParentTransform(shape)
                    const translation = {
                        x: (parent.a * dx + parent.c * dy) / RM_SCALE,
                        y: (parent.b * dx + parent.d * dy) / RM_SCALE,
                    }
                    items.push({
                        ref,
                        editorId: shapeId,
                        // Older clients can still replay a queued move via the
                        // baked-point form if the browser build is rolled back.
                        points: block.line.points.map(point => ({
                            ...point,
                            x: Math.fround(point.x + translation.x),
                            y: Math.fround(point.y + translation.y),
                        })),
                        translation,
                    })
                }
                continue
            }
            const props = shape.props as { segments: unknown; scaleX?: number; scaleY?: number }
            const sx = props.scaleX ?? 1
            const sy = props.scaleY ?? 1
            let rel: { x: number; y: number }[]
            try {
                rel = getPointsFromDrawSegments(props.segments as never, sx, sy)
            } catch {
                continue
            }
            if (!rel.length) continue
            const xf = this.editor.getShapePageTransform(shape)
            const off = key ? this.inkShapeOff.get(key) : restore && shapeAnchor(shape)
            const wScale = (Math.abs(sx) + Math.abs(sy)) / 2
            const meta = shape.meta as { rmPointData?: string }
            const rm = meta.rmPointData ? decodeRmPointData(meta.rmPointData) : []
            const orig = block?.line?.points ?? (restore?.source.kind === 'line' ? restore.source.points : rm)
            if (!orig.length) continue
            const points: Point[] = rel.map((v, i) => {
                const abs = xf.applyToPoint(v)
                const base = orig[Math.min(i, orig.length - 1)]!
                const src = rm[Math.min(i, rm.length - 1)]
                return {
                    ...base,
                    ...(src
                        ? {
                              speed: Math.round(src.speed),
                              direction: Math.round(src.direction),
                              pressure: Math.round(src.pressure),
                              width: Math.max(1, Math.round(src.width * wScale)),
                          }
                        : { width: Math.max(1, Math.round(base.width * wScale)) }),
                    x: abs.x / RM_SCALE - (off?.dx ?? 0),
                    y: abs.y / RM_SCALE - (off?.dy ?? 0),
                }
            })
            if (key && ref) {
                items.push({ ref, points, editorId: shapeId })
            } else if (restore?.source.kind === 'line') {
                placements.set(shapeId, { ...restore, source: { ...restore.source, points } })
            } else if (shape.meta.weftCopyOf) {
                // Clipboard data outlives the original page, author slots and anchors.
                const pen = penStyle(shape.meta)
                const argb = shape.meta.rmArgb
                if (pen) placements.set(shapeId, {
                    type: 'paste-ink', argb: typeof argb === 'number' && argb === (argb >>> 0) ? argb : undefined,
                    ...(layer && { layer }),
                    source: { kind: 'line', ...pen, points, startingLength: 0, moveId: null, timestamp: { part1: 0, part2: 0 } },
                })
            }
        }
        if (items.length) ops.push({ type: 'transform-ink', items })
        return items
    }

    /** Bind the exact allocation, even when a fork remapped the move's source. */
    private rebindTransformedInk(items: InkTransform[]): void {
        const wanted = new Map<string, string>()
        for (const item of items) {
            const target = this.session.nativeTarget(item)
            if (target) wanted.set(itemRefKey(target), itemRefKey(item.ref))
        }
        const doc = this.session.document
        const resolver = new RefResolver(doc)
        for (const block of doc.blocks) {
            if (block.type !== 'sceneLineItem' || block.deletedLength > 0 || !block.line?.moveId) continue
            const ref = resolver.toRef(block.itemId)
            if (!ref) continue
            const newKey = itemRefKey(ref)
            const oldKey = wanted.get(newKey)
            if (!oldKey) continue
            const shapeId = this.inkShapes.get(oldKey)
            if (shapeId === undefined) continue
            const off = this.inkShapeOff.get(oldKey)
            this.dropInkBinding(oldKey)
            this.inkShapes.set(newKey, shapeId)
            this.inkLineSources.set(newKey, block.line)
            if (off) this.inkShapeOff.set(newKey, off)
        }
    }

    // A local gesture follows every write to this shape that the browser
    // has seen. Other shapes and the time spent rendering do not affect it.
    private shapeEditVersion(id: string): OpVersion {
        const overlay = this.session?.currentOverlay
        const shape = overlay?.shapes.find(s => s.shapeId === id)
        const prior = Math.max(shape?.version.ts ?? 0, shape?.opacityVersion?.ts ?? 0,
            shape?.browserIndexVersion?.ts ?? 0, overlay?.tombstones?.[id]?.ts ?? 0, this.issuedShapeVersions.get(id) ?? 0)
        const ts = Math.max(Date.now(), Number.isSafeInteger(prior + 1) ? prior + 1 : 0)
        this.issuedShapeVersions.set(id, ts)
        return { ts, actor: this.opts.clientId }
    }

    private projectionOrder(batch: ReadonlyMap<TLShapeId, unknown>): Iterable<TLShapeId> {
        if (batch.size < 2) return batch.keys()
        const fresh = new Set<string>(batch.keys())
        for (const shape of this.session.currentOverlay.shapes) fresh.delete(shape.shapeId)
        if (fresh.size < 2) return batch.keys()

        // New strokes append to the native layer. The SDK's event order can
        // differ from its paint order, especially when duplicating groups.
        const ordered = this.editor.getCurrentPageShapesSorted()
            .filter((shape) => fresh.has(shape.id))
            .map((shape) => shape.id)
        if (ordered.length < 2) return batch.keys()
        const reordered = new Set<string>(ordered)
        let next = 0
        return Array.from(batch.keys(), (id) => reordered.has(id) ? ordered[next++]! : id)
    }

    private groupedInk(groupId: TLShapeId) {
        const refs = new Map([...this.inkShapes].map(([key, id]) => [id, itemFromKey(key)]))
        return this.editor.getSortedChildIdsForParent(groupId).flatMap(id => {
            const shape = this.editor.getShape(id)
            if (!shape?.meta.rmBrush) return []
            const item = refs.get(id)
            return [{ shapeId: id, index: shape.index, ...(item && { item }) }]
        })
    }

    private inkTargets(arrowId: TLShapeId) {
        const native = this.editor.getBindingsFromShape(arrowId, 'arrow').map(b => b.toId)
            .filter(id => this.editor.getShape(id)?.meta.rmBrush)
        if (!native.length) return []
        const refs = new Map([...this.inkShapes].map(([key, id]) => [id, itemFromKey(key)]))
        return [...new Set(native)].sort().map(shapeId => {
            const item = refs.get(shapeId)
            return { shapeId, ...(item && { item }) }
        })
    }

    /** Resolve a user gesture against the actual displayed stack, including
     * native marks with no stored fractional key. The next stationary mark
     * is an unambiguous portable anchor even when sibling indices coincide. */
    private capturePaintOrder(
        ops: LocalOp[], replacements: Map<TLShapeId, NativeReplacement>, transforms: InkTransform[],
        ordered: ReadonlySet<TLShapeId>,
    ): boolean {
        const moving = new Map<TLShapeId, { paint?: PaintPosition }>()
        const layer = new Map<TLShapeId, LayerRef>()
        let changed = ordered.size > 0
        for (const [id, op] of replacements) {
            op.editorId = id
            moving.set(id, op)
            changed ||= op.type === 'paste-ink' || op.type === 'copy-ink'
            if (op.type === 'paste-ink' && op.layer) layer.set(id, op.layer)
        }
        for (const item of transforms) if (item.editorId) moving.set(item.editorId as TLShapeId, item)
        for (const op of ops) {
            if (op.type === 'set-browser-index') {
                changed = true
                moving.set(op.shapeId as TLShapeId, op)
            } else if (op.type === 'upsert-shape' && op.shape.kind !== 'group') {
                const id = op.shape.shapeId as TLShapeId
                moving.set(id, op)
                changed ||= op.shape.browserIndex !== undefined
                if (op.layer) layer.set(id, op.layer)
            }
        }
        if (!changed) return false
        const doc = this.session.document
        if (ops.length === 1 && ops[0]?.type === 'upsert-shape' && !ops[0].shape.parentId &&
            !ops[0].layer && !this.hasHiddenLayers && !this.multiLayer &&
            this.editor.getSortedChildIdsForParent(this.editor.getCurrentPageId()).at(-1) === ops[0].shape.shapeId) {
            // The common completed pen stroke needs no second scene walk.
            ops[0].paint = { before: null, rank: 0 }
            return false
        }
        const marks = new Map<TLShapeId, ItemRef>()
        for (const [key, id] of this.inkShapes) marks.set(id, itemFromKey(key))
        for (const id of ordered) {
            const item = marks.get(id)
            if (!item || moving.has(id)) continue
            const op: NativeReplacement = { type: 'set-ink-index', item, editorId: id, paint: { before: null, rank: 0 } }
            replacements.set(id, op)
            moving.set(id, op)
            ops.push(op)
        }
        for (const [id, op] of replacements) if ('item' in op) marks.set(id, op.item)
        for (const shape of this.session.currentOverlay.shapes) {
            if (shape.state !== 'live') continue
            const item = shape.rendered.find(part => part.items.length)?.items[0]
            if (item) marks.set(shape.shapeId as TLShapeId, item)
        }
        const refs = new RefResolver(doc)
        const parent = new Map<string, string>()
        const ancestors = new Map<string, string>()
        const layerKey = (id: LayerRef) => (id.authorUuid?.toLowerCase() ?? '@') + ':' + id.clock
        const parentKeys = new Map<string, string>()
        const key = (id: Parameters<typeof layerIdToRef>[1]) => {
            const local = crdtIdKey(id)
            if (!parentKeys.has(local)) parentKeys.set(local, layerKey(layerIdToRef(doc, id)))
            return parentKeys.get(local)!
        }
        for (const block of doc.blocks) {
            if (block.type === 'sceneGroupItem' && !block.deletedLength && block.nodeId) {
                ancestors.set(key(block.nodeId), key(block.parentId))
            }
            if (block.type !== 'sceneLineItem' && block.type !== 'sceneImageItem') continue
            const ref = refs.toRef(block.itemId)
            if (ref) parent.set(itemRefKey(ref), key(block.parentId))
        }
        const first = doc.defaultLayerId()
        const fallback = first && key(first)
        const next = new Map<string, ItemRef>()
        const sorted = this.editor.getCurrentPageShapesSorted()
        for (let rank = sorted.length - 1; rank >= 0; rank--) {
            const id = sorted[rank]!.id
            const item = marks.get(id)
            const owner = item && parent.get(itemRefKey(item))
            const target = moving.get(id)
            if (target) {
                const group = owner ?? (layer.has(id) ? layerKey(layer.get(id)!) : fallback)
                target.paint = { before: group && next.get(group) || null, rank }
            } else if (owner && item) {
                // A text-anchored subgroup also occupies one whole slot in
                // its containing layer. Children never escape their anchor.
                let group: string | undefined = owner
                for (let i = 0; group && i <= ancestors.size; i++) {
                    next.set(group, item)
                    group = ancestors.get(group)
                }
            }
        }
        return true
    }

    private projectShape(
        shape: TLShape,
        orderVersion?: OpVersion,
        opacityWrite?: { opacity: number; opacityVersion: OpVersion },
        version = this.shapeEditVersion(shape.id),
        target = this.activeLayer,
    ): LocalOp | null | typeof RETRY_TEXT_PROJECTION {
        const kind = shape.type === 'draw' ? 'draw-native' : shape.type as OverlayShape['kind']
        const prior = this.session.currentOverlay.shapes.find(record => record.shapeId === shape.id && record.kind === kind)
        const page = isPageId(shape.parentId) ? undefined : this.editor.getShapePageTransform(shape)
        const base: Omit<OverlayShape, 'rendered' | 'state'> = {
            shapeId: shape.id,
            kind,
            props: shape.type === 'arrow' ? arrowRecordProps(this.editor, shape,
                prior?.props && typeof prior.props === 'object' ? prior.props : undefined) : shape.props,
            x: page?.e ?? shape.x,
            y: page?.f ?? shape.y,
            rotation: page ? Math.atan2(page.b, page.a) : shape.rotation,
            coordinateSpace: 'page',
            ...(!isPageId(shape.parentId) && this.editor.getShape(shape.parentId)?.type === 'group' &&
                { parentId: shape.parentId }),
            ...opacityWrite,
            ...(orderVersion && { browserIndex: shape.index, browserIndexVersion: orderVersion }),
            renderRevision: hashOf(shape, this.editor),
            version,
        }
        // Capture both writers before a rebase. A replica applying this edit
        // may have a different predecessor, even with identical visible fields.
        const inkChildren = shape.type === 'group' ? this.groupedInk(shape.id) : undefined
        const inkTargets = shape.type === 'arrow' ? this.inkTargets(shape.id) : undefined
        const sameProps = prior && isEqual(prior.props, base.props) &&
            (!inkTargets || isEqual(prior.inkTargets ?? [], inkTargets)) &&
            (!inkChildren || isEqual(prior.inkChildren ?? [], inkChildren))
        const samePose = prior && prior.x === base.x && prior.y === base.y && prior.rotation === base.rotation &&
            prior.parentId === base.parentId
        if (sameProps && samePose && !orderVersion && !opacityWrite && prior.state === 'live' &&
            prior.coordinateSpace === base.coordinateSpace && prior.renderRevision === base.renderRevision) return null
        base.propsVersion = sameProps ? prior.propsVersion ?? prior.version : version
        base.poseVersion = samePose ? prior.poseVersion ?? prior.version : version

        // The selected layer is for new shapes. A move or a bound arrow
        // redraw must keep the original placement, even after a page switch.
        const existing = prior || this.session.currentOverlay.tombstones?.[shape.id]
        const layer = this.overlayLayers.get(shape.id) ?? prior?.layer ?? (existing ? undefined : target)
        switch (shape.type) {
            case 'group':
                return { type: 'upsert-shape', shape: base, parts: [], inkChildren: inkChildren! }
            case 'draw': {
                const ink = drawShapeToInk(shape as TLDrawShape, colorOf(shape), this.pageMapper(shape))
                if (!ink) return null
                const { isClosed, fill, dash } = (shape as TLDrawShape).props
                const rendered = ink.points.length > 1 || dash === 'none' ? this.dashStrokes([ink], shape, dash) : [ink]
                const parts = isClosed ? this.fillParts(shape, [ink], fill) : []
                if (!rendered.length && !parts.length && dash !== 'none') return null
                rendered.forEach((stroke, i) => parts.push({
                    partKey: stroke === ink ? 'whole' : `contour:${i}`, strokes: [stroke],
                }))
                return { type: 'upsert-shape', shape: base, parts, ...(layer && { layer }) }
            }
            case 'highlight': {
                // A highlight IS ink — the tablet has a native highlighter. Same
                // freehand geometry as a draw stroke, but stamped with the
                // highlighter brush so it renders as a highlight on-device.
                const ink = drawShapeToInk(
                    shape as unknown as TLDrawShape,
                    colorOf(shape),
                    this.pageMapper(shape),
                )
                if (!ink) return null
                ink.pen = Pen.HIGHLIGHTER_2
                // A highlighter lays down a MUCH wider band than a pen at the
                // same size — the draw-shape width formula alone renders it
                // pen-thin on-device. Widen the band to read as a highlight.
                for (const p of ink.points) p.width = Math.round(p.width * 3.2)
                return {
                    type: 'upsert-shape',
                    shape: base,
                    parts: [{ partKey: 'whole', strokes: [ink] }],
                    ...(layer && { layer }),
                }
            }
            case 'text': {
                const text = extractPlainText(shape.props)
                if (!text.trim()) return null
                const parts = this.projectLabel(shape, text)
                if (!parts) return RETRY_TEXT_PROJECTION
                return { type: 'upsert-shape', shape: base, parts, ...(layer && { layer }) }
            }
            case 'geo':
            case 'arrow':
            case 'note':
            case 'line': {
                const body = this.projectGeometry(shape)
                const { dash, fill } = shape.props as { dash?: string; fill?: string }
                const heads = shape.type === 'arrow' ? this.projectArrowheads(shape, body) : []
                // The tablet draws parts in paint order. Only closed arrowheads
                // have an interior. Never close the shaft or an open chevron.
                const parts = shape.type === 'note' ? this.fillParts(shape, body, 'tint')
                    : shape.type === 'geo' && fill && fill !== 'none'
                        ? this.fillParts(shape, this.projectGeometry(shape, true), fill)
                        : this.fillParts(shape, heads.filter(h => h.points.length >= 4), fill)
                const label = extractPlainText(shape.props as { richText?: unknown; text?: string })
                let rendered = this.dashStrokes(body, shape, dash)
                if (shape.type === 'arrow' && label.trim()) {
                    const geometry = this.editor.getShapeGeometry(shape)
                    const box = 'children' in geometry
                        ? (geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[]).find(c => c.isLabel)?.bounds
                        : undefined
                    if (box) rendered = maskLabel(rendered, this.editor.getShapePageTransform(shape), box)
                }
                rendered.push(...heads)
                rendered.forEach((stroke, i) => parts.push({ partKey: `contour:${i}`, strokes: [stroke] }))
                if (label.trim()) {
                    const labelParts = this.projectLabel(shape, label)
                    if (!labelParts) return RETRY_TEXT_PROJECTION
                    parts.push(...labelParts)
                }
                // An invisible shape still owns its editable record and
                // must retire any ink from its previous style.
                if (!parts.length && dash !== 'none') return null
                return { type: 'upsert-shape', shape: base, parts,
                    ...(inkTargets?.length && { inkTargets }), ...(layer && { layer }) }
            }
            default:
                return null
        }
    }

    /** Shape-LOCAL point -> RM page coords, composing the shape's full PAGE
     *  transform (group/frame parents, ancestor + own rotation). raw shape.x/y
     *  are parent-local for a nested child and place ink at the wrong spot —
     *  every shape type must map through this, as geo/arrow/line do. */
    private pageMapper(shape: TLShape): (p: { x: number; y: number }) => { x: number; y: number } {
        const t = this.editor.getShapePageTransform(shape)
        return (p) => {
            const pg = t.applyToPoint(p)
            return { x: pg.x / RM_SCALE, y: pg.y / RM_SCALE }
        }
    }

    private projectGeometry(shape: TLShape, fillOnly = false): InkStroke[] {
        const geometry = this.editor.getShapeGeometry(shape)
        const props = shape.props as { size?: string; scale?: number; dash?: string }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        const width = tldrawWidthToRmMarkerWidth(sw)
        const color = shape.type === 'note' ? tintColor(shape) : colorOf(shape)
        const toRm = this.pageMapper(shape)
        // dash:'draw' shapes render through PathBuilder.toDrawD (rounded
        // corners + seeded wobble) — projecting the raw skeleton shipped
        // sharp CAD corners to the tablet while the web drew them smooth
        // (owner: hexagon/cloud "extremely rough, sharp corners")
        const draw =
            props.dash === 'draw' ? { strokeWidth: sw, randomSeed: shape.id } : undefined
        return collectSubpaths(geometry, draw, fillOnly).map((pts) => ({
            points: polylineToPoints(pts.map(toRm), { width }),
            color,
        }))
    }

    // Native pages have no vector fill. Use denser ink for solid fills
    // and a light hatch behind labels so text remains legible on e-ink.
    private fillParts(shape: TLShape, body: InkStroke[], fill?: string): GlyphPart[] {
        if (!body.length || !fill || fill === 'none') return []
        const props = shape.props as { size?: string; scale?: number }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        if (fill === 'pattern') {
            // Thin diagonal lines, clipped to the contour with even/odd
            // holes. Split scanlines so no connector crosses a hatch gap.
            const t = this.editor.getShapePageTransform(shape)
            const angle = Math.atan2(t.b, t.a) - Math.PI / 4
            const c = Math.cos(angle), s = Math.sin(angle)
            const contours = body.map(stroke => stroke.points.map(({ x, y }) =>
                ({ x: c * x + s * y, y: c * y - s * x })))
            const size = Math.max(0.5, props.scale ?? 1)
            const pitch = 8 * Math.SQRT1_2 * size / RM_SCALE
            const width = tldrawWidthToRmMarkerWidth(1.15 * size)
            const color = colorOf(shape)
            const parts: GlyphPart[] = []
            for (const line of fillContours(contours, pitch)) {
                for (let i = 0; i + 1 < line.length; i += 2) {
                    const a = line[i]!, b = line[i + 1]!
                    const inset = Math.sign(b.x - a.x) * Math.min(size / RM_SCALE, Math.abs(b.x - a.x) / 3)
                    const ends = [a.x + inset, b.x - inset].map(x => ({ x: c * x - s * a.y, y: s * x + c * a.y }))
                    parts.push({ partKey: 'fill:' + parts.length, strokes: [{ color, points: polylineToPoints(ends, { width }) }] })
                }
            }
            return parts
        }
        const width = tldrawWidthToRmMarkerWidth(sw)
        const pitch = Math.max(sw / RM_SCALE * 0.9, 1)
        const color = fill === 'semi' ? 'white' : fill === 'tint' || fill === 'solid' ? tintColor(shape) : colorOf(shape)
        return fillContours(body.map(s => s.points), pitch).map((line, i) => ({
            partKey: `fill:${i}`,
            strokes: [{ points: polylineToPoints(line, { width }), color }],
        }))
    }

    private projectTextExtras(
        measured: NonNullable<ReturnType<typeof measureRichProjection>>,
        font: NonNullable<ReturnType<ProjectionFontLoader['get']>>,
        fontSize: number,
        transform: ShapeTransform,
        color: string,
    ): GlyphPart[] {
        const extra: GlyphPart[] = measured.highlight.map(({ x, y, w, h }, i) => {
            // A native yellow mark is transparent over ink and can survive
            // separate stroke reuse. Inset ends to account for the round caps.
            const thickness = Math.min(h * 0.82, w)
            const mid = y + h / 2
            const points = mapToRmSpace([
                { x: x + thickness / 2, y: mid },
                { x: x + w - thickness / 2 + 0.01, y: mid },
            ], transform)
            return { partKey: `highlight:${i}`, strokes: [{
                points: polylineToPoints(points, { width: tldrawWidthToRmMarkerWidth(thickness) }),
                color: 'yellow', pen: Pen.HIGHLIGHTER_2,
            }] }
        })
        for (const { text, sourceIndex, x, baseline } of measured.markers) {
            const strokes = textToGlyphParts(font, { text, fontSize }, transform, color, {
                spans: [{ text, x, y: 0, w: 0, h: 0, baseline }],
            }).flatMap((part) => part.strokes)
            if (strokes.length) extra.push({ partKey: `marker:${sourceIndex}`, strokes })
        }
        return extra
    }

    /** Measure the SDK's actual rich HTML for plain as well as styled text.
     * The box for an arrow label follows its handle, not the shaft bounds.
     * Geo and note content wraps in the padded body, not its hit target. */
    private projectLabel(shape: TLShape, text: string): GlyphPart[] | null {
        const family = projectionFamily(shape)
        const font = this.fonts.get(family)
        if (!font) return null
        const rich = shapeRichText(shape) ?? toRichText(text)
        const scale = (shape.props as { scale?: number }).scale ?? 1
        const util = this.editor.getShapeUtil(shape)
        const geometry = util.getGeometry(shape)
        const options = util.options as Parameters<typeof getDisplayValues>[0]['options']
        const display = getDisplayValues({ editor: this.editor, options }, shape) as {
            fontSize: number; lineHeight: number
            labelFontSize: number; labelLineHeight: number; labelPadding: number
            labelHorizontalAlign?: string; labelVerticalAlign?: string
        }
        const plain = shape.type === 'text'
        const baseSize = plain ? display.fontSize : display.labelFontSize *
            (shape.type === 'note' ? shape.props.fontSizeAdjustment ?? 1 : 1)
        const lineHeight = plain ? display.lineHeight : display.labelLineHeight
        const align = plain ? shape.props.textAlign : display.labelHorizontalAlign ?? 'center'
        const pad = plain ? 0 : display.labelPadding * scale
        const children = 'children' in geometry
            ? geometry.children as { isLabel: boolean; bounds: typeof geometry.bounds }[] : []
        const box = shape.type === 'arrow' ? children.find(child => child.isLabel)?.bounds
            : shape.type === 'note' ? children[0]?.bounds
              : shape.type === 'geo' ? { x: 0, y: 0, w: shape.props.w, h: shape.props.h + shape.props.growY }
                : geometry.bounds
        if (!box) return null
        const available = Math.max(1, (box.w - 2 * pad) / scale)
        const width = plain || shape.type === 'arrow' ? Math.ceil(available) : available
        const measured = measureRichProjection(this.editor, this.fonts, rich, {
            family, fontSize: baseSize, scale, width, align, lineHeight,
        })
        if (!measured) return null
        const x = box.x + pad
        const y = plain ? box.y : display.labelVerticalAlign === 'start' ? box.y + pad
            : display.labelVerticalAlign === 'end' ? box.y + box.h - pad - measured.height
              : box.y + (box.h - measured.height) / 2
        const t = this.editor.getShapePageTransform(shape)
        const transform: ShapeTransform = {
            x: shape.x, y: shape.y, rotation: shape.rotation,
            m: [t.a, t.b, t.c, t.d, t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f],
        }
        const fontSize = baseSize * scale
        const color = (shape.props as { labelColor?: string }).labelColor ?? colorOf(shape)
        const parts = textToGlyphParts(font, { text, fontSize }, transform, color, { spans: measured.spans })
        // A failed face or incomplete measurement must not replace a complete
        // label with just the few strokes the browser happened to produce.
        const covered = new Set<number>()
        for (const part of parts) {
            const start = Number(part.partKey.slice('glyph:'.length))
            for (let j = 0; j < (part.sourceLength ?? 1); j++) covered.add(start + j)
        }
        if ([...text].some((ch, i) => !/[\s\p{Default_Ignorable_Code_Point}]/u.test(ch) && !covered.has(i))) {
            return null
        }
        parts.unshift(...this.projectTextExtras(measured, font, fontSize, transform, color))
        return plain ? parts : parts.map(part => ({ ...part, partKey: 'label:' + part.partKey }))
    }

    /** Break body strokes into dash segments when the shape's dash style is
     *  'dashed'/'dotted' (RM has no dash attribute — a dashed line IS many
     *  short strokes). 'draw'/'solid'/undefined pass through unchanged. */
    private dashStrokes(
        strokes: InkStroke[],
        shape: TLShape,
        dash: string | undefined,
    ): InkStroke[] {
        if (dash === 'none' && (shape.type === 'geo' || shape.type === 'draw')) return []
        if (dash !== 'dashed' && dash !== 'dotted') return strokes
        const props = shape.props as { size?: string; scale?: number }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        const width = tldrawWidthToRmMarkerWidth(sw)
        // dash sizing works in RM units (the stroke points are already RM space)
        const rmWidth = sw / RM_SCALE
        const out: InkStroke[] = []
        for (const stroke of strokes) {
            const pts = stroke.points.map((p) => ({ x: p.x, y: p.y }))
            let total = 0
            for (let i = 1; i < pts.length; i++) {
                total += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y)
            }
            if (dash === 'dotted') {
                // geometry-true circles; half pen width so the dot reads
                // ~strokeWidth across (circle radius carries the other half)
                for (const dot of dottedDots(pts, total, rmWidth)) {
                    if (dot.length >= 2) {
                        out.push({
                            points: polylineToPoints(dot, { width: width / 2 }),
                            color: stroke.color,
                        })
                    }
                }
                continue
            }
            for (const seg of applyDashPattern(pts, total, rmWidth, dash)) {
                if (seg.length >= 2) {
                    out.push({ points: polylineToPoints(seg, { width }), color: stroke.color })
                }
            }
        }
        return out
    }

    /**
     * Arrowheads are NOT part of tldraw's shape geometry (only the body is;
     * heads are drawn by the component) — derive them from the body's end
     * tangents, like the renderer does, and draw the SPECIFIC head type
     * (arrow/triangle/diamond/dot/square/bar/pipe/inverted) as ink outlines.
     * 'none' suppresses. Body points are already in RM page space here.
     */
    private projectArrowheads(shape: TLShape, bodyStrokes: InkStroke[]): InkStroke[] {
        const body = bodyStrokes[0]
        if (!body || body.points.length < 2) return []
        const props = shape.props as {
            size?: string
            scale?: number
            arrowheadStart?: string
            arrowheadEnd?: string
        }
        const sw = (STROKE_SIZES[props.size ?? 'm'] ?? 3.5) * (props.scale ?? 1)
        const width = tldrawWidthToRmMarkerWidth(sw)
        const color = body.color
        // tldraw heads are ~4x stroke size in page px -> RM units
        const len = (sw * 4) / RM_SCALE
        const ANGLE = Math.PI / 6

        const head = (
            tip: { x: number; y: number },
            from: { x: number; y: number },
            type: string,
        ): InkStroke[] => {
            if (type === 'none') return []
            const dx = tip.x - from.x
            const dy = tip.y - from.y
            if (Math.hypot(dx, dy) < 1e-3) return []
            const theta = Math.atan2(dy, dx)
            const ux = Math.cos(theta)
            const uy = Math.sin(theta) // forward unit (from -> tip)
            const px = -uy
            const py = ux // perpendicular unit
            const back = (d: number) => ({ x: tip.x - d * ux, y: tip.y - d * uy })
            const off = (base: { x: number; y: number }, d: number) => ({
                x: base.x + d * px,
                y: base.y + d * py,
            })
            const wing = (side: number) => ({
                x: tip.x - len * Math.cos(theta + side * ANGLE),
                y: tip.y - len * Math.sin(theta + side * ANGLE),
            })
            const stroke = (poly: { x: number; y: number }[]): InkStroke => ({
                points: polylineToPoints(poly, { width }),
                color,
            })
            const circle = (c: { x: number; y: number }, r: number): { x: number; y: number }[] => {
                const poly: { x: number; y: number }[] = []
                for (let k = 0; k <= 14; k++) {
                    const a = (k / 14) * Math.PI * 2
                    poly.push({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) })
                }
                return poly
            }
            switch (type) {
                case 'triangle': {
                    // closed filled-look triangle: two wings + base back to start
                    const w1 = wing(1)
                    const w2 = wing(-1)
                    return [stroke([w1, tip, w2, w1])]
                }
                case 'inverted': {
                    // triangle pointing BACK along the line: base bar across the
                    // tip, apex behind it (the old code apexed AT the tip, which
                    // is just a forward 'triangle' head — indistinguishable).
                    const apex = back(len)
                    return [stroke([off(tip, len * 0.5), apex, off(tip, -len * 0.5), off(tip, len * 0.5)])]
                }
                case 'diamond': {
                    const mid = back(len / 2)
                    const b = back(len)
                    return [stroke([tip, off(mid, len * 0.5), b, off(mid, -len * 0.5), tip])]
                }
                case 'dot': {
                    const c = back(len / 2)
                    return [stroke(circle(c, len / 2))]
                }
                case 'square': {
                    const b = back(len)
                    return [
                        stroke([
                            off(tip, len * 0.5),
                            off(b, len * 0.5),
                            off(b, -len * 0.5),
                            off(tip, -len * 0.5),
                            off(tip, len * 0.5),
                        ]),
                    ]
                }
                case 'bar':
                case 'pipe': {
                    // a perpendicular bar across the tip
                    return [stroke([off(tip, len * 0.6), off(tip, -len * 0.6)])]
                }
                case 'arrow':
                default: {
                    return [stroke([wing(1), tip, wing(-1)])]
                }
            }
        }

        const pts = body.points
        const out: InkStroke[] = []
        out.push(
            ...head(
                pts[pts.length - 1]!,
                pts[pts.length - 2]!,
                props.arrowheadEnd ?? 'arrow',
            ),
        )
        out.push(...head(pts[0]!, pts[1]!, props.arrowheadStart ?? 'none'))
        return out
    }

    // ----- engine -> view -----

    private refreshPage(): void {
        if (this.disposed || !this.opts.notebook.current()) return
        if (this.activeLayer && !hasLayer(this.session.document, this.activeLayer)) this.activeLayer = null
        this.editor.store._flushHistory()
        this.editor.run(() => this.remote(() => {
            this.reconcileToSessionState()
            this.onMetaChanged?.()
            this.onLayersChanged?.()
            void this.settleDeviceFonts()
            for (const [id, file] of this.nativeImageFiles) this.loadNativeImage(id, file, true)
        }), { history: 'ignore' })
    }
}

// ----- helpers -----

function displayOpacity(shape: OverlayShape): number {
    return shape.state === 'detached' ? 0 : shapeOpacity(shape.opacity) ?? 1
}

// A parent removed by an ungroup still defines the previous page pose.
function previousPageTransform(shape: TLShape, lookup: (id: TLShapeId) => TLShape | undefined): Mat | undefined {
    let transform = Mat.Translate(shape.x, shape.y).rotate(shape.rotation)
    const seen = new Set([shape.id])
    while (!isPageId(shape.parentId)) {
        const parent = lookup(shape.parentId)
        if (!parent || seen.has(parent.id)) return
        seen.add(parent.id)
        transform = Mat.Compose(Mat.Translate(parent.x, parent.y).rotate(parent.rotation), transform)
        shape = parent
    }
    return transform
}

function sameTransform(a: Mat, b: Mat): boolean {
    return (['a', 'b', 'c', 'd', 'e', 'f'] as const).every(axis => Math.abs(a[axis] - b[axis]) < 1e-9)
}

function sameNativeShapeGeometry(before: TLShape, after: TLShape): boolean {
    if (before.type === 'image' && after.type === 'image') {
        return before.props.w === after.props.w && before.props.h === after.props.h &&
            before.props.flipX === after.props.flipX && before.props.flipY === after.props.flipY &&
            isEqual(before.props.crop, after.props.crop)
    }
    if (before.type === 'draw' && after.type === 'draw') {
        return before.props.segments === after.props.segments &&
            before.props.scaleX === after.props.scaleX && before.props.scaleY === after.props.scaleY
    }
    return false
}

function itemFromKey(key: string) {
    const idx = key.lastIndexOf(':')
    return { authorUuid: key.slice(0, idx), clock: Number(key.slice(idx + 1)) }
}

function colorOf(shape: TLShape): string {
    return ((shape.props as { color?: string }).color ?? 'black') as string
}

// Native pages have a fixed palette. Keep the SDK's translucent backgrounds
// distinct from their outlines and the ink that labels them.
function tintColor(shape: TLShape) {
    const color = colorOf(shape)
    if (color === 'black') return shape.type === 'note' ? 'yellow' : 'grey'
    if (color === 'red' || color === 'orange') return 'light-red'
    if (color === 'green' || color === 'blue') return 'light-' + color
    return color
}

/** Bump a KIND's entry when the projection pipeline changes what it draws
 *  for that kind (baseline math, font, wrap, wobble, dots): it invalidates
 *  those shapes' stored renderRevision, so each re-projects ONCE on its
 *  next open instead of keeping stale device ink forever (owner: the heart
 *  label's old wrap survived the fix). PER KIND, not global — a global bump
 *  mass-re-projected every shape on every seeded page at once, which raced
 *  the device-text flows. History: text 2 = Informal font + spans layout;
 *  label kinds 3 = LABEL_FONT_SIZES/padding fix.
 */
const PROJECTION_VERSION: Record<string, number> = {
    // the RM_SCALE 72->144 unit change re-projects EVERY kind once: old
    // web-authored ink was written at the huge ratio and shrinks to its
    // device-natural size on the next open of its page
    text: 4,
    geo: 6,
    arrow: 6,
    line: 4,
    note: 6,
    draw: 4,
    highlight: 2,
}

function browserOverlayProps(shape: OverlayShape): unknown {
    return shape.kind === 'arrow' && shape.props && typeof shape.props === 'object'
        ? unpackArrowProps(shape.props).props
        : shape.props
}

function hashOf(shape: TLShape, editor: Editor): string {
    // the PAGE transform, not just local x/y: a child of a moved FRAME keeps
    // its frame-local coords, and a props-only hash made the content-
    // idempotence guard skip its re-projection (frame contents stopped
    // following on the tablet)
    const t = editor.getShapePageTransform(shape)
    // Ignore equivalent TipTap default attrs so hydration does not reproject glyphs.
    const saved = shape.type === 'arrow' ? arrowRecordProps(editor, shape) : shape.props
    const props = saved as { richText?: unknown }
    const p =
        props && props.richText !== undefined
            ? { ...props, richText: canonicalRichText(props.richText) }
            : saved
    const json = JSON.stringify({
        v: PROJECTION_VERSION[shape.type] ?? 1,
        p,
        m: [t.a, t.b, t.c, t.d, Math.round(t.e * 100), Math.round(t.f * 100)],
    })
    let hash = 0x811c9dc5
    for (let i = 0; i < json.length; i++) {
        hash ^= json.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16)
}

/**
 * Flatten any tldraw Geometry2d into polylines. PathBuilder (when present)
 * gives curve-resolved paths; ARROWS have no PathBuilder — their body and
 * arrowheads are plain geometries — so fall back to each geometry's own
 * vertices. Group children are all visited (this is what puts arrowheads
 * on the tablet), labels skipped.
 */
function collectSubpaths(
    geometry: unknown,
    draw?: { strokeWidth: number; randomSeed: string },
    fillOnly = false,
): { x: number; y: number }[][] {
    const out: { x: number; y: number }[][] = []
    // A multi-subpath PathBuilder (x-box, check-box) is exposed by tldraw as a
    // Group2d of N children that ALL share the SAME PathBuilder object, and
    // pathBuilderCommands returns the WHOLE command list — so walking it once
    // already yields all N subpaths. Walking per child gave N² overlapping
    // strokes. Dedup by path identity: walk each distinct PathBuilder once.
    const seenPaths = new Set<unknown>()
    const visit = (g: unknown): void => {
        const node = g as {
            children?: unknown[]
            isLabel?: boolean
            path?: PathBuilder
            vertices?: { x: number; y: number }[]
            isClosed?: boolean
        }
        if (node.isLabel) return
        if (Array.isArray(node.children)) {
            for (const child of node.children) visit(child)
            return
        }
        if (node.path) {
            if (seenPaths.has(node.path)) return
            seenPaths.add(node.path)
            if (fillOnly) {
                // Match GeoShapeBody. Two sketch passes cancel in an even-odd
                // fill, and decorative check marks aren't interior boundaries.
                const path = draw
                    ? node.path.toDrawD({ ...draw, passes: 1, offset: 0, onlyFilled: true })
                    : node.path.toD({ onlyFilled: true })
                out.push(...flattenSvgD(path))
                return
            }
            if (draw) {
                // ship the SAME hand-drawn outline the browser renders for
                // dash:'draw' (default toDrawD passes/offset/roundness match
                // toSvg's draw style; the seed makes it deterministic)
                try {
                    out.push(...flattenSvgD(node.path.toDrawD(draw)))
                    return
                } catch {
                    // fall through to the skeleton path
                }
            }
            out.push(...walkPathCommands(pathBuilderCommands(node.path as never)))
            return
        }
        const v = node.vertices
        if (Array.isArray(v) && v.length >= 2) {
            const pts = v.map((p) => ({ x: p.x, y: p.y }))
            if (node.isClosed && pts.length >= 3) pts.push({ ...pts[0]! })
            out.push(pts)
        }
    }
    visit(geometry)
    return out
}

function projectionFamily(shape?: TLShape): ProjectionFamily {
    const family = (shape?.props as { font?: string } | undefined)?.font
    return family === 'sans' || family === 'serif' || family === 'mono' ? family : 'draw'
}

function needsProjectionFont(shape?: TLShape): boolean {
    if (!shape) return false
    if (shape.type === 'text') return true
    return (shape.type === 'geo' || shape.type === 'arrow' || shape.type === 'line' || shape.type === 'note') &&
        !!extractPlainText(shape.props as { richText?: unknown; text?: string }).trim()
}

function shapeRichText(shape: TLShape): TLRichText | undefined {
    const value = (shape.props as { richText?: unknown }).richText
    try {
        const rich = typeof value === 'string' ? JSON.parse(value) : value
        return rich?.type === 'doc' && Array.isArray(rich.content) ? rich as TLRichText : undefined
    } catch {
        return undefined
    }
}

function projectionKeys(shape: TLShape): Iterable<ProjectionFontKey> {
    if (!needsProjectionFont(shape)) return []
    const family = projectionFamily(shape)
    const rich = shapeRichText(shape)
    return rich ? richProjection(rich, family).fonts : [family]
}

function extractPlainText(props: { richText?: unknown; text?: string }): string {
    if (props.richText) {
        try {
            const root =
                typeof props.richText === 'string' ? JSON.parse(props.richText) : props.richText
            return textFromNode(root)
        } catch {
            // fall through
        }
    }
    return props.text ?? ''
}
