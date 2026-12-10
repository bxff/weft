import { rasterizePaperProInk, type NativeStroke, type NativeCamera } from '@weft/rm-ink/paper-pro'
import { PenColor, type Line } from '@weft/rm-format'

export type PackedStroke = { line: Omit<Line, 'points'>; points: Float64Array }
type Scene = { foreground?: number; order: { id: number; argb?: number }[]; insert: { id: number; stroke: PackedStroke }[] }
export type InkRequest = Scene | { id: number; camera: NativeCamera }
type Entry = { line: Line; left: number; right: number; top: number; bottom: number }
let foreground: number | undefined
let lines = new Map<number, Entry>()
let scene: (Entry & NativeStroke)[] = []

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

self.onmessage = ({ data }: MessageEvent<InkRequest>) => {
    if ('order' in data) {
        foreground = data.foreground
        for (const { id, stroke } of data.insert) lines.set(id, unpack(stroke))
        const retained = new Map<number, Entry>()
        scene = data.order.map(({ id, argb }) => {
            const entry = lines.get(id)!
            retained.set(id, entry)
            return foreground === undefined ? { ...entry, argb } :
                { ...entry, line: { ...entry.line, color: PenColor.BLACK } }
        })
        lines = retained
        return
    }
    const { camera, id } = data
    const visible = scene.filter(s => s.right * camera.scale + camera.x >= -4 &&
        s.left * camera.scale + camera.x <= camera.width + 4 && s.bottom * camera.scale + camera.y >= -4 &&
        s.top * camera.scale + camera.y <= camera.height + 4)
    try {
        const pixels = rasterizePaperProInk(visible, camera)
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
        self.postMessage({ id, pixels }, { transfer: [pixels.buffer] })
    } catch (error) {
        self.postMessage({ id, error: String(error) })
    }
}
