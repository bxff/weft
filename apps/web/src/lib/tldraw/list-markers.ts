import { flattenSvgD, type Xy } from '@weft/rm-ink'
import type { Font } from 'opentype.js'
import type { PathRun } from './vector-path'

export type ListMarker = { sourceIndex: number } & (
    | { text: string; x: number; baseline: number; font: Font }
    | { paths: PathRun[]; tick?: boolean }
)

// A browser's ::marker can select tabular glyphs even though the paragraph
// uses proportional figures. Draw substitutes punctuation as well as digits.
// Keep the projection's shared paragraph face unchanged.
export function tabularMarkerFont(font: Font): Font {
    // opentype.js exposes its GSUB lookup object here. Its published types
    // describe the constructor instead of the instance.
    const table = font.substitution as unknown as { getSingle(tag: string): { sub: number; by: number }[] }
    const substitutions = new Map(table.getSingle('tnum').map(pair => [pair.sub, pair.by]))
    if (!substitutions.size) return font
    const variant: Font = Object.create(font)
    variant.charToGlyph = (ch: string) => {
        const glyph = font.charToGlyph(ch)
        const index = substitutions.get(glyph.index)
        return index === undefined ? glyph : font.glyphs.get(index)
    }
    return variant
}

// Both a bullet and a hollow circle are drawn by the UA outside the list
// item. Their position follows the first line's baseline even if that line
// is blank. Several of the outline fonts have no circle or square glyph.
function bullet(type: string, center: Xy, size: number, scale: number): PathRun {
    const hollow = type === 'circle'
    const width = hollow ? scale : size / 2
    const radius = hollow ? size / 2 : size / 4
    const square = type === 'square'
    const n = square ? 4 : 24
    const points = Array.from({ length: n + 1 }, (_, i) => {
        const a = i * Math.PI * 2 / n + (square ? Math.PI / 4 : 0)
        const r = square ? radius * Math.SQRT2 : radius
        return { x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r }
    })
    return { points, width }
}

function roundedBox(rect: Element) {
    const x = Number(rect.getAttribute('x')), y = Number(rect.getAttribute('y'))
    const w = Number(rect.getAttribute('width')), h = Number(rect.getAttribute('height'))
    const r = Number(rect.getAttribute('rx'))
    const corners = [[x + r, y + r], [x + w - r, y + r], [x + w - r, y + h - r], [x + r, y + h - r]] as const
    const points = corners.flatMap(([cx, cy], i) => Array.from({ length: 7 }, (_, j) => {
        const angle = Math.PI + (i + j / 6) * Math.PI / 2
        return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) }
    }))
    return [...points, points[0]!]
}

// The SDK builds its masks from local, 100-unit SVGs. Read the resolved
// mask so the six alternating Draw outlines and the standard CSS fallback
// agree with the mounted editor. Read only numeric geometry. Never mount
// the parsed document or load a URL.
function checkboxMask(css: string): PathRun[] {
    const data = /^url\(["']?data:image\/svg\+xml,(.*?)["']?\)$/.exec(css)
    if (!data) return []
    const root = new DOMParser().parseFromString(decodeURIComponent(data[1]!), 'image/svg+xml').documentElement
    const art = root.querySelector('svg') ?? root
    const [x, y, w, h] = (art.getAttribute('viewBox') ?? '').split(/\s+/).map(Number)
    if (!(w! > 0 && h! > 0)) return []
    // Draw uses a nested, centered viewport (preserveAspectRatio = xMidYMid meet).
    const width = Number(art.getAttribute('width') ?? 100), height = Number(art.getAttribute('height') ?? 100)
    const ratio = Math.min(width / w!, height / h!)
    const left = Number(art.getAttribute('x')) + (width - w! * ratio) / 2 - x! * ratio
    const top = Number(art.getAttribute('y')) + (height - h! * ratio) / 2 - y! * ratio
    return [...art.querySelectorAll('rect,path')].flatMap(node => {
        const lines = node.localName === 'rect' ? [roundedBox(node)] : flattenSvgD(node.getAttribute('d') ?? '', 0.06)
        return lines.map(line => ({
            points: line.map(p => ({ x: left + ratio * p.x, y: top + ratio * p.y })),
            width: Number(node.getAttribute('stroke-width')) * ratio,
        }))
    })
}

export function listMarkers(
    probe: HTMLElement, scene: DOMRect, scale: number, context: CanvasRenderingContext2D,
    indices: Map<Element, number>, font: Font,
): ListMarker[] {
    const win = probe.ownerDocument.defaultView!
    const masks = new Map<string, PathRun[]>()
    const markers: ListMarker[] = []
    const ordinals = new Map<Element, number>()
    let tabular: Font | undefined
    for (const item of probe.querySelectorAll('li')) {
        const list = item.parentElement!
        const task = list.dataset.type === 'taskList'
        const block = task ? item.querySelector(':scope > div')?.firstElementChild : item.firstElementChild
        const sourceIndex = block && indices.get(block)
        if (sourceIndex == null) continue
        if (task) {
            const span = item.querySelector(':scope > label > span')!
            const rect = span.getBoundingClientRect()
            const factor = rect.width * scale / 100
            const checked = item.querySelector<HTMLInputElement>(':scope > label > input')!.checked
            for (const pseudo of checked ? ['::before', '::after'] : ['::before']) {
                const css = win.getComputedStyle(span, pseudo).maskImage
                if (!masks.has(css)) masks.set(css, checkboxMask(css))
                const paths = masks.get(css)!.map(({ points, width }) => ({
                    width: width * factor,
                    points: points.map(p => ({
                        x: (rect.left - scene.left) * scale + p.x * factor,
                        y: (rect.top - scene.top) * scale + p.y * factor,
                    })),
                }))
                if (!paths.length) throw Error('Cannot read the editor checkbox outline')
                markers.push({ sourceIndex, paths, tick: pseudo === '::after' })
            }
            continue
        }
        const style = win.getComputedStyle(item)
        const box = item.getBoundingClientRect()
        context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
        const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = context.measureText('Hg')
        const baseline = (box.top - scene.top + (parseFloat(style.lineHeight) + ascent - descent) / 2) * scale
        const rtl = style.direction === 'rtl'
        const edge = ((rtl ? box.right : box.left) - scene.left) * scale
        if (list.tagName === 'OL') {
            const ordinal = ordinals.get(list) ?? (list as HTMLOListElement).start
            ordinals.set(list, ordinal + 1)
            const text = rtl ? '.' + ordinal : ordinal + '.'
            const numeric = win.getComputedStyle(item, '::marker').fontVariantNumeric
            const face = numeric.includes('tabular-nums') ? tabular ??= tabularMarkerFont(font) : font
            const gap = context.measureText(' ').width
            const advance = [...text].reduce((w, ch) => w + (face.charToGlyph(ch).advanceWidth ?? 0), 0)
            const width = advance / face.unitsPerEm * parseFloat(style.fontSize)
            markers.push({ sourceIndex, text, x: edge + (rtl ? gap : -gap - width) * scale, baseline, font: face })
        } else {
            // Gecko exposes the whole marker advance (about one em). Blink
            // and WebKit expose the bullet box with a one-pixel inset. The
            // browser draws these primitives itself, outside the text range.
            // Approximate their centers at CSS size, then apply shape scale.
            const extent = parseFloat(win.getComputedStyle(item, '::marker').width)
            const full = extent > 0.7 * parseFloat(style.fontSize)
            const size = Math.max(1, !full && extent > 2 ? extent - 2 : Math.round(ascent / 3))
            const offset = full ? 0.71 * extent : 7 + Math.floor(ascent / 3) + size / 2
            const x = edge + (rtl ? offset : -offset) * scale
            const y = baseline - (full ? 0.31 * extent : size) * scale
            markers.push({ sourceIndex, paths: [bullet(style.listStyleType, { x, y }, size * scale, scale)] })
        }
    }
    return markers
}
