import { crdtIdKey, linearizeRootText, RmDocument, type Group, type Image as Photo, type Line, type SceneItem } from '@weft/rm-format'
import { progressivePaperProInk, readViewerInkArgb, supportsPaperProInk, viewerGlyphColor,
    type NativeStroke } from '@weft/rm-ink/paper-pro'
import { getStyleFn, penColorRgb, penToBrush } from '@weft/rm-ink/pure'
import { hasUnresolvedLayer, requireTextLayout } from '@weft/sync-engine'
import type { CoverRenderer } from '../../../../device/revisions/client'
import type { PrintedSheet } from './printed-pdf'
import { NotebookPdf, whileOpen } from './pdf-render'
import { imageFaces, imageFrame } from './tldraw/image-texture'
import { PDF_INK_PER_PT, notebookPaper, notebookWidth } from '@weft/rm-ink/sheet'
import { paragraphsToRichText } from './tldraw/device-text-richtext'
import { buildSvgLines, checkboxBounds, svgContentBounds } from './tldraw/device-text-svg'
import { MARKER_BASELINE_DROP_INK, nativeTextFontSpecs } from './tldraw/text-metrics'
import { computeAnchorOffsets } from './tldraw/text-anchor-layout'

type Context = CanvasRenderingContext2D

// Use the same measured lines and individual glyph positions as device-text.
// Keep the preview out of the editor's live layout and undo caches.
async function textLayout(doc: RmDocument, cover: boolean) {
    const text = requireTextLayout(doc, cover)
    if (!text) return
    const paragraphs = linearizeRootText(text)
    await Promise.all([...nativeTextFontSpecs(paragraphs)].map(font => document.fonts.load(font).catch(() => {})))
    const lines = buildSvgLines(paragraphsToRichText(paragraphs), text.width)
    const paint = (ctx: Context) => {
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
                ctx.lineWidth = 2.5
                if (checkbox.checked) ctx.fillRect(checkbox.x, top, size, size)
                else ctx.strokeRect(checkbox.x, top, size, size)
            }
            for (const run of line.runs) {
                ctx.font = (run.italic ? 'italic ' : '') + (run.bold ? 700 : line.weight) + ' ' + emInk + 'px ' + family
                if (run.xs.length === 1) ctx.fillText(run.text, run.xs[0]!, y)
                else run.xs.forEach((x, i) => ctx.fillText(run.text[i]!, x, y))
            }
            if (strike) ctx.fillRect(strike.x0, y - 10, strike.x1 - strike.x0, 1.6)
        }
        ctx.restore()
    }
    return { paint, bottom: cover ? 0 : text.posY + (svgContentBounds(lines)?.y1 ?? 0) }
}

async function photo(ctx: Context, item: Photo, read: Parameters<CoverRenderer>[1], signal: AbortSignal) {
    const frame = imageFrame(item)
    if (!frame || !item.filename) return false
    const bytes = await read(item.filename)
    signal.throwIfAborted()
    if (!bytes) return false
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]))
    ctx.save()
    try {
        signal.throwIfAborted()
        const { origin, right, bottom, texture, mesh } = frame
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
        return true
    } finally { bitmap.close(); ctx.restore() }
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

type Page = Pick<Parameters<CoverRenderer>[0], 'doc' | 'source' | 'landscape'>
type Mark = { item: Exclude<SceneItem, Group>; dx: number; dy: number; argb: number | undefined }

// Match the editor's full writable sheet, including ink below the first
// screen. A library cover intentionally crops to a small, fixed rectangle.
function sheetHeight(items: Mark[], bottom = 0) {
    for (const { item, dy } of items) {
        if (item.kind === 'line') for (const p of item.points) bottom = Math.max(bottom, p.y + dy)
        if (item.kind === 'image') for (let i = 1; i < item.vertices.length; i += 4)
            bottom = Math.max(bottom, item.vertices[i]! + dy)
        if (item.kind === 'glyphRange') for (const r of item.rectangles) bottom = Math.max(bottom, r.y + r.h + dy)
    }
    return Math.ceil(Math.max(2954, bottom + 400))
}

export const renderCover: CoverRenderer = (page, read, signal, fits) => renderPage(page, read, signal, fits)

export async function printNotebookPage(ink: Uint8Array, read: Parameters<CoverRenderer>[1], signal: AbortSignal, template?: unknown[]) {
    const doc = RmDocument.parse(ink, { readOnly: true })
    if (hasUnresolvedLayer(doc)) throw Error('Unresolved layer')
    return renderPage({ doc, source: undefined }, read, signal, undefined, { template })
}

// tldraw saves its projected shapes as native strokes. Paint the resolved
// native tree once, in document order, including text-anchored placements.
function renderPage(page: Page, read: Parameters<CoverRenderer>[1], signal: AbortSignal,
    fits?: Parameters<CoverRenderer>[3]): Promise<Uint8Array | undefined>
function renderPage(page: Page, read: Parameters<CoverRenderer>[1], signal: AbortSignal,
    fits: undefined, print: { template: unknown[] | undefined }): Promise<PrintedSheet>
async function renderPage({ doc, source, landscape = false }: Page, read: Parameters<CoverRenderer>[1],
    signal: AbortSignal, fits?: Parameters<CoverRenderer>[3], print?: { template: unknown[] | undefined }):
    Promise<PrintedSheet | Uint8Array | undefined> {
    const pdf = new NotebookPdf()
    const close = () => pdf.close()
    const canvas = document.createElement('canvas')
    signal.addEventListener('abort', close, { once: true })
    try {
        signal.throwIfAborted()
        const text = await whileOpen(textLayout(doc, !print), signal)
        signal.throwIfAborted()
        const anchors = computeAnchorOffsets(doc)
        const colors = new Map<string, number | undefined>()
        const { pro } = notebookPaper(doc.blocks)
        for (const block of doc.blocks) {
            if ((block.type === 'sceneLineItem' || block.type === 'sceneGlyphItem') && block.extraValueData.length)
                colors.set(crdtIdKey(block.itemId), readViewerInkArgb(block.extraValueData, block.type === 'sceneGlyphItem' ? 10 : 8))
        }

        const tree = doc.tree()
        const seen = new Set<Group>()
        const items: Mark[] = []
        function visit(group: Group, depth = 0) {
            if (group.visible?.value === false) return
            if (depth > 128 || seen.has(group)) throw Error('Invalid preview group')
            seen.add(group)
            const { dx, dy } = anchors.get(crdtIdKey(group.nodeId)) ?? { dx: 0, dy: 0 }
            for (const [id, item] of group.children.entries()) {
                if (item.kind === 'group') { visit(item, depth + 1); continue }
                // Empty paths and eraser gestures have no visible shape
                // and must not extend the printed page.
                if (print && item.kind === 'line' && (!item.points.length || !penToBrush(item.tool))) continue
                items.push({ item, dx, dy, argb: colors.get(crdtIdKey(id)) })
            }
        }
        // Traversing a dense layer and the first brush pass each take
        // a frame on their own. Leave room for a click between them.
        async function pause() {
            await new Promise(resolve => setTimeout(resolve, 0))
            signal.throwIfAborted()
        }
        if (doc.blocks.length >= 512) await pause()
        visit(tree.root)
        if (fits && !await fits(items.flatMap(({ item }) =>
            item.kind === 'image' && item.filename && imageFrame(item) ? [item.filename] : []))) return
        const paper = source?.fileIndex != null
            ? await pdf.render(source.pdfId!, source.fileIndex, () => read('pdf'), signal, true) : undefined
        if (!print && !text && !items.length && (!paper || paper.blank)) return
        const w = paper ? paper.w * PDF_INK_PER_PT : notebookWidth(pro, !!print || landscape)
        const h = paper ? paper.h * PDF_INK_PER_PT : print ? sheetHeight(items, text?.bottom) : 0
        // Supersample fine handwriting, then cache only the card-sized PNG.
        const width = paper || landscape ? 384 : 288
        const height = paper ? 512 : landscape ? 288 : 384
        if (print && (!Number.isFinite(h) || h > 8192 || w * h > 16_000_000)) throw Error('Page too tall')
        canvas.width = print ? w : width * 2
        canvas.height = print ? h : height * 2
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
        if (print?.template) {
            const { templateImage } = await import('./branches/template-image')
            signal.throwIfAborted()
            const template = await whileOpen(templateImage(print.template, { pro, w, h }), signal)
            if (!template) throw Error('Cannot print template')
            const image = new Image()
            image.src = 'data:image/png;base64,' + template[2]
            await whileOpen(image.decode(), signal)
            ctx.save()
            ctx.globalAlpha = 0.9
            ctx.drawImage(image, -w / 2, 0, w, h)
            ctx.restore()
        }
        text?.paint(ctx)

        if (items.length >= 512) await pause()
        const strokes: NativeStroke[] = []
        const camera = { x, y: 0, scale, width: canvas.width, height: canvas.height }
        async function flush() {
            if (!strokes.length) return
            const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
            let start = performance.now()
            const passes = progressivePaperProInk(strokes, camera, pixels.data)
            while (!passes.next().done) {
                if (performance.now() - start < 8) continue
                await pause()
                start = performance.now()
            }
            ctx.putImageData(pixels, 0, 0)
            strokes.length = 0
        }
        for (const { item, dx, dy, argb } of items) {
            if (item.kind === 'line' && supportsPaperProInk(item.tool, item.color, argb)) {
                const line = dx || dy ? { ...item, points: item.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy })) } : item
                strokes.push({ line, ...argb !== undefined && { argb } })
                continue
            }
            await flush()
            ctx.save()
            ctx.translate(dx, dy)
            if (item.kind === 'image') {
                const painted = await whileOpen(photo(ctx, item, read, signal), signal)
                if (print && !painted) throw Error('Cannot print photo')
            }
            if (item.kind === 'line') legacyInk(ctx, item)
            if (item.kind === 'glyphRange') {
                const [r, g, b, a] = viewerGlyphColor(item.color, argb)
                ctx.globalCompositeOperation = 'darken'
                ctx.fillStyle = 'rgba(' + [r, g, b, a / 255].join(',') + ')'
                for (const rect of item.rectangles) if (rect.w > 0 && rect.h > 0) ctx.fillRect(rect.x, rect.y, rect.w, rect.h)
            }
            ctx.restore()
        }
        await flush()
        signal.throwIfAborted()
        if (print) {
            const { printSheet } = await import('./printed-pdf')
            const sheet = await printSheet(canvas, w / 2, h / 2)
            signal.throwIfAborted()
            return sheet
        }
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
        canvas.width = 0
    }
}
