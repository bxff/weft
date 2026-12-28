import type { Debug } from './projection'

type Shape = ReturnType<Debug['editor']['getCurrentPageShapes']>[number]
type Geo = Extract<Shape, { type: 'geo' }>['props']
type Arrow = Extract<Shape, { type: 'arrow' }>['props']

// Compare sets with the mounted editor before creating the page. A changed
// SDK must not silently shrink or change the meaning of a reported sweep.
export const styles = {
    dash: ['draw', 'solid', 'dashed', 'dotted', 'none'],
    fill: ['none', 'semi', 'solid', 'pattern', 'fill', 'lined-fill'],
    size: ['s', 'm', 'l', 'xl'],
    heads: ['arrow', 'triangle', 'square', 'dot', 'pipe', 'diamond', 'inverted', 'bar', 'none'],
} as const

type Board = { name: string; type: 'geo' | 'arrow'; narrow?: true; pair?: number
    dash?: Geo['dash']; fill?: Geo['fill']; size?: Geo['size']; flip?: number }

export function boards(mode = 'smoke'): Board[] {
    const result: Board[] = []
    if (mode === 'smoke') return [
        { name: 'geo-cross', type: 'geo' }, { name: 'geo-narrow', type: 'geo', narrow: true },
        { name: 'arrow-pattern', type: 'arrow', fill: 'pattern' },
        { name: 'arrow-short', type: 'arrow', narrow: true },
    ]
    if (mode === 'geo' || mode === 'geo-size' || mode === 'geo-all') {
        for (const fill of styles.fill) for (const dash of styles.dash) {
            const name = 'geo-' + fill + '-' + dash
            if (mode === 'geo') result.push({ name, type: 'geo', fill, dash })
            else for (const size of styles.size) {
                if (mode === 'geo-size') result.push({ name: name + '-' + size, type: 'geo', fill, dash, size })
                else for (let flip = 0; flip < 4; flip++) {
                    result.push({ name: name + '-' + size + '-' + flip, type: 'geo', fill, dash, size, flip })
                }
            }
        }
    } else if (mode === 'arrow' || mode === 'arrow-all') {
        for (let pair = 0; pair < styles.heads.length; pair++) {
            const name = 'arrow-pair-' + pair
            if (mode === 'arrow') result.push({ name, type: 'arrow', pair, fill: 'pattern' })
            else for (const fill of styles.fill) for (const dash of styles.dash) {
                result.push({ name: name + '-' + fill + '-' + dash, type: 'arrow', pair, fill, dash })
            }
        }
    } else throw Error('Unknown WEFT_SHAPE_COVERAGE ' + mode)
    return result
}

export function layout(board: Board) {
    const geo = board.type === 'geo'
    const cols = geo ? 5 : 3, rows = board.pair === undefined ? 4 : 3
    const w = geo ? 124 : 212, h = geo ? 112 : 140
    const box = { left: -cols * w / 2, top: geo ? 74 : 40, w: cols * w, h: rows * h }
    const cells = Array.from({ length: rows * cols }, (_, i) => {
        const x = box.left + (i % cols + 0.5) * w, y = box.top + (Math.floor(i / cols) + 0.5) * h
        const variantIndex = i + (board.pair ?? 0)
        const size = board.size ?? styles.size[(variantIndex + Math.floor(i / 5)) % 4]!
        const dash = board.dash ?? styles.dash[(variantIndex + 2 * Math.floor(i / 5) + (board.narrow ? 2 : 0)) % 5]!
        const fill = board.fill ?? styles.fill[(i + (board.narrow ? 2 : 0)) % 6]!
        const scale = [0.75, 1, 1.125, 0.9][(variantIndex + Math.floor(i / 4)) % 4]!
        const signs = (i + styles.fill.indexOf(fill) + styles.dash.indexOf(dash)) % 4
        const resize = { x: signs & 1 ? -0.86 : 1.03, y: signs & 2 ? -1.04 : 0.81 }
        const rotation = [0, -0.16, 0.13, -0.09][i % 4]!
        const target = [0.17, geo ? Math.PI / 2 : 0, -0.2, 0.12][i % 4]!
        const common = { id: 'shape:grid-' + i, x, y, rotation, delta: target - rotation, resize }
        const paint = { size, dash, fill, scale, color: 'blue' as const }
        if (geo) {
            if (!board.dash && dash === 'none' && fill === 'none') {
                Object.assign(paint, { dash: 'dashed', fill: 'pattern' })
            }
            const variant = board.flip ?? (i + Math.floor(i / 4)) % 4
            const thin = [1.25, 3.25, 6.75, 8.25][i % 4]!
            const w = board.narrow && i % 2 ? thin : 76, h = board.narrow ? i % 2 ? 76 : thin : 50
            const props = { ...paint, w, h, flipX: !!(variant & 1), flipY: !!(variant & 2) }
            return { ...common, type: 'geo' as const, props, dx: w, dy: h }
        }
        const tiny = board.narrow && i === 0
        const dx = board.narrow ? [17.001, 24, 7, 15][i % 4]! : 126
        const dy = board.narrow ? i % 2 * 4 : 26
        const kind: Arrow['kind'] = (i + 2 * (board.pair ?? 0)) % 3 === 2 ? 'elbow' : 'arc'
        const bend = (i + 2 * (board.pair ?? 0)) % 3 === 1 ? (i % 2 ? 1 : -1) * (board.narrow ? 2 : 19) : 0
        const { heads } = styles
        const arrowheadStart = tiny ? 'square' : heads[i % heads.length]!
        const arrowheadEnd = tiny ? 'square' : heads[(i + (board.pair ?? 3)) % heads.length]!
        const props = { ...paint, kind, bend, arrowheadStart, arrowheadEnd,
            start: { x: 0, y: 0 }, end: { x: dx, y: dy } }
        if (tiny) Object.assign(props, { size: 'xl', scale: 1, dash: 'solid', fill: 'pattern' })
        // With the shaft omitted, the last row isolates all five closed heads.
        if (!board.narrow && i >= 9) {
            const [arrowheadStart, arrowheadEnd] = [['diamond', 'square'], ['dot', 'inverted'], ['triangle', 'triangle']][i - 9]!
            Object.assign(props, { arrowheadStart, arrowheadEnd, size: 'xl', scale: 1.125, dash: 'none' })
        }
        if (board.narrow && i === 10) Object.assign(props, { dash: 'none', arrowheadStart: 'pipe', arrowheadEnd: 'none' })
        return { ...common, type: 'arrow' as const, props, dx, dy }
    })
    return { cols, rows, box, cells }
}

export type Palette = { back: string; stroke: string; semi: string; solid: string; fill: string
    'lined-fill': string; pattern: string }
type Pixels = { sdk: Uint8Array; native: Uint8ClampedArray; width: number; height: number }
type Rect = { x0: number; x1: number; y0: number; y1: number }

const rgb = (hex: string) => {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) throw Error('Expected an sRGB color, received ' + hex)
    return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
}

// Measure in the unmodified screenshot's coordinates. The red underlay and
// all blue/paper foreground colors are on opposite sides of the B midpoint.
// Nearest-color roles are estimates on antialiased pixels. Raw RGB differences
// and foreground support remain available even where roles cannot be separated.
export function measure(image: Pixels, rect: Rect, palette: Palette, fill: Geo['fill']) {
    const { sdk, native, width, height } = image
    const { x0, x1, y0, y1 } = rect
    const w = x1 - x0, h = y1 - y0, n = w * h
    if (x0 < 0 || y0 < 0 || x1 > width || y1 > height || w <= 0 || h <= 0 ||
        sdk.length !== width * height * 4 || native.length !== sdk.length) throw Error('Invalid comparison region')
    const cut = (rgb(palette.back)[2]! + rgb(palette.stroke)[2]!) / 2
    const merged = fill !== 'none' && palette[fill] === palette.stroke
    const paints = [rgb(palette.stroke)]
    if (fill !== 'none' && !merged) paints.push(rgb(fill === 'pattern' ? palette.semi : palette[fill]))
    if (fill === 'pattern') paints.push(rgb(palette.pattern))
    if (paints.some(p => p[2]! <= cut)) throw Error('Foreground and backdrop overlap in the B channel')
    const classify = (src: Uint8Array | Uint8ClampedArray, at: number) => {
        if (src[at + 2]! <= cut) return 0
        let closest = Infinity, color = 0
        for (let i = 0; i < paints.length; i++) {
            const p = paints[i]!
            const d = (src[at]! - p[0]!) ** 2 + (src[at + 1]! - p[1]!) ** 2 + (src[at + 2]! - p[2]!) ** 2
            if (d < closest) { color = i; closest = d }
        }
        return color === 0 ? 3 : color === 1 ? 5 : 13 // all, stroke, fill (including hatch), hatch
    }
    const a = new Uint8Array(n), b = new Uint8Array(n)
    const at = (i: number) => 4 * (x0 + i % w + width * (y0 + Math.floor(i / w)))
    for (let i = 0; i < n; i++) {
        a[i] = classify(sdk, at(i))
        b[i] = classify(native, at(i))
    }
    const near = (mask: Uint8Array, x: number, y: number, bit: number) => {
        for (let v = Math.max(0, y - 2); v <= Math.min(h - 1, y + 2); v++) {
            for (let u = Math.max(0, x - 2); u <= Math.min(w - 1, x + 2); u++) if (mask[v * w + u]! & bit) return true
        }
        return false
    }
    const support = (bit: number) => {
        let sdk = 0, native = 0, both = 0, missing2 = 0, extra2 = 0, shiftedMissing2 = 0
        let sdkOnRim = 0, nativeOnRim = 0
        const box = () => [x1, y1, -1, -1]
        const s = box(), t = box()
        const extend = (p: number[], x: number, y: number) => {
            p[0] = Math.min(p[0]!, x + x0); p[1] = Math.min(p[1]!, y + y0)
            p[2] = Math.max(p[2]!, x + x0); p[3] = Math.max(p[3]!, y + y0)
        }
        for (let i = 0; i < n; i++) {
            const x = i % w, y = Math.floor(i / w)
            const rim = !x || !y || x === w - 1 || y === h - 1
            if (a[i]! & bit) {
                sdk++
                extend(s, x, y)
                if (rim) sdkOnRim++
                if (b[i]! & bit) both++
                if (!near(b, x, y, bit)) missing2++
                if (!near(b, x + 24, y + 18, bit)) shiftedMissing2++
            }
            if (b[i]! & bit) {
                native++
                extend(t, x, y)
                if (rim) nativeOnRim++
                if (!near(a, x, y, bit)) extra2++
            }
        }
        const union = sdk + native - both
        return { sdk, native, both, iou: union ? both / union : null, missing2, extra2, shiftedMissing2,
            sdkBox: sdk ? s : null, nativeBox: native ? t : null, sdkOnRim, nativeOnRim }
    }
    const difference = (core: boolean) => {
        let pixels = 0, changed = 0, peak = 0, absolute = 0, square = 0
        const bias = [0, 0, 0]
        for (let i = 0; i < n; i++) {
            if (core) {
                const x = i % w, y = Math.floor(i / w)
                if (x < 2 || x + 2 >= w || y < 2 || y + 2 >= h) continue
                let inside = true
                for (let v = -2; v <= 2 && inside; v++) for (let u = -2; u <= 2; u++) {
                    if (!(a[i + v * w + u]! & 4)) { inside = false; break }
                }
                if (!inside) continue
            }
            pixels++
            const j = at(i)
            let same = true
            for (let c = 0; c < 3; c++) {
                const delta = native[j + c]! - sdk[j + c]!
                if (delta) same = false
                peak = Math.max(peak, Math.abs(delta))
                absolute += Math.abs(delta)
                square += delta * delta
                bias[c] = bias[c]! + delta
            }
            if (!same) changed++
        }
        return pixels ? { pixels, changed, peak, mae: absolute / (pixels * 3), rms: Math.sqrt(square / (pixels * 3)),
            bias: bias.map(v => v / pixels) } : null
    }
    return { rect, rgb: difference(false)!, foreground: support(1), merged,
        stroke: merged ? null : support(2), fill: paints.length > 1 ? support(4) : null,
        hatch: fill === 'pattern' ? support(8) : null, sdkFillCore: paints.length > 1 ? difference(true) : null }
}
