import { crdtIdKey, type Group, type Image as Photo, type Line, type RmDocument, type SceneItem } from '@weft/rm-format'
import { walkPagePaint, beginPaperProLayer, placeNativeLine, progressivePaperProInk, readViewerInkArgb, supportsPaperProStroke, viewerGlyphColor,
    type NativeRasterRegion, type NativeStroke } from '@weft/rm-ink/paper-pro'
import { getStyleFn, penColorRgb, penToBrush } from '@weft/rm-ink/pure'
import { requireTextLayout } from '@weft/sync-engine'
import type { CoverRenderer } from '../../../../device/revisions/client'
import { NotebookPdf, whileOpen } from './pdf-render'
import { imageFaces, imageFrame } from './tldraw/image-texture'
import { PDF_INK_PER_PT, notebookPaper, notebookWidth } from '@weft/rm-ink/sheet'
import { paragraphsToRichText } from './tldraw/device-text-richtext'
import { buildSvgLines, checkboxBounds, checkmarkPath, EMPTY_CHECKBOX_PATH,
    STRIKE_RISE_INK, STRIKE_WIDTH_INK } from './tldraw/device-text-svg'
import { MARKER_BASELINE_DROP_INK, nativeTextFontSpecs } from './tldraw/text-metrics'
import { computeAnchorOffsets, displayParagraphs } from './tldraw/text-anchor-layout'

type Context = CanvasRenderingContext2D

// Use the same measured lines and individual glyph positions as device-text.
// Keep the preview out of the editor's live layout and undo caches.
async function textLayout(doc: RmDocument) {
    const text = requireTextLayout(doc, true)
    if (!text) return
    const paragraphs = displayParagraphs(text)
    await Promise.all([...nativeTextFontSpecs(paragraphs)].map(font => document.fonts.load(font).catch(() => {})))
    const lines = buildSvgLines(paragraphsToRichText(paragraphs), text.width)
    return (ctx: Context) => {
        ctx.save()
        ctx.translate(text.posX, text.posY)
        ctx.fillStyle = ctx.strokeStyle = '#000'
        for (const line of lines) {
            const { y, family, emInk, marker, checkbox, strike } = line
            if (marker) {
                ctx.font = emInk + 'px ' + family
                ctx.fillText(marker.text, marker.x, y + MARKER_BASELINE_DROP_INK)
            }
            if (checkbox) {
                const { top, size } = checkboxBounds(line)
                ctx.save()
                if (checkbox.checked) {
                    ctx.fillRect(checkbox.x, top, size, size)
                    ctx.strokeStyle = '#fff'
                    ctx.lineWidth = 2.5
                    ctx.lineJoin = ctx.lineCap = 'round'
                    ctx.stroke(new Path2D(checkmarkPath(checkbox.x, top, size)))
                } else {
                    ctx.translate(checkbox.x, top)
                    ctx.scale(size / 64, size / 64)
                    ctx.fill(new Path2D(EMPTY_CHECKBOX_PATH), 'evenodd')
                }
                ctx.restore()
            }
            for (const run of line.runs) {
                ctx.font = (run.italic ? 'italic ' : '') + (run.bold ? 700 : line.weight) + ' ' + emInk + 'px ' + family
                if (run.xs.length === 1) ctx.fillText(run.text, run.xs[0]!, y)
                else {
                    const chars = Array.from(run.text)
                    run.xs.forEach((x, i) => ctx.fillText(chars[i]!, x, y))
                }
            }
            if (strike) ctx.fillRect(strike.x0, y - STRIKE_RISE_INK - STRIKE_WIDTH_INK / 2,
                strike.x1 - strike.x0, STRIKE_WIDTH_INK)
        }
        ctx.restore()
    }
}

async function photo(contexts: Context[], item: Photo, read: Parameters<CoverRenderer>[1], signal: AbortSignal) {
    const frame = imageFrame(item)
    if (!frame || !item.filename) return
    const bytes = await read(item.filename)
    signal.throwIfAborted()
    if (!bytes) return
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]))
    try {
        signal.throwIfAborted()
        for (const ctx of contexts) draw(ctx, frame)
    } finally { bitmap.close() }

    function draw(ctx: Context, { origin, right, bottom, texture, mesh }: NonNullable<typeof frame>) {
        ctx.transform(right.x - origin.x, right.y - origin.y, bottom.x - origin.x, bottom.y - origin.y, origin.x, origin.y)
        if (mesh) {
            for (const { paths, matrix } of imageFaces(mesh)) {
                ctx.save()
                ctx.clip(new Path2D(paths.join('')))
                ctx.transform(...matrix)
                ctx.drawImage(bitmap, 0, 0, 1, 1)
                ctx.restore()
            }
        } else {
            if (texture.flipX) ctx.transform(-1, 0, 0, 1, 1, 0)
            if (texture.flipY) ctx.transform(1, 0, 0, -1, 0, 1)
            ctx.drawImage(bitmap, 0, 0, 1, 1)
        }
    }
}

// Older tool IDs use the editor's brush styles instead of the Paper Pro raster.
function legacyInk(ctx: Context, line: Line) {
    const first = line.points[0], brush = penToBrush(line.tool)
    if (!first || !brush) return
    const style = getStyleFn(brush)(penColorRgb(line.color), first.width / 4, first.pressure / 255, first.speed / 4)
    ctx.lineCap = ctx.lineJoin = 'round'
    ctx.strokeStyle = style.color
    ctx.lineWidth = style.width
    ctx.globalAlpha = style.opacity
    ctx.beginPath()
    ctx.moveTo(first.x, first.y)
    for (const point of line.points) ctx.lineTo(point.x, point.y)
    ctx.stroke()
}

// tldraw saves its projected shapes as native strokes. Paint the resolved
// native tree once, in document order, including text-anchored placements.
export const renderCover: CoverRenderer = async ({ doc, source, landscape = false }, read, signal, fits) => {
    const pdf = new NotebookPdf()
    const close = () => pdf.close()
    const canvas = document.createElement('canvas')
    let matte: Context | undefined
    signal.addEventListener('abort', close, { once: true })
    try {
        signal.throwIfAborted()
        const text = await whileOpen(textLayout(doc), signal)
        signal.throwIfAborted()
        const anchors = computeAnchorOffsets(doc)
        const colors = new Map<string, number | undefined>()
        const { pro } = notebookPaper(doc.blocks)
        for (const block of doc.blocks) {
            if ((block.type === 'sceneLineItem' || block.type === 'sceneGlyphItem') && block.extraValueData.length)
                colors.set(crdtIdKey(block.itemId), readViewerInkArgb(block.extraValueData, block.type === 'sceneGlyphItem' ? 10 : 8))
        }

        const tree = doc.tree('display')
        const items: { item: Exclude<SceneItem, Group>; dx: number; dy: number; argb?: number; layer?: string; layerBounds?: NativeRasterRegion }[] = []
        // Traversing a dense layer and the first brush pass each take
        // a frame on their own. Leave room for a click between them.
        async function pause() {
            await new Promise(resolve => setTimeout(resolve, 0))
            signal.throwIfAborted()
        }
        if (doc.blocks.length >= 512) await pause()
        walkPagePaint(tree.root, (group, id, item, snapshot) => {
            const { dx, dy } = anchors.get(crdtIdKey(group.nodeId)) ?? { dx: 0, dy: 0 }
            const argb = colors.get(crdtIdKey(id))
            if (item.kind === 'line') {
                const line = placeNativeLine(item, dx, dy)
                items.push({ item: line, dx: 0, dy: 0, argb, ...snapshot })
                return line
            }
            items.push({ item, dx, dy, argb, ...snapshot })
            if (!snapshot) return
            const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity }
            function add(x: number, y: number) {
                box.left = Math.min(box.left, x + dx)
                box.top = Math.min(box.top, y + dy)
                box.right = Math.max(box.right, x + dx)
                box.bottom = Math.max(box.bottom, y + dy)
            }
            if (item.kind === 'image') {
                const v = item.vertices
                for (let i = 0; i + 1 < v.length; i += 4) add(v[i]!, v[i + 1]!)
            } else if (item.kind === 'glyphRange') {
                for (const { x, y, w, h } of item.rectangles) { add(x, y); add(x + w, y + h) }
            }
            return box
        })
        if (fits && !await fits(items.flatMap(({ item }) =>
            item.kind === 'image' && item.filename && imageFrame(item) ? [item.filename] : []))) return
        const paper = source?.fileIndex != null
            ? await pdf.render(source.pdfId!, source.fileIndex, () => read('pdf'), signal, true) : undefined
        if (!text && !items.length && (!paper || paper.blank)) return
        const w = paper ? paper.w * PDF_INK_PER_PT : notebookWidth(pro, landscape)
        const h = paper ? paper.h * PDF_INK_PER_PT : 0
        // Supersample fine handwriting, then cache only the card-sized PNG.
        const width = paper || landscape ? 384 : 288
        const height = paper ? 512 : landscape ? 288 : 384
        canvas.width = width * 2
        canvas.height = height * 2
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!
        const scale = Math.min(canvas.width / w, canvas.height / h)
        const x = canvas.width / 2
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        ctx.setTransform(scale, 0, 0, scale, x, 0)
        if (paper && !paper.blank) {
            const background = new Image()
            background.src = paper.data
            await whileOpen(background.decode(), signal)
            signal.throwIfAborted()
            ctx.drawImage(background, -w / 2, 0, w, h)
        }
        text?.(ctx)

        if (items.length >= 512) await pause()
        const strokes: NativeStroke[] = []
        const camera = { x, y: 0, scale, landscape, width: canvas.width, height: canvas.height }
        const state: { alpha?: Uint8Array } = {}
        const contexts = [ctx]
        function backing() {
            const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
            if (matte && state.alpha) {
                const { data } = matte.getImageData(0, 0, canvas.width, canvas.height)
                for (let i = 0; i < state.alpha.length; i++) state.alpha[i] = data[i * 4 + 3]!
            }
            return pixels
        }
        async function flush(last = false) {
            if (!strokes.length) return
            const pixels = backing()
            let start = performance.now()
            const passes = progressivePaperProInk(strokes, camera, pixels.data, state)
            while (!passes.next().done) {
                if (performance.now() - start < 8) continue
                await pause()
                start = performance.now()
            }
            ctx.putImageData(pixels, 0, 0)
            strokes.length = 0
            // Mirror intervening canvas paints only when ink has stored alpha.
            // An opaque white glyph in darken mode can change alpha without changing RGB.
            if (state.alpha && !last) {
                if (!matte) {
                    const mask = document.createElement('canvas')
                    mask.width = canvas.width
                    mask.height = canvas.height
                    matte = mask.getContext('2d', { willReadFrequently: true })!
                    matte.setTransform(scale, 0, 0, scale, x, 0)
                    contexts.push(matte)
                }
                for (let i = 0; i < state.alpha.length; i++) pixels.data[i * 4 + 3] = state.alpha[i]!
                matte.putImageData(pixels, 0, 0)
            }
        }
        let active: string | undefined
        for (const { item, dx, dy, argb, layer, layerBounds } of items) {
            // Photos and highlights can paint before the first line in a group.
            if (layer !== undefined && layer !== active) {
                await flush()
                beginPaperProLayer(layer, backing().data, state, camera, layerBounds)
                active = layer
            }
            if (item.kind === 'line' && supportsPaperProStroke(item, argb)) {
                strokes.push({ line: item, layer, layerBounds, ...argb !== undefined && { argb } })
                continue
            }
            await flush()
            for (const target of contexts) {
                target.save()
                target.translate(dx, dy)
            }
            if (item.kind === 'image') await whileOpen(photo(contexts, item, read, signal), signal)
            if (item.kind === 'line') for (const target of contexts) legacyInk(target, item)
            if (item.kind === 'glyphRange') {
                const [r, g, b, a] = viewerGlyphColor(item.color, argb)
                for (const target of contexts) {
                    target.globalCompositeOperation = 'darken'
                    target.fillStyle = 'rgba(' + [r, g, b, a / 255].join(',') + ')'
                    for (const rect of item.rectangles) if (rect.w > 0 && rect.h > 0) target.fillRect(rect.x, rect.y, rect.w, rect.h)
                }
            }
            for (const target of contexts) target.restore()
        }
        await flush(true)
        signal.throwIfAborted()
        const small = document.createElement('canvas')
        small.width = width
        small.height = height
        const preview = small.getContext('2d')!
        preview.imageSmoothingQuality = 'high'
        preview.drawImage(canvas, 0, 0, width, height)
        const pixels = preview.getImageData(0, 0, width, height)
        if (new Uint32Array(pixels.data.buffer).every(pixel => pixel === 0xffffffff)) return
        const blob = await whileOpen(new Promise<Blob | null>(resolve => small.toBlob(resolve)), signal)
        if (!blob) throw Error('Cannot draw preview')
        return new Uint8Array(await whileOpen(blob.arrayBuffer(), signal))
    } finally {
        close()
        signal.removeEventListener('abort', close)
        if (matte) matte.canvas.width = 0
        canvas.width = 0
    }
}
