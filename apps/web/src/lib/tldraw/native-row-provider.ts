import type { LayoutParagraph, StyleMetrics } from './text-metrics'

// Optional rows in paragraph-relative ink units. Character offsets are UTF-16.
// The profile's glyph indices and the raster worker must share the same faces.
export interface NativeRow {
    start: number
    end: number
    top: number
    baseline: number
    height: number
    advance: number
    carets: [number, number][]
    glyphs: { glyphId: number; font: string; ch: string; x: number; dy: number }[]
}

export interface RowProvider {
    prepare?(): Promise<void>
    rows?(p: LayoutParagraph, m: StyleMetrics, width: number): NativeRow[] | undefined
}

export const rowProvider: RowProvider = {}
