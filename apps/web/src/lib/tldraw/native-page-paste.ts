import {
    createShapeId, FileHelpers, getIndices, getPointsFromDrawSegments, type Editor, type TLContent, type TLDrawShape,
    type TLImageShape, type TLShape, type TLShapeId, type TLTextShape,
} from 'tldraw'
import {
    crdtIdKey, linearizeRootText, Pen, PenColor, RmDocument, type Image, type Line, type SceneLineItemBlock,
} from '@weft/rm-format'
import { lineToDrawShape, RM_SCALE } from '@weft/rm-ink'
import { readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import { RefResolver } from '@weft/sync-engine'
import { CanvasPasteError } from './canvas-paste'
import { clipboardImage, imagePlacement, type ClipboardImage } from './clipboard'
import { imageFrame } from './image-texture'
import { canvasParagraphs, describePage, readNativePages, type PageOption } from './native-page-file'
import { computeAnchorOffsets } from './text-anchor-layout'
import { nativeList } from './native-list'
import { BODY_PX, DEVICE_TEXT_LEFT_MARGIN_INK, DEVICE_TEXT_RIGHT_MARGIN_INK, metricsFor, nativeTextFontSpecs } from './text-metrics'

export type PastedLine = { line: Line; x: number; y: number }
export type PageChoice = { pages: PageOption[]; finish(index?: number): void }

const unsupportedInk = 'This page uses a pen or stroke format Weft can’t paste. Open it with Import instead.'
const unsupportedPhoto = 'This page contains an unsupported photo placement. Remove the photo from a copy of the page before pasting.'
const emptyPage = 'This page has no marks or text to paste.'

function fits(value: number, max: number) {
    return Number.isInteger(value) && value >= 0 && value <= max
}

function lineColor(block: SceneLineItemBlock) {
    const { line, extraValueData } = block
    const argb = extraValueData.length === 6 ? readViewerInkArgb(extraValueData) : undefined
    if (!line || block.headerExtension?.length || block.extraData.length || block.version.current > 2 ||
        (extraValueData.length && argb === undefined) || !Object.hasOwn(PenColor, line.color) ||
        !Object.hasOwn(Pen, line.tool) || [Pen.ERASER, Pen.ERASER_AREA, Pen.CLEAR_PAGE, Pen.ZOOM, Pen.SELECTION,
            Pen.MASKED_ERASER, Pen.UNDEFINED, Pen.RESERVED_PEN].includes(line.tool) ||
        !Number.isFinite(line.startingLength) || !Number.isFinite(line.thicknessScale) ||
        line.points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) throw new CanvasPasteError(unsupportedInk)
    // Older line records use floating-point pen data. A new placement
    // writes v2 integers. Never round away pressure or wrap a direction.
    if (line.points.some(p => !fits(p.speed, 65535) || !fits(p.width, 65535) ||
        !fits(p.pressure, 255) || !fits(p.direction, 255))) {
        throw new CanvasPasteError('These older pen samples can’t be copied exactly. Open the page with Import instead.')
    }
    return argb ?? null
}

function photoGeometry(item: Image) {
    const frame = imageFrame(item)
    if (!frame || frame.mesh || frame.texture.crop) throw new CanvasPasteError(unsupportedPhoto)
    const { origin, right, bottom, texture } = frame
    const dx = right.x - origin.x, dy = right.y - origin.y
    const w = Math.hypot(dx, dy), h = Math.hypot(bottom.x - origin.x, bottom.y - origin.y)
    // A regular canvas image has four uncropped, rectangular corners.
    // Refuse a distorted quad even if the viewer can approximate it.
    const { vertices } = item
    for (let i = 0; i < vertices.length; i += 4) {
        const u = vertices[i + 2]!, v = vertices[i + 3]!
        const x = Number(!!u !== texture.flipX), y = Number(!!v !== texture.flipY)
        if (![0, 1].includes(u) || ![0, 1].includes(v) ||
            Math.abs(vertices[i]! - origin.x - dx * x - (bottom.x - origin.x) * y) > 0.01 ||
            Math.abs(vertices[i + 1]! - origin.y - dy * x - (bottom.y - origin.y) * y) > 0.01)
            throw new CanvasPasteError(unsupportedPhoto)
    }
    if (!(w > 0 && h > 0)) throw new CanvasPasteError(unsupportedPhoto)
    return { ...origin, rotation: Math.atan2(dy, dx), props: { ...texture, w: w * RM_SCALE, h: h * RM_SCALE } }
}

export async function prepareNativePage(editor: Editor, file: File, signal: AbortSignal,
    choose: (pages: PageOption[]) => Promise<number | undefined>) {
    const sources = await readNativePages(file, signal)
    signal.throwIfAborted()
    const options = sources.map((source): PageOption => {
        try {
            return describePage(source)
        } catch (error) {
            if (sources.length === 1 || !(error instanceof CanvasPasteError)) throw error
            return { strokes: 0, photos: 0, text: false, layers: 0, hidden: false, anchored: false,
                unavailable: error.message }
        }
    })
    const first = options[0]!
    // Only interrupt paste for a page choice, hidden marks or a change
    // to the structure of the marks. Text never replaces the native column.
    const review = options.length > 1 || first.anchored || first.nested || first.hidden || first.layers > 1
    const index = review ? await choose(options) : 0
    if (index === undefined) return
    signal.throwIfAborted()
    const page = sources[index]!
    const info = options[index]!
    if (info.unavailable) throw new CanvasPasteError(info.unavailable)
    const count = info.photos + info.strokes + Number(info.text)
    if (!count) throw new CanvasPasteError(emptyPage)
    if (count + editor.getCurrentPageShapeIds().size > editor.options.maxShapesPerPage)
        throw new CanvasPasteError('This page has too many marks to paste here. Try a new page or use Import.')

    const doc = RmDocument.parse(page.ink, { readOnly: true })
    const tree = doc.tree()
    const resolver = new RefResolver(doc)
    const shapes: TLShape[] = []
    const lines = new Map<TLShapeId, PastedLine>()
    const photos = new Map<string, ClipboardImage>()
    const indices = getIndices(count)
    const base = () => ({
        typeName: 'shape' as const, id: createShapeId(), parentId: editor.getCurrentPageId(),
        index: indices[shapes.length]!, rotation: 0, isLocked: false, opacity: 1, meta: {},
    })

    const text = tree.rootText
    if (info.anchored && !text) throw new CanvasPasteError('The text needed to position these marks is missing.')
    if (text) {
        const paragraphs = linearizeRootText(text)
        if (info.anchored) {
            // Older column layout treats a packed code as a plain indent.
            // Do not place anchored marks against the wrong line wrapping.
            for (const p of paragraphs) {
                const list = !p.sizeCode && nativeList(p.style, p.indentLevel)
                if (list && metricsFor(p.style, p.sizeCode, p.indentLevel).indentInk !== 52 + 48 * list.depth)
                    throw new CanvasPasteError('Cannot position marks on this list safely. Open the notebook with Import instead.')
            }
            await Promise.all([...nativeTextFontSpecs(paragraphs)].map(spec => document.fonts.load(spec)))
            signal.throwIfAborted()
        }
        if (info.text) {
            const width = text.width - DEVICE_TEXT_LEFT_MARGIN_INK - DEVICE_TEXT_RIGHT_MARGIN_INK
            if (!(width > 0) || ![width, text.posX, text.posY].every(Number.isFinite))
                throw new CanvasPasteError('This text column has an unsupported layout.')
            const richText = canvasParagraphs(paragraphs)
            const scale = BODY_PX / 24 // SDK medium text is 24 px before scaling.
            shapes.push({
                ...base(), type: 'text', x: (text.posX + DEVICE_TEXT_LEFT_MARGIN_INK) * RM_SCALE,
                y: text.posY * RM_SCALE,
                props: { ...editor.getShapeUtil<TLTextShape>('text').getDefaultProps(),
                    font: 'sans', size: 'm', scale, autoSize: false, w: width * RM_SCALE / scale, richText },
            })
        }
    }
    const offsets = info.anchored ? computeAnchorOffsets(doc) : undefined
    const blocks = new Map(doc.blocks.flatMap(block =>
        block.type === 'sceneLineItem' && block.line || block.type === 'sceneImageItem' && block.image
            ? [[crdtIdKey(block.itemId), block] as const] : []))
    for (const [id, item] of tree.walk()) {
        if (item.kind === 'group') continue
        const block = blocks.get(crdtIdKey(id))
        if (!block) throw new CanvasPasteError(unsupportedInk)
        const { dx, dy } = offsets?.get(crdtIdKey(block.parentId)) ?? { dx: 0, dy: 0 }
        const shape = base()
        if (item.kind === 'line' && block.type === 'sceneLineItem') {
            const rmArgb = lineColor(block)
            const record = lineToDrawShape(shape.id, item)
            if (!record) throw new CanvasPasteError(unsupportedInk)
            const props = { ...editor.getShapeUtil<TLDrawShape>('draw').getDefaultProps(), ...record.props }
            // The schema validates the encoded string, not its Float16
            // deltas. A jump can overflow even when both ends are finite.
            if (getPointsFromDrawSegments(props.segments).some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y)))
                throw new CanvasPasteError('A stroke is too large to paste safely. Open the page with Import instead.')
            shapes.push({
                ...shape, type: 'draw', x: record.x + dx * RM_SCALE, y: record.y + dy * RM_SCALE,
                meta: { ...record.meta, rmArgb, weftCopyOf: true }, props,
            })
            // The SDK compresses segment deltas. Keep the original samples
            // until the first native write, outside clipboard-controlled meta.
            lines.set(shape.id, { line: item, x: record.x, y: record.y })
        } else if (item.kind === 'image' && block.type === 'sceneImageItem' && item.filename && resolver.knownImageFields(block)) {
            const { x, y, rotation, props } = photoGeometry(item)
            let image = photos.get(item.filename)
            if (!image) {
                if (photos.size >= editor.options.maxFilesAtOnce)
                    throw new CanvasPasteError('This page has too many photos to paste. Open it with Import instead.')
                const source = page.photo?.(item.filename)
                if (!source) throw new CanvasPasteError('A photo is missing. Paste the complete .rmdoc notebook.')
                const mime = /\.png$/i.test(item.filename) ? 'image/png' : 'image/jpeg'
                const src = await FileHelpers.blobToDataUrl(new Blob([source.bytes.slice()], { type: mime }))
                signal.throwIfAborted()
                image = clipboardImage(source.bytes, mime, src, source.width, source.height)
                photos.set(item.filename, image)
            }
            shapes.push(imagePlacement({
                ...shape, type: 'image', x: (x + dx) * RM_SCALE, y: (y + dy) * RM_SCALE, rotation,
                props: { ...editor.getShapeUtil<TLImageShape>('image').getDefaultProps(), ...props },
            }, image))
        } else throw new CanvasPasteError(unsupportedPhoto)
    }
    for (const shape of shapes) editor.store.schema.validateRecord(editor.store, shape, 'createRecord', null)
    const content: TLContent = {
        shapes, rootShapeIds: shapes.map(shape => shape.id), assets: [], bindings: [], schema: editor.store.schema.serialize(),
    }
    const notice = review ? undefined : [
        info.text && 'Pasted text in an editable box. It may wrap differently and appears as ink on the tablet.',
        info.textNotice,
        info.template && 'Kept the current paper template.',
    ].filter(Boolean).join(' ') || undefined
    return { content, lines, images: [...photos.values()], notice }
}
