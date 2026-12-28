/**
 * Device text column as a tldraw shape, edited with RichTextLabel/TipTap.
 * Pinned to the device rect: no resize, no rotation, translation snaps back.
 * Hit-testing is per text line (props.lines) so empty lines stay
 * click-transparent to ink underneath. Typography from device-text-style.ts
 * (one stylesheet for static + editor). Commits diff the flattened TipTap doc
 * into text CRDT edits via a per-editor handler.
 */

import {
    Group2d,
    HTMLContainer,
    Rectangle2d,
    SVGContainer,
    RichTextLabel,
    ShapeUtil,
    T,
    richTextValidator,
    toRichText,
    useComputed,
    useEditor,
    useIsEditing,
    useSvgExportContext,
    useValue,
    type Editor,
    type SvgExportContext,
    type TLBaseShape,
    type TLRichText,
} from 'tldraw'
import { RM_SCALE } from '@weft/rm-ink'
import { canProjectSimpleEditor } from './device-text-ascii-edit'
import { DEVICE_TEXT_INK, ensureDeviceTextStyles } from './device-text-style'
import { buildSvgLines, checkboxBounds, DeviceTextSvgContent, notesPaintLines, svgContentBounds } from './device-text-svg'
import { toggleDeviceTask } from './device-text-richtext'
import { BODY_FAMILY, BODY_PX } from './text-metrics'
import { nativeFontProfile } from './native-font-profile'
import { useInteracting } from './use-interacting'

export interface DeviceTextLine {
    x: number
    y: number
    w: number
    h: number
}

declare module 'tldraw' {
    interface TLGlobalShapePropsMap {
        'device-text': DeviceTextShape['props']
    }
}

export type DeviceTextShape = TLBaseShape<
    'device-text',
    { w: number; h: number; richText: TLRichText; lines: DeviceTextLine[] }
>

/** Body metrics (text-metrics.ts): the body font at the device's 32-ink em
 *  and 45.546875-ink line stride. Same source as the wrap/anchor layout, so
 *  visible text and anchors agree. Headings/lists from the stylesheet. */
export const DEVICE_TEXT_FONT = BODY_FAMILY
export const DEVICE_TEXT_SIZE = BODY_PX
export const DEVICE_TEXT_LINE_HEIGHT = (45.546875 * RM_SCALE) / DEVICE_TEXT_SIZE

type TextHandlers = {
    canEdit: () => boolean
    start: () => void
    commit: (richText: TLRichText) => void
}
const editHandlers = new WeakMap<Editor, TextHandlers>()

/** The controller registers what happens when a device-text edit ends. */
export function setDeviceTextCommit(
    editor: Editor,
    handlers: TextHandlers,
): void {
    editHandlers.set(editor, handlers)
}

/** Empty column geometry: full bounds for culling/indicator/outline but
 *  never a hit, so ink underneath owns every click. */
class GhostRectangle2d extends Rectangle2d {
    override ignoreHit(): boolean {
        return true
    }
}

// With measured pens the fallback can need a separate DOM node per
// glyph. Keep the complete layout and hit geometry, but mount only the
// lines near the live viewport. Quantize to avoid work on each pan tick.
const BAND_INK = 512
function LongColumn({ shape, layoutGen }: { shape: DeviceTextShape; layoutGen: number }) {
    const editor = useEditor()
    const id = shape.id
    const band = useComputed(
        'visible text lines',
        () => {
            const view = editor.getViewportPageBounds()
            if (!editor.getShape(id) || view.w <= 0 || view.h <= 0) return undefined
            const ys = view.corners.map(p => editor.getPointInShapeSpace(id, p).y / RM_SCALE)
            if (!ys.every(Number.isFinite)) return undefined
            return {
                top: (Math.floor(Math.min(...ys) / BAND_INK) - 1) * BAND_INK,
                bottom: (Math.ceil(Math.max(...ys) / BAND_INK) + 1) * BAND_INK,
            }
        },
        { isEqual: (a, b) => a?.top === b?.top && a?.bottom === b?.bottom },
        [editor, id],
    )
    return (
        <DeviceTextSvgContent
            richText={shape.props.richText}
            widthInk={shape.props.w / RM_SCALE}
            layoutGen={layoutGen}
            band={useValue(band)}
        />
    )
}

export class DeviceTextShapeUtil extends ShapeUtil<DeviceTextShape> {
    static override type = 'device-text' as const
    static override props = {
        w: T.number,
        h: T.number,
        richText: richTextValidator,
        lines: T.arrayOf(
            T.object({ x: T.number, y: T.number, w: T.number, h: T.number }),
        ),
    }

    override getDefaultProps(): DeviceTextShape['props'] {
        return { w: 936 * RM_SCALE, h: 140, richText: toRichText(''), lines: [] }
    }

    override canEdit(): boolean {
        return editHandlers.get(this.editor)?.canEdit() ?? true
    }
    override canResize(): boolean {
        return false
    }
    override hideRotateHandle(): boolean {
        return true
    }
    override hideResizeHandles(): boolean {
        return true
    }
    /** Suppress tldraw's built-in selection-bounds box; the content-hugging
     *  indicator is the only selection visual (else two nested boxes). */
    override hideSelectionBoundsFg(): boolean {
        return true
    }
    override hideSelectionBoundsBg(): boolean {
        return true
    }

    override getGeometry(shape: DeviceTextShape) {
        const { w, h, lines } = shape.props
        if (lines.length === 0) {
            // no visible text: reject all hits (ignoreHit) so ink underneath
            // owns clicks. isFilled must be true: tldraw only consults
            // ignoreHit on the filled branch (hollow shapes always select on
            // inside clicks).
            return new GhostRectangle2d({
                width: Math.max(w, 1),
                height: Math.max(h, 24),
                isFilled: true,
            })
        }
        return new Group2d({
            children: lines.map(
                (l) =>
                    new Rectangle2d({
                        x: l.x,
                        y: l.y,
                        width: Math.max(l.w, 1),
                        height: Math.max(l.h, 1),
                        isFilled: true,
                    }),
            ),
        })
    }

    /** The column is pinned to the device rect: moving it snaps back. */
    override onTranslateEnd(initial: DeviceTextShape, current: DeviceTextShape) {
        if (initial.x !== current.x || initial.y !== current.y) {
            this.editor.updateShape({
                id: current.id,
                type: 'device-text',
                x: initial.x,
                y: initial.y,
            })
        }
    }

    /** The static column is SVG. Use its exact box bounds and the same
     * history and native save path as editing the corresponding input. */
    override onClick(shape: DeviceTextShape) {
        const handlers = editHandlers.get(this.editor)
        const { inputs } = this.editor
        if (!handlers?.canEdit() || this.editor.getIsReadonly() || this.editor.getEditingShapeId() || shape.isLocked ||
            inputs.getShiftKey() || inputs.getAltKey() || inputs.getCtrlKey() || inputs.getMetaKey()) return
        const pt = this.editor.getPointInShapeSpace(shape, inputs.getCurrentPagePoint())
        const x = pt.x / RM_SCALE, y = pt.y / RM_SCALE
        const generation = typeof shape.meta.layoutGen === 'number' ? shape.meta.layoutGen : 0
        const lines = notesPaintLines(shape.props.richText, shape.props.w / RM_SCALE, generation)
        let index = 0
        for (const line of lines) {
            if (!line.checkbox) continue
            const { top, size } = checkboxBounds(line)
            const left = line.checkbox.x
            if (x >= left && x < left + size && y >= top && y < top + size) {
                const richText = toggleDeviceTask(shape.props.richText, index)
                if (!richText) return
                handlers.start()
                handlers.commit(richText)
                return { id: shape.id, type: shape.type, props: { richText } }
            }
            index++
        }
    }

    override onEditStart(): void {
        editHandlers.get(this.editor)?.start()
    }

    override onEditEnd(shape: DeviceTextShape): void {
        editHandlers.get(this.editor)?.commit(shape.props.richText)
    }

    // Sending thousands of positioned glyphs through the SDK's HTML
    // fallback copies the computed style of every element. Emit the SVG
    // directly with only the bundled faces used here. Configured profiles
    // continue to use their own CSS and the normal SDK export pipeline.
    override toSvg = nativeFontProfile ? undefined : (shape: DeviceTextShape, ctx: SvgExportContext) => {
        const widthInk = shape.props.w / RM_SCALE
        const layoutGen = typeof shape.meta.layoutGen === 'number' ? shape.meta.layoutGen : 0
        const { richText } = shape.props
        const used = new Set<string>()
        const embed = (serif: boolean, bold = false, italic = false) => {
            const family = serif ? 'Noto Serif' : 'Noto Sans'
            const slant = !serif && italic
            const face = bold ? slant ? 'BoldItalic' : 'Bold' : slant ? 'Italic' : 'Regular'
            const url = '/fonts/rm/' + family.replace(' ', '') + '-' + face + '.woff2'
            if (used.has(url)) return
            used.add(url)
            ctx.addExportDef({
                key: url,
                getElement: async () => {
                    const css = await this.editor.fonts.toEmbeddedCssDeclaration({
                        family: 'RM ' + family,
                        style: slant ? 'italic' : 'normal',
                        weight: bold ? '700' : '400',
                        src: { url, format: 'woff2' },
                    })
                    return <style nonce={this.editor.options.nonce}>{css}</style>
                },
            })
        }
        for (const line of notesPaintLines(richText, widthInk, layoutGen)) {
            if (line.marker) embed(false)
            for (const run of line.runs) embed(line.family !== BODY_FAMILY, run.bold, run.italic)
        }
        return (
            <g transform={`scale(${RM_SCALE})`}>
                <DeviceTextSvgContent richText={richText} widthInk={widthInk} layoutGen={layoutGen} exporting />
            </g>
        )
    }

    override component(shape: DeviceTextShape) {
        ensureDeviceTextStyles()
        /* eslint-disable react-hooks/rules-of-hooks */
        // tldraw mounts the live component in a second root for SVG/PNG
        // exports. Always include the full column without editing guides.
        const exporting = !!useSvgExportContext()
        const isEditing = useIsEditing(shape.id) && !exporting
        const interacting = useInteracting() && !exporting
        /* eslint-enable react-hooks/rules-of-hooks */
        const h = Math.max(shape.props.h, 24)
        const widthInk = shape.props.w / RM_SCALE
        const layoutGen = typeof shape.meta.layoutGen === 'number' ? shape.meta.layoutGen : 0
        const savedInk = !isEditing || canProjectSimpleEditor(shape.props.richText) ? (
            <SVGContainer
                aria-hidden={isEditing || undefined}
                className={isEditing ? 'weft-ink-during-edit' : undefined}
                style={{ pointerEvents: 'none', overflow: 'visible' }}
            >
                {!isEditing && interacting && (
                    <rect
                        data-weft-editor-chrome=""
                        width={shape.props.w}
                        height={h}
                        fill="none"
                        stroke="rgba(120, 120, 120, 0.55)"
                        strokeWidth={1}
                        strokeDasharray="4 3"
                    />
                )}
                <g transform={`scale(${RM_SCALE})`}>
                    {!isEditing && !exporting && !nativeFontProfile && h > 4000 * RM_SCALE ? (
                        <LongColumn shape={shape} layoutGen={layoutGen} />
                    ) : (
                        <DeviceTextSvgContent
                            richText={shape.props.richText}
                            widthInk={widthInk}
                            layoutGen={layoutGen}
                            exporting={exporting}
                        />
                    )}
                    {isEditing && <g data-weft-preedit-marks="" aria-hidden="true" />}
                </g>
            </SVGContainer>
        ) : null
        return (
            <>
                {savedInk}
                {isEditing && (
                    <HTMLContainer
                        data-weft-column-width-ink={widthInk}
                        data-weft-layout-generation={layoutGen}
                        style={{
                            width: shape.props.w,
                            height: h,
                            pointerEvents: 'all',
                        }}
                    >
                        <div
                            data-weft-editor-chrome=""
                            style={{
                                position: 'absolute',
                                inset: 0,
                                border: '1px dashed rgba(120, 120, 120, 0.55)',
                                pointerEvents: 'none',
                            }}
                        />
                        <RichTextLabel
                            shapeId={shape.id}
                            type="device-text"
                            richText={shape.props.richText}
                            fontFamily={DEVICE_TEXT_FONT}
                            fontSize={DEVICE_TEXT_SIZE}
                            lineHeight={DEVICE_TEXT_LINE_HEIGHT}
                            textAlign="start"
                            verticalAlign="start"
                            wrap
                            isSelected={false}
                            labelColor={DEVICE_TEXT_INK}
                            textWidth={shape.props.w}
                            padding={0}
                        />
                    </HTMLContainer>
                )}
            </>
        )
    }

    /** Indicators render from Path2D (indicator() is a deprecated stub whose
     *  absence crashes the selection transition). The box hugs the rendered
     *  content, computed from the same layout the SVG draws (blank lines,
     *  markers, checkboxes included). No indicator while editing. */
    private indicatorRect(
        shape: DeviceTextShape,
    ): { x: number; y: number; w: number; h: number } | null {
        if (this.editor.getEditingShapeId() === shape.id) return null
        const PAD = 8 // ink; a little air so glyphs don't touch the line
        const b = svgContentBounds(buildSvgLines(shape.props.richText, shape.props.w / RM_SCALE))
        if (!b) return { x: 0, y: 0, w: shape.props.w, h: Math.max(shape.props.h, 24) }
        return {
            x: (b.x0 - PAD) * RM_SCALE,
            y: (b.y0 - PAD) * RM_SCALE,
            w: (b.x1 - b.x0 + 2 * PAD) * RM_SCALE,
            h: (b.y1 - b.y0 + 2 * PAD) * RM_SCALE,
        }
    }

    override getIndicatorPath(shape: DeviceTextShape) {
        const path = new Path2D()
        const r = this.indicatorRect(shape)
        if (r) path.rect(r.x, r.y, r.w, r.h)
        return path
    }

    override indicator(shape: DeviceTextShape) {
        const r = this.indicatorRect(shape)
        if (!r) return null
        return <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={2} />
    }
}
