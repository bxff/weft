/**
 * Pen rendering formulas: single home for the marker/brush/pencil styles.
 *
 * Forward formulas are rmrl-faithful per-point-pair styles; widths arrive in
 * v6 wire units (width/4 = display px at 226 DPI before RM_SCALE).
 */

// ink -> tldraw px ratio. At 72/226 the RM page was only ~447 tldraw px
// wide, so tldraw-native defaults (24px text, 3.5px strokes) rendered twice
// too big in ink units. 144/226 puts tldraw size-m text at ~38 ink em next
// to the device's native 32. Every ink<->px conversion flows through this
// one constant; changing it requires bumping PROJECTION_VERSION so existing
// web-authored ink re-projects at the new ratio.
const editorDpi = 144
const nativeDpi = 226
export const RM_SCALE = editorDpi / nativeDpi

/** Keep the full camera precision when converting a sampling lattice. */
export const paperProRasterScale = (zoom: number) => zoom * editorDpi / nativeDpi

export type RmBrush =
    | 'fineliner'
    | 'ballpoint'
    | 'marker'
    | 'pencil'
    | 'mechanicalPencil'
    | 'brush'
    | 'calligraphy'
    | 'highlighter'
    | 'shader'

export interface LineStyle {
    width: number
    color: string
    opacity: number
}

export type Rgb = [number, number, number]

type StyleFn = (base: Rgb, width: number, pressure: number, speed: number) => LineStyle
type WidthFn = (width: number, pressure: number) => number

const rgb = (c: Rgb) => `rgb(${c[0]},${c[1]},${c[2]})`
const unchangedWidth: WidthFn = (width) => width
const markerWidth: WidthFn = (width) => width * 0.7
const pencilWidth: WidthFn = (width) => width * 0.58
const ballpointWidth: WidthFn = (width, pressure) => Math.max(0.5, width + (pressure - 1) * (width / 2))
const brushWidth: WidthFn = (width, pressure) => {
    const modWidth = width * 0.75
    return Math.max(0.5, modWidth + (pressure - 1) * (modWidth * 0.75))
}

/** Blend toward white by (1 - factor): rmrl's pressure-shading rule. */
function pressureBlend(base: Rgb, factor: number): string {
    const ch = (v: number) => Math.round(Math.max(0, Math.min(255, (1 - (1 - v / 255) * factor) * 255)))
    return `rgb(${ch(base[0])},${ch(base[1])},${ch(base[2])})`
}

export const finelinerStyle: StyleFn = (base, width) => ({
    width,
    color: rgb(base),
    opacity: 1,
})
export const calligraphyStyle = finelinerStyle

export const ballpointStyle: StyleFn = (base, width, pressure) => ({
    width: ballpointWidth(width, pressure),
    color: rgb(base),
    opacity: 1,
})

/** Marker renders at width * 0.7. Inverse below. */
export const markerStyle: StyleFn = (base, width) => ({
    width: markerWidth(width, 0),
    color: rgb(base),
    opacity: 1,
})

export const pencilStyle: StyleFn = (base, width, pressure) => ({
    width: pencilWidth(width, 0),
    color: pressureBlend(base, pressure),
    opacity: 1,
})

export const mechPencilStyle: StyleFn = (base, width, pressure) => ({
    width,
    color: pressureBlend(base, pressure),
    opacity: 1,
})

export const brushStyle: StyleFn = (base, width, pressure, speed) => {
    const pressMod = pressure * (2 - speed / 75)
    return {
        width: brushWidth(width, pressure),
        color: pressureBlend(base, pressMod / 2),
        opacity: 1,
    }
}

// Older monochrome notebooks encode the default yellow highlighter as black.
export const highlighterStyle: StyleFn = (base, width) => ({
    width,
    color: base[0] === 0 && base[1] === 0 && base[2] === 0 ? 'rgb(255,233,74)' : rgb(base),
    opacity: 0.392,
})

export const shaderStyle: StyleFn = (base, width) => ({
    width,
    color: rgb(base),
    opacity: 0.1,
})

const STYLE_FNS: Record<RmBrush, StyleFn> = {
    fineliner: finelinerStyle,
    ballpoint: ballpointStyle,
    marker: markerStyle,
    pencil: pencilStyle,
    mechanicalPencil: mechPencilStyle,
    brush: brushStyle,
    calligraphy: calligraphyStyle,
    highlighter: highlighterStyle,
    shader: shaderStyle,
}

export function isRmBrush(value: unknown): value is RmBrush {
    return typeof value === 'string' && Object.hasOwn(STYLE_FNS, value)
}

export function getStyleFn(brush: RmBrush): StyleFn {
    return STYLE_FNS[brush] ?? finelinerStyle
}

const WIDTH_FNS: Record<RmBrush, WidthFn> = {
    fineliner: unchangedWidth,
    ballpoint: ballpointWidth,
    marker: markerWidth,
    pencil: pencilWidth,
    mechanicalPencil: unchangedWidth,
    brush: brushWidth,
    calligraphy: unchangedWidth,
    highlighter: unchangedWidth,
    shader: unchangedWidth,
}

/** Geometry can compute stroke bounds without constructing per-point colors. */
export function getWidthFn(brush: RmBrush): WidthFn {
    return WIDTH_FNS[brush]
}

// ============================================================
// Marker width inverse: tldraw px -> v6 width units
//
// Display width = (v6width / 4) * 0.7 * RM_SCALE  (marker)
// Inverse:  v6width = displayWidth / (0.7 * RM_SCALE) * 4
// ============================================================

const MARKER_FACTOR = 0.7 * RM_SCALE

/** Flat Fineliner and Highlighter nibs paint one native pixel per four wire units. */
export function tldrawWidthToRmWidth(displayWidth: number): number {
    return Math.min(65535, Math.max(1, Math.round(displayWidth * 4 / RM_SCALE)))
}

/** Desired tldraw display width (px) -> v6 marker width units. */
export function tldrawWidthToRmMarkerWidth(displayWidth: number): number {
    return Math.max(1, Math.round((displayWidth / MARKER_FACTOR) * 4))
}

/** tldraw freehand radius -> v6 marker width units. */
export function tldrawRadiusToRmMarkerWidth(radius: number): number {
    return Math.max(0, Math.round(((radius * 2) / MARKER_FACTOR) * 4))
}

/** v6 marker width units -> rendered tldraw radius (for error accounting). */
export function rmMarkerWidthToRadius(v6width: number): number {
    return ((v6width / 4) * MARKER_FACTOR) / 2
}
