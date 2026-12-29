import { isSavedOverlay, supportsSavedOverlay } from './edit-overlay'
import { paperProTileBounds, projectTileBounds } from './stroke-bounds'
import { strokeCos, strokeSin } from './stroke-angle'
import { PaperProPen, Pen, type Line } from '@weft/rm-format'
import { PAPER_PRO_PERMUTATION } from './permutation'
import { viewerInkColor } from './viewer-colors'
import {
    beginPaperProLayer, eraserStrokeSpans, restoreLayer, snapshotEntries, supportsSavedEraser, type InkState,
} from './eraser-stroke'
import { paintReferenceStroke, type NativeCamera, type NativeStroke } from './rasterize'

type Writer = {
    memory: WebAssembly.Memory
    heap(): number
    permutation(): number
    prepare_paper(): void
    present(pixels: number, count: number, tinted: number, rgb: number): void
    paint(
        pixels: number,
        width: number,
        height: number,
        x: number,
        y: number,
        scale: number,
        brush: number,
        points: number,
        count: number,
        startingLength: number,
        color: number,
        precise: number,
        left: number,
        top: number,
        right: number,
        bottom: number,
        transparent: number,
        storedAlpha: number,
        opacity: number,
        anchorX: number,
        anchorY: number,
        landscape: number,
    ): void
}

// All three paper frequencies must stay within the exact float32 integer range.
function paperInRange({ width, height, x, y, scale }: NativeCamera, anchor?: NativeStroke['line']['grainOrigin']) {
    const ox = x + (anchor?.dx ?? 0) * scale
    const oy = y + (anchor?.dy ?? 0) * scale
    return Math.max(Math.abs(ox) + width, Math.abs(oy) + height) * 7 < 2 ** 24
}

function brushFor({ tool, grainOrigin }: NativeStroke['line'], camera: NativeCamera) {
    if (grainOrigin && !paperInRange(camera, grainOrigin)) return -1
    switch (tool) {
        case PaperProPen.MECHANICAL_PENCIL_2:
        case PaperProPen.PENCIL_2:
            return 0
        case Pen.MARKER_2:
            return 1
        case Pen.PAINTBRUSH_2:
            return 3
        case PaperProPen.BALLPOINT_2:
            return 4
        case Pen.FINELINER_1:
        case Pen.FINELINER_2:
        case Pen.SOLID_PEN:
        case Pen.RESERVED_PEN:
        case Pen.CALLIGRAPHY:
            return 2
        default:
            return -1
    }
}

function pack(line: Line) {
    const points = new Float64Array(line.points.length * 6)
    let left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity
    let distance = Math.abs(line.startingLength),
        maxWidth = 0,
        previous
    let valid = Number.isFinite(line.thicknessScale)
    let i = 0
    for (const p of line.points) {
        valid &&= Number.isFinite(p.width) && Number.isFinite(p.pressure) && Number.isFinite(p.speed)
        maxWidth = Math.max(maxWidth, Math.abs(p.width))
        if (previous) distance += Math.abs(p.x - previous.x) + Math.abs(p.y - previous.y)
        previous = p
        points[i++] = p.x
        points[i++] = p.y
        points[i++] = p.speed
        points[i++] = p.direction
        points[i++] = p.width
        points[i++] = p.pressure
        left = Math.min(left, p.x)
        right = Math.max(right, p.x)
        top = Math.min(top, p.y)
        bottom = Math.max(bottom, p.y)
    }
    const extent = { left, right, top, bottom, pad: maxWidth / 8 + 1 }
    const box = paperProTileBounds(line, extent)
    const magnitude = Math.max(Math.abs(box.left), Math.abs(box.right), Math.abs(box.top), Math.abs(box.bottom), maxWidth)
    return { points, ...box, magnitude, distance, valid, extent }
}

// The returned view is valid until the next paint by this worker. The display
// writer consumes it synchronously before reusing the WebAssembly memory.
export function compiledInk(module: WebAssembly.Module) {
    const w = new WebAssembly.Instance(module, { env: { atan2: Math.atan2, cos: strokeCos, sin: strokeSin } })
        .exports as unknown as Writer
    new Uint8Array(w.memory.buffer, w.permutation(), 512).set(PAPER_PRO_PERMUTATION)
    w.prepare_paper()
    const start = Math.ceil(w.heap() / 8) * 8
    const packed = new WeakMap<Line, ReturnType<typeof pack>>()
    return (
        strokes: readonly NativeStroke[],
        camera: NativeCamera,
        sheet?: { foreground?: number | undefined },
    ): Uint8ClampedArray<ArrayBuffer> | undefined => {
        const { width, height, x, y, scale } = camera
        const landscape = Number(camera.landscape === true)
        if (
            !Number.isInteger(width) ||
            !Number.isInteger(height) ||
            width <= 0 ||
            height <= 0 ||
            width * height > 16_777_216 ||
            !Number.isFinite(scale) ||
            scale <= 0
        )
            return
        if (camera.rasterScale !== undefined && camera.rasterScale !== scale) return
        if (!Number.isInteger(x) || !Number.isInteger(y) || !paperInRange(camera)) return
        let needsAlpha = false
        let largest = 0
        let mixed = false
        for (const { line, argb } of strokes) {
            if (isSavedOverlay(line.tool)) {
                if (!supportsSavedOverlay(line, argb)) return
                mixed = true
                continue
            }
            if (line.tool === Pen.ERASER) {
                if (!supportsSavedEraser(line, argb)) return
                mixed = true
                continue
            }
            const brush = brushFor(line, camera)
            needsAlpha ||= viewerInkColor(line.tool, line.color, argb)[3] !== 255
            if (brush < 0) {
                mixed = true
                continue
            }
            let e = packed.get(line)
            if (!e) {
                e = pack(line)
                packed.set(line, e)
            }
            if (!e.valid || !(e.magnitude * scale < 2 ** 22) || !(e.distance * Math.max(scale, 1) < 2 ** 28)) return
            largest = Math.max(largest, line.points.length)
        }
        const alphaStart = start + width * height * 4
        const pointStart = Math.ceil((alphaStart + (needsAlpha ? width * height : 0)) / 8) * 8
        const more = pointStart + largest * 48 - w.memory.buffer.byteLength
        if (more > 0) w.memory.grow(Math.ceil(more / 65536))
        const pixels = new Uint8ClampedArray(w.memory.buffer, start, width * height * 4)
        const alpha = needsAlpha ? new Uint8Array(w.memory.buffer, alphaStart, width * height).fill(255) : undefined
        const transparent = !!sheet && sheet.foreground === undefined && !mixed
        pixels.fill(transparent ? 0 : 255)
        const scratch = new Float64Array(w.memory.buffer, pointStart, largest * 6)
        const state: InkState = { alpha }
        const entries = snapshotEntries(strokes)
        for (let index = 0; index < strokes.length; index++) {
            const stroke = strokes[index]!
            const { line, argb } = stroke
            if (entries?.has(index))
                beginPaperProLayer(stroke.layer, pixels, state, camera, stroke.layerBounds)
            if (line.points.length < 2) continue
            if (line.tool === Pen.ERASER) {
                restoreLayer(eraserStrokeSpans(line, camera), width, pixels, state.saved!, alpha)
                continue
            }
            const brush = brushFor(line, camera)
            if (brush < 0) {
                paintReferenceStroke(argb === undefined ? { line } : { line, argb }, camera, pixels, alpha)
                continue
            }
            const entry = packed.get(line)!
            const { points } = entry
            const e = entry.extent
            if (
                (e.right + e.pad) * scale + x < -2 ||
                (e.left - e.pad) * scale + x > width + 2 ||
                (e.bottom + e.pad) * scale + y < -2 ||
                (e.top - e.pad) * scale + y > height + 2
            )
                continue
            const { left, top, right, bottom } = projectTileBounds(entry, camera)
            scratch.set(points)
            const [red, green, blue, opacity] = viewerInkColor(line.tool, line.color, argb)
            const multiply = brush === 1 || brush === 3 ? 255 : opacity
            const r = Math.trunc((red * multiply) / 255),
                g = Math.trunc((green * multiply) / 255),
                b = Math.trunc((blue * multiply) / 255)
            w.paint(
                start,
                width,
                height,
                x,
                y,
                scale,
                brush,
                pointStart,
                points.length / 6,
                line.startingLength,
                r | (g << 8) | (b << 16) | 0xff000000,
                Number(camera.rasterScale !== undefined),
                left,
                top,
                right,
                bottom,
                Number(transparent),
                alpha ? alphaStart : 0,
                opacity,
                (line.grainOrigin?.dx ?? 0) * scale,
                (line.grainOrigin?.dy ?? 0) * scale,
                landscape,
            )
        }
        if (sheet && !transparent)
            w.present(start, width * height, Number(sheet.foreground !== undefined), sheet.foreground ?? 0)
        return pixels
    }
}
