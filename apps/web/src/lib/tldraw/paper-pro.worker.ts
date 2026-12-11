import { hasPaperProGrain, progressivePaperProInk, rasterizePaperProInk, retainPaperProInk, type NativeStroke, type NativeCamera, type NativeRasterRegion } from '@weft/rm-ink/paper-pro'
import { PenColor, type Line } from '@weft/rm-format'
import { clearOutsideViewport, createGlyphRaster } from './native-glyph-raster.mjs'
import type { NotesTextPaint, NotesFacePhase } from './native-notes-text'
import type { NativeNotesRaster } from './native-font-profile'

export type PackedStroke = { line: Omit<Line, 'points'>; points: Float64Array }
type Scene = { revision: number; foreground?: number; notes?: NotesTextPaint; order: { id: number; argb?: number }[]; insert: { id: number; stroke: PackedStroke }[] }
export type NotesCamera = NativeCamera & { facePhases?: Record<string, NotesFacePhase>; landscape?: boolean }
type RasterRequest = Scene | { id: number; camera: NotesCamera; skipEmpty?: boolean; retain?: { baseId?: number } }
export type InkRequest = RasterRequest | { primeNotesRaster: NativeNotesRaster }
type Entry = { line: Line; left: number; right: number; top: number; bottom: number }
let foreground: number | undefined
let notes: NotesTextPaint | undefined
let wasmUrl: string | undefined
let drawNativeText: ReturnType<typeof createGlyphRaster> | undefined
const fallbackFaces = new Map<string, Promise<string>>()
let fallbackSurface: OffscreenCanvas | undefined
let pending: Promise<void> = Promise.resolve()
let lines = new Map<number, Entry>()
let scene: (Entry & NativeStroke)[] = []
let inkRevision = 0
let noteBase: {id: number; inkRevision: number; viewKey: string} | undefined
let retainedInk: {revision: number; viewKey: string; paint: ReturnType<typeof retainPaperProInk>} | undefined

function unpack({ line, points: packed }: PackedStroke): Entry {
    const points = []
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    let pad = 32 + Math.abs(line.thicknessScale) * 20
    for (let i = 0; i < packed.length; i += 6) {
        const x = packed[i]!, y = packed[i + 1]!, width = packed[i + 4]!
        points.push({ x, y, speed: packed[i + 2]!, direction: packed[i + 3]!, width, pressure: packed[i + 5]! })
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
        pad = Math.max(pad, Math.abs(width) + 32)
    }
    return { line: { ...line, points }, left: left - pad, right: right + pad, top: top - pad, bottom: bottom + pad }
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
            const gray = Math.round(frame.data[to]! * (255 - coverage) / 255)
            frame.data.fill(gray, to, to + 3)
        }
    }
    return frame
}

// A Paper Pro paints a 1620 × 2160 logical sheet into a 1632 × 2154 framebuffer.
// A native landscape viewport has the extra twelve rows outside the active
// area. Use a bottom-aligned fit paint for the cold landscape cache seed.
function nativeNotesViewport(camera: NotesCamera) {
    const landscape = camera.landscape
    const fit = landscape ? {x:2160/2,y:1632-2160,scale:1} : {x:1620/2,y:0,scale:1}
    const clip = landscape ? {left:0,top:1632-1620,right:2154,bottom:1632} : undefined
    return { fit, clip, tileWidth: landscape ? 1080 : 810, tileHeight: landscape ? 810 : 1080 }
}

function glyphRaster(config: NativeNotesRaster) {
    if (!drawNativeText || wasmUrl !== config.wasmUrl) {
        wasmUrl = config.wasmUrl
        drawNativeText = createGlyphRaster({
            wasmUrl,
            fontUrl: (name: string) => config.fontBase + name + '.ttf',
        })
    }
    return drawNativeText
}

async function paintNotes(text: NotesTextPaint, camera: NotesCamera, retain?: { id: number; baseId?: number }) {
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
    const boxes = text.boxes.map(box => ({ x: baseX + box.x * scale, y: baseY + box.y * scale, size: box.size * scale }))
    const captured = camera.facePhases
    const activeFaces = captured && new Set(text.glyphs.map(glyph => glyph.font))
    const phases = captured && Object.fromEntries(
        Object.entries(captured).filter(([font]) => activeFaces?.has(font)),
    )
    const raster = await rasterizer({
        rows, fitRows, boxes, textOrigin, camera, w: width, h: height, scale, retain,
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

function presentOnSheet(pixels: Uint8ClampedArray) {
    // White is the neutral backing on an eligible blank sheet.
    const rgba = new Uint32Array(pixels.buffer)
    if (foreground === undefined) {
        for (let i = 0; i < rgba.length; i++) if (rgba[i] === 0xffffffff) rgba[i] = 0
    } else {
        // Black on white stores inverse coverage in each channel. Keep that
        // coverage as alpha so the SDK can paint the text underneath it.
        const r = foreground >>> 16, g = (foreground >>> 8) & 255, b = foreground & 255
        for (let i = 0; i < pixels.length; i += 4) {
            const alpha = 255 - pixels[i]!
            pixels[i] = r
            pixels[i + 1] = g
            pixels[i + 2] = b
            pixels[i + 3] = alpha
        }
    }
}

// Keep complete page-space coverage while the exact viewport is being refined.
// Bound both the longest texture edge and total bytes, including unusually tall pages.
async function postOverview(revision: number) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const stroke of scene) {
        left = Math.min(left, stroke.left)
        top = Math.min(top, stroke.top)
        right = Math.max(right, stroke.right)
        bottom = Math.max(bottom, stroke.bottom)
    }
    const w = right - left, h = bottom - top
    if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return
    const scale = Math.min(1, 4094 / Math.max(w, h), Math.sqrt(2_000_000 / (w * h)))
    const x = -Math.floor(left * scale), y = -Math.floor(top * scale)
    const camera = {width: Math.ceil(right * scale) + x, height: Math.ceil(bottom * scale) + y, scale, x, y}
    const source = scene
    const image = new ImageData(camera.width, camera.height)
    image.data.fill(255)
    const passes = progressivePaperProInk(source, camera, image.data)
    let deadline = performance.now() + 8
    let pass = passes.next()
    while (!pass.done) {
        if (performance.now() >= deadline) {
            await new Promise(resolve => setTimeout(resolve, 0))
            if (source !== scene) return
            deadline = performance.now() + 8
        }
        pass = passes.next()
    }
    presentOnSheet(image.data)
    const bitmap = await createImageBitmap(image, { premultiplyAlpha: 'premultiply' })
    if (source !== scene) bitmap.close()
    else self.postMessage({ overview: revision, camera, bitmap, hasGrain: source.some(s => hasPaperProGrain(s.line.tool)) }, { transfer: [bitmap] })
}

let overviewRevision: number | undefined

async function onInkRequest(data: RasterRequest) {
    if ('order' in data) {
        overviewRevision = data.order.length && !data.notes ? data.revision : undefined
        foreground = data.foreground
        notes = data.notes
        for (const { id, stroke } of data.insert) lines.set(id, unpack(stroke))
        const retained = new Map<number, Entry>()
        const next = data.order.map<Entry & NativeStroke>(({ id, argb }) => {
            const entry = lines.get(id)!
            retained.set(id, entry)
            return foreground === undefined ? { ...entry, argb } :
                { ...entry, line: { ...entry.line, color: PenColor.BLACK } }
        })
        if (next.length !== scene.length ||
            next.some((entry, i) => entry.line !== scene[i]?.line || entry.argb !== scene[i]?.argb)) inkRevision++
        scene = next
        lines = retained
        return
    }
    const { camera, id } = data
    const visible = scene.filter(s => s.right * camera.scale + camera.x >= -4 &&
        s.left * camera.scale + camera.x <= camera.width + 4 && s.bottom * camera.scale + camera.y >= -4 &&
        s.top * camera.scale + camera.y <= camera.height + 4)
    try {
        const started = performance.now()
        const hasGrain = !!(data.skipEmpty && visible.some(s => hasPaperProGrain(s.line.tool)))
        if (notes) {
            const clip = nativeNotesViewport(camera).clip
            const viewKey = JSON.stringify([camera, clip])
            const retain = data.retain && !notes.browserGlyphs.length ? {
                id,
                baseId: noteBase && noteBase.inkRevision === inkRevision &&
                    noteBase.viewKey === viewKey && noteBase.id === data.retain.baseId ? noteBase.id : undefined,
            } : undefined
            const {frame, region, baseId, init, faceDelta} = await paintNotes(notes, camera, retain)
            const textDone = performance.now()
            const inkStarted = performance.now()
            noteBase = retain ? {id, inkRevision, viewKey} : undefined
            if (frame) {
                if (data.retain) {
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
        presentOnSheet(pixels)
        // Live zoom tiles need the complete painted region, including solid
        // strokes over grain. Derive it from the final alpha after compositing.
        let inkBounds: NativeRasterRegion | undefined
        if (hasGrain) {
            let left = camera.width, right = 0, top = camera.height, bottom = 0
            const rgba = new Uint32Array(pixels.buffer)
            for (let y = 0; y < camera.height; y++) {
                const row = y * camera.width
                let x = 0, last = camera.width - 1
                while (x <= last && !(rgba[row + x]! >>> 24)) x++
                if (x > last) continue
                while (!(rgba[row + last]! >>> 24)) last--
                left = Math.min(left, x)
                right = Math.max(right, last + 1)
                top = Math.min(top, y)
                bottom = y + 1
            }
            if (right > left) inkBounds = { left, right, top, bottom }
        }
        self.postMessage({ id, pixels, inkBounds, hasGrain: !!inkBounds }, { transfer: [pixels.buffer] })
    } catch (error) {
        self.postMessage({ id, error: String(error) })
    } finally {
        if (overviewRevision !== undefined) {
            const revision = overviewRevision
            overviewRevision = undefined
            void postOverview(revision).catch(error => {
                // Overview failure must leave the ordered detail queue usable.
                console.warn('Could not prepare ink overview', error)
            })
        }
    }
}

self.onmessage = ({ data }: MessageEvent<InkRequest>) => {
    if ('primeNotesRaster' in data) {
        // The actual paint request reports initialization errors through the
        // ordinary fallback. Priming must never publish an empty frame.
        void glyphRaster(data.primeNotesRaster).prime().catch(() => {})
        return
    }
    pending = pending.then(() => onInkRequest(data))
}
