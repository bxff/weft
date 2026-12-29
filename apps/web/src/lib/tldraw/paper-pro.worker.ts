import { paperViewport, type InkPaper, type InkHighlight } from './pdf-ink'
import { inkBitmapWriter, presentOnSheet } from './ink-bitmap'
import { paintReturnedInk, returnSurface } from './return-ink'
import { sameSnapshot, hasPaperProGrain, rasterizePaperProInk, retainPaperProInk, type NativeStroke, type NativeCamera, type NativeRasterRegion } from '@weft/rm-ink/paper-pro'
import { Pen, PenColor, type Line } from '@weft/rm-format'
import { PAPER_PRO_SCREEN_WIDTH } from '@weft/rm-ink/sheet'
import { clearOutsideViewport, createGlyphRaster } from './native-glyph-raster.mjs'
import type { InkBand } from './ink-band.worker'
import type { NotesTextPaint, NotesFacePhase } from './native-notes-text'
import type { NativeNotesRaster } from './native-font-profile'

export type PackedStroke = { line: Omit<Line, 'points'>; points: Float64Array }
type Scene = { revision: number; highlights?: InkHighlight[]; foreground?: number; notes?: NotesTextPaint; order: (Omit<NativeStroke, 'line'> & { id: number })[]; insert: { id: number; stroke: PackedStroke }[] }
export type NotesCamera = NativeCamera & { facePhases?: Record<string, NotesFacePhase> }
type RasterRequest = Scene | { id: number; camera: NotesCamera; paperText?: ImageBitmap; skipEmpty?: boolean; liveInk?: boolean; retain?: { baseId?: number } }
export type InkRequest = RasterRequest | { primeNotesRaster: NativeNotesRaster } | { paper: InkPaper }
let paper: InkPaper | undefined
let highlights: InkHighlight[] = []
type Entry = { line: Line; left: number; right: number; top: number; bottom: number; outline?: { width: number; pad: number } }
let foreground: number | undefined
let notes: NotesTextPaint | undefined
let wasmUrl: string | undefined
let drawNativeText: ReturnType<typeof createGlyphRaster> | undefined
const fallbackFaces = new Map<string, Promise<string>>()
let fallbackSurface: OffscreenCanvas | undefined
let pending: Promise<void> = Promise.resolve()
let lines = new Map<number, Entry>()
type SceneStroke = Entry & NativeStroke & {id: number}
let scene: SceneStroke[] = []
let inkRevision = 0
let noteBase: {id: number; inkRevision: number; viewKey: string} | undefined
let retainedInk: {revision: number; viewKey: string; paint: ReturnType<typeof retainPaperProInk>} | undefined

function unpack({ line, points: packed }: PackedStroke): Entry {
    const points = []
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    let maxWidth = 0
    for (let i = 0; i < packed.length; i += 6) {
        const x = packed[i]!, y = packed[i + 1]!, width = packed[i + 4]!
        points.push({ x, y, speed: packed[i + 2]!, direction: packed[i + 3]!, width, pressure: packed[i + 5]! })
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
        maxWidth = Math.max(maxWidth, Math.abs(width))
    }
    const pad = 32 + Math.max(Math.abs(line.thicknessScale) * 20, maxWidth)
    const outline = line.tool === Pen.ERASER_AREA || line.tool === Pen.ZOOM || line.tool === Pen.SELECTION
    return {
        line: { ...line, points }, left: left - pad, right: right + pad, top: top - pad, bottom: bottom + pad,
        ...(outline && { outline: { width: maxWidth, pad } }),
    }
}

function browserFace(directory: string, name: string): Promise<string> {
    const key = directory + name
    const cached = fallbackFaces.get(key)
    if (cached) return cached
    const family = 'WeftNotes' + fallbackFaces.size
    const face = new FontFace(family, 'url("' + directory + name + '.ttf")')
    const loaded = face.load().then(loadedFace => {
        const scope = self as unknown as { fonts: FontFaceSet }
        scope.fonts.add(loadedFace)
        return family
    })
    fallbackFaces.set(key, loaded)
    return loaded
}

async function drawBrowserGlyphs(frame: ImageData, text: NotesTextPaint, x: number, y: number, scale: number) {
    if (!text.browserGlyphs.length) return frame
    const { width, height } = frame
    const faceNames = [...new Set(text.browserGlyphs.flatMap(glyph => 'font' in glyph ? [glyph.font] : []))]
    const faces = new Map(await Promise.all(faceNames.map(async font =>
        [font, await browserFace(text.raster.fontBase, font)] as const)))
    fallbackSurface ??= new OffscreenCanvas(1, 1)
    const context = fallbackSurface.getContext('2d', { willReadFrequently: true })!
    context.resetTransform()
    const runs = text.browserGlyphs.map(glyph => ({
        x: x + glyph.x * scale, y: y + glyph.y * scale, glyph,
        font: 'font' in glyph ? glyph.em * scale + 'px ' + faces.get(glyph.font) + ', sans-serif' : '',
    }))
    let left = width, top = height, right = 0, bottom = 0
    for (const run of runs) {
        if (!run.font || !('ch' in run.glyph)) {
            // Mixed-script outlines already have their shaping and can
            // overhang the font box. Keep the full viewport for those paths.
            left = top = 0
            right = width
            bottom = height
            break
        }
        context.font = run.font
        const bounds = context.measureText(run.glyph.ch)
        left = Math.min(left, Math.floor(run.x - bounds.actualBoundingBoxLeft) - 2)
        right = Math.max(right, Math.ceil(run.x + bounds.actualBoundingBoxRight) + 2)
        top = Math.min(top, Math.floor(run.y - bounds.actualBoundingBoxAscent) - 2)
        bottom = Math.max(bottom, Math.ceil(run.y + bounds.actualBoundingBoxDescent) + 2)
    }
    left = Math.max(0, left)
    top = Math.max(0, top)
    right = Math.min(width, right)
    bottom = Math.min(height, bottom)
    if (left >= right || top >= bottom) return frame
    const tileWidth = right - left
    const tileHeight = bottom - top
    if (fallbackSurface.width !== tileWidth) fallbackSurface.width = tileWidth
    if (fallbackSurface.height !== tileHeight) fallbackSurface.height = tileHeight
    context.resetTransform()
    context.clearRect(0, 0, tileWidth, tileHeight)
    context.fillStyle = '#000'
    for (const run of runs) {
        const { glyph } = run
        const px = run.x - left
        const py = run.y - top
        if ('path' in glyph) {
            context.setTransform(scale, 0, 0, scale, px, py)
            context.fill(new Path2D(glyph.path))
            context.resetTransform()
        } else {
            context.font = run.font
            context.fillText(glyph.ch, px, py)
        }
    }
    const overlay = context.getImageData(0, 0, tileWidth, tileHeight).data
    for (let row = 0; row < tileHeight; row++) {
        let to = ((top + row) * width + left) * 4
        const end = (row + 1) * tileWidth * 4
        for (let from = row * tileWidth * 4 + 3; from < end; from += 4, to += 4) {
            const coverage = overlay[from]!
            if (!coverage) continue
            if (paper) {
                for (let c = to; c < to + 3; c++)
                    frame.data[c] = Math.round(frame.data[c]! * (255 - coverage) / 255)
            } else frame.data.fill(Math.round(frame.data[to]! * (255 - coverage) / 255), to, to + 3)
        }
    }
    return frame
}

// The fit pass seeds the glyph cache. Its translation is independent of
// the active framebuffer used for final presentation.
function nativeNotesViewport(camera: NotesCamera) {
    const landscape = camera.landscape
    const fit = landscape ? {x:2160/2,y:1632-2160,scale:1} : {x:1620/2,y:0,scale:1}
    const clip = landscape && camera.width === 2154 && camera.height === 1632
        ? {left:0,top:0,right:camera.width,bottom:PAPER_PRO_SCREEN_WIDTH} : undefined
    return { fit, clip, tileWidth: landscape ? 1080 : 810, tileHeight: landscape ? 810 : 1080 }
}

function glyphRaster(config: NativeNotesRaster) {
    if (!drawNativeText || wasmUrl !== config.wasmUrl) {
        wasmUrl = config.wasmUrl
        drawNativeText = createGlyphRaster({
            wasmUrl,
            weights: config.weights,
            fontUrl: (name: string) => config.fontBase + name + '.ttf',
        })
    }
    return drawNativeText
}

async function paintNotes(text: NotesTextPaint, camera: NotesCamera, retain?: { id: number; baseId?: number }, backing?: ImageData) {
    const { textOrigin } = text
    const rasterizer = glyphRaster(text.raster)
    const { scale } = camera
    const { width, height } = camera
    const { x: textX, y: textY } = textOrigin
    const viewport = nativeNotesViewport(camera)
    const {fit, tileWidth, tileHeight} = viewport
    const baseX = camera.x + textX * scale
    const baseY = camera.y + textY * scale
    const rows = text.glyphs.map(({ x, y, ...glyph }) => ({
        ...glyph, x: baseX + x * scale, y: baseY + y * scale,
        glyphX: Math.round(x * 64) / 64, glyphY: Math.round(y * 64) / 64,
    }))
    const fitRows = text.glyphs.map(({ x, y, ...glyph }) => {
        const fitX = (textX + x) * fit.scale
        const fitY = (textY + y) * fit.scale
        return { ...glyph, x: fit.x + fitX, y: fit.y + fitY, tileX: Math.floor(fitX / tileWidth), tileY: Math.floor(fitY / tileHeight) }
    }).sort((a, b) => a.tileY - b.tileY || a.tileX - b.tileX || Number(a.marker) - Number(b.marker))
    const boxes = text.boxes.map(box => ({
        x: baseX + box.x * scale, y: baseY + box.y * scale, size: box.size * scale,
        scriptBox: box.scriptBox, checked: box.checked, height: box.height === undefined ? undefined : box.height * scale,
    }))
    const captured = camera.facePhases
    const activeFaces = captured && new Set(text.glyphs.map(glyph => glyph.font))
    const phases = captured && Object.fromEntries(
        Object.entries(captured).filter(([font]) => activeFaces?.has(font)),
    )
    const raster = await rasterizer({
        rows, fitRows, boxes, missingGlyphs: text.raster.missingGlyphs, textOrigin, camera, w: width, h: height, scale, retain, backing,
        measuredGlyphPhases: phases ?? {},
    })
    if (raster.frame && text.browserGlyphs.length) await drawBrowserGlyphs(raster.frame, text, baseX, baseY, scale)
    return raster
}

function clipNotes(frame: ImageData, clip: NativeRasterRegion | undefined, region: NativeRasterRegion | null) {
    if (!clip || !region) {
        clearOutsideViewport(frame, clip)
        return
    }
    const left = Math.max(0, clip.left - region.left)
    const top = Math.max(0, clip.top - region.top)
    const right = Math.min(frame.width, clip.right - region.left)
    const bottom = Math.min(frame.height, clip.bottom - region.top)
    if (left >= right || top >= bottom) frame.data.fill(255)
    else clearOutsideViewport(frame, {left,top,right,bottom})
}

function postNotes(id: number, pixels: Uint8ClampedArray, hasGrain: boolean, started: number,
    timing?: {initMs: number; textMs: number; inkMs: number; faceDelta: Record<string, number>}) {
    self.postMessage({ id, pixels, notes: true, hasGrain, paintMs: performance.now() - started,
        workerAt: performance.timeOrigin + started, timing }, { transfer: [pixels.buffer] })
}

// Bounds are in page coordinates. Changing the budget changes the extent we
// prepaint, never the scale used to generate stroke edges or Pencil grain.
let pageBounds: NativeRasterRegion
let hasOutlines = false

// The three saved dashed outlines unscale the feathered nib. At low zoom
// its radius in screen pixels can exceed the packed page-space padding.
// Use the same extent for pan coverage, viewport culling and worker bands.
function atViewScale(s: SceneStroke, scale: number): SceneStroke {
    if (!s.outline) return s
    // visitSolidTriangles adds a 0.75 px feather to the diameter before
    // dividing out the scale. Leave one extra pixel for rounding.
    const radius = (s.outline.width / 4 + 0.75 / scale) / 2
    const extra = (radius + 1) / scale - s.outline.pad
    if (extra <= 0) return s
    return { ...s, left: s.left - extra, right: s.right + extra, top: s.top - extra, bottom: s.bottom + extra }
}

function boundsOf(strokes: Entry[]) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const s of strokes) {
        left = Math.min(left, s.left)
        top = Math.min(top, s.top)
        right = Math.max(right, s.right)
        bottom = Math.max(bottom, s.bottom)
    }
    return {left, top, right, bottom}
}

const bands: {worker: Worker; ids: Set<number>}[] = []
const writeBitmap = inkBitmapWriter()
let parallelInk = true
let inkSurface: OffscreenCanvas | undefined
async function paintInkBitmap(strokes: SceneStroke[], camera: NotesCamera) {
    const {width, height, scale} = camera
    const count = Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 2), Math.ceil(height / 256))
    const single = () => writeBitmap(strokes, camera, foreground)
    // A culled child may still replace its parent's eraser snapshot in a
    // neighbouring tile. Keep the complete sequence for the rasterizer.
    if (strokes.length < 160 || count < 2 || !parallelInk || typeof Worker === 'undefined' ||
        strokes.some(s => s.layerBounds)) return single()
    const surface = inkSurface ??= new OffscreenCanvas(width,height)
    if (surface.width !== width) surface.width = width
    if (surface.height !== height) surface.height = height
    const ctx = surface.getContext('2d')
    if (!ctx) return single()
    const outcomes = await Promise.allSettled(Array.from({length:count}, async (_, i) => {
        const top = Math.floor(i * height / count), bottom = Math.floor((i + 1) * height / count)
        const part = strokes.filter(s => s.bottom * scale + camera.y >= top && s.top * scale + camera.y <= bottom)
        if (!part.length) return
        const band = bands[i] ??= {
            worker:new Worker(new URL('./ink-band.worker.ts', import.meta.url), {type:'module'}), ids:new Set(),
        }
        const {worker} = band
        const order = part.map(s => s.id)
        const insert: InkBand['insert'] = part.filter(s => !band.ids.has(s.id)).map(s => [s.id,{line:s.line,argb:s.argb,layer:s.layer,layerBounds:s.layerBounds}])
        band.ids = new Set(order)
        return new Promise<void>((resolve, reject) => {
            worker.onmessage = ({data}: MessageEvent<ImageBitmap | null>) => {
                if (!data) { reject(new Error('Ink band unavailable')); return }
                try {
                    ctx.drawImage(data,0,top)
                    resolve()
                } catch (error) {
                    reject(error)
                } finally {
                    data.close()
                }
            }
            worker.onerror = event => {
                worker.terminate()
                delete bands[i]
                reject(event)
            }
            worker.postMessage({order, insert, foreground, camera:{...camera, height:bottom-top, y:camera.y-top}} satisfies InkBand)
        })
    }))
    if (outcomes.some(result => result.status === 'rejected')) {
        parallelInk = false
        for (const band of bands) band?.worker.terminate()
        bands.length = 0
        return single()
    }
    return surface.transferToImageBitmap()
}

async function paintLiveInk(id: number, view: NotesCamera, scene: SceneStroke[]) {
    const sceneBounds = hasOutlines ? boundsOf(scene) : pageBounds
    const {scale} = view
    let coverage = {
        left: -view.x, right: view.width - view.x,
        top: -view.y, bottom: view.height - view.y,
    }
    const intersects = (s: Entry) => s.left * scale < coverage.right && s.right * scale > coverage.left &&
        s.top * scale < coverage.bottom && s.bottom * scale > coverage.top
    const fullWidth = (sceneBounds.right - sceneBounds.left) * scale
    const fullHeight = (sceneBounds.bottom - sceneBounds.top) * scale
    // A compact page can keep every stroke sharp during a pan at this scale.
    // Only extend a nonempty viewport, so an empty arrival stays cheap.
    if (scene.length <= 128 && fullWidth * fullHeight <= 2_000_000 && Math.max(fullWidth, fullHeight) <= 4094 &&
        scene.some(intersects)) {
        coverage = {left:Math.floor(sceneBounds.left * scale), top:Math.floor(sceneBounds.top * scale),
            right:Math.ceil(sceneBounds.right * scale), bottom:Math.ceil(sceneBounds.bottom * scale)}
    }
    const strokes = scene.filter(intersects)
    if (!strokes.length) {
        self.postMessage({id, empty:true, coverage, sceneBounds})
        return
    }
    const bounds = boundsOf(strokes)
    const x = -Math.max(coverage.left, Math.floor(bounds.left * scale))
    const y = -Math.max(coverage.top, Math.floor(bounds.top * scale))
    const width = Math.min(coverage.right, Math.ceil(bounds.right * scale)) + x
    const height = Math.min(coverage.bottom, Math.ceil(bounds.bottom * scale)) + y
    const camera = {...view, x, y, width, height}
    const bitmap = await paintInkBitmap(scene.some(s => s.layerBounds) ? scene : strokes,camera)
    self.postMessage({id,bitmap,camera,coverage,sceneBounds},{transfer:[bitmap]})
}

async function onInkRequest(data: RasterRequest) {
    if ('order' in data) {
        highlights = data.highlights ?? []
        foreground = data.foreground
        notes = data.notes
        for (const { id, stroke } of data.insert) lines.set(id, unpack(stroke))
        const retained = new Map<number, Entry>()
        const next = data.order.map<SceneStroke>(({ id, argb, layer, layerBounds }) => {
            const entry = lines.get(id)!
            retained.set(id, entry)
            return foreground === undefined ? { ...entry, id, argb, layer, layerBounds } :
                { ...entry, id, layer, layerBounds, line: { ...entry.line, color: PenColor.BLACK } }
        })
        if (next.length !== scene.length ||
            next.some((entry, i) => entry.line !== scene[i]?.line || entry.argb !== scene[i]?.argb || !sameSnapshot(entry, scene[i]!))) inkRevision++
        for (const band of bands) band?.ids.clear()
        scene = next
        hasOutlines = next.some(s => s.outline)
        pageBounds = boundsOf(next)
        lines = retained
        return
    }
    const { camera, id } = data
    try {
        if (paper) {
            const started = performance.now()
            const surface = paperViewport(paper, camera, data.paperText)
            if (notes) await paintNotes(notes, camera, undefined, surface.frame)
            const pixels = surface.compose(scene, highlights)
            self.postMessage({ id, pixels, notes: !!notes || !!data.paperText, paintMs: performance.now() - started,
                workerAt: performance.timeOrigin + started }, { transfer: [pixels.buffer] })
            return
        }
        const projected = hasOutlines ? scene.map(s => atViewScale(s, camera.scale)) : scene
        if (data.liveInk && !notes) {
            noteBase = undefined
            retainedInk = undefined
            await paintLiveInk(id, camera, projected)
            return
        }
        const visible = projected.some(s => s.layerBounds) ? projected : projected.filter(s => s.right * camera.scale + camera.x >= -4 &&
            s.left * camera.scale + camera.x <= camera.width + 4 && s.bottom * camera.scale + camera.y >= -4 &&
            s.top * camera.scale + camera.y <= camera.height + 4)
        const started = performance.now()
        const hasGrain = !!(data.skipEmpty && visible.some(s => hasPaperProGrain(s.line.tool)))
        if (notes) {
            const clip = nativeNotesViewport(camera).clip
            const viewKey = JSON.stringify([camera, clip])
            const repaint = visible.length ? returnSurface(notes.repaint, camera) : undefined
            const retain = !repaint && data.retain && !notes.browserGlyphs.length ? {
                id,
                baseId: noteBase && noteBase.inkRevision === inkRevision &&
                    noteBase.viewKey === viewKey && noteBase.id === data.retain.baseId ? noteBase.id : undefined,
            } : undefined
            const {frame, region, baseId, init, faceDelta} = await paintNotes(notes, camera, retain)
            const textDone = performance.now()
            const inkStarted = performance.now()
            noteBase = retain ? {id, inkRevision, viewKey} : undefined
            if (frame) {
                if (repaint) {
                    retainedInk = undefined
                    paintReturnedInk(visible, camera, frame.data, repaint)
                } else if (data.retain) {
                    if (!retainedInk || retainedInk.revision !== inkRevision || retainedInk.viewKey !== viewKey) {
                        retainedInk = {revision: inkRevision, viewKey, paint: retainPaperProInk(visible, camera)}
                    }
                    retainedInk.paint(frame.data, region ?? undefined)
                } else {
                    retainedInk = undefined
                    rasterizePaperProInk(visible, camera, frame.data, region ?? undefined)
                }
                clipNotes(frame, clip, region)
            }
            if (baseId !== undefined) {
                const pixels = frame?.data
                self.postMessage({
                    id, baseId, region, pixels, hasGrain,
                    notes: true, paintMs: performance.now() - started, workerAt: performance.timeOrigin + started,
                }, { transfer: pixels ? [pixels.buffer] : [] })
            } else if (frame) postNotes(id, frame.data, hasGrain, started, {
                initMs: init, textMs: textDone - started, inkMs: performance.now() - inkStarted, faceDelta,
            })
            return
        }
        noteBase = undefined
        retainedInk = undefined
        if (data.skipEmpty && !visible.length) {
            self.postMessage({ id, empty: true })
            return
        }
        const pixels = rasterizePaperProInk(visible, camera)
        presentOnSheet(pixels,foreground)
        self.postMessage({ id, pixels, hasGrain }, { transfer: [pixels.buffer] })
    } catch (error) {
        self.postMessage({ id, error: String(error) })
    }
}

self.onmessage = ({ data }: MessageEvent<InkRequest>) => {
    if ('paper' in data) {
        paper?.bitmap.close()
        paper = data.paper
        return
    }
    if ('primeNotesRaster' in data) {
        // The actual paint request reports initialization errors through the
        // ordinary fallback. Priming must never publish an empty frame.
        void glyphRaster(data.primeNotesRaster).prime().catch(() => {})
        return
    }
    pending = pending.then(() => onInkRequest(data))
}
