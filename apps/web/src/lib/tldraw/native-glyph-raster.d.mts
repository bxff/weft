type Point = { x: number; y: number }
type Glyph = { glyphId?: number; stockNotdef?: import('./native-row-provider').StockNotdef } & Point & { ch: string; font: string; em: number }
type FacePhase = { delta: [number, number]; transform: [number, number, number, number] }
type Clip = { left: number; top: number; right: number; bottom: number }

export function createGlyphRaster(config: { wasmUrl: string; fontUrl: (font: string) => string; weights?: Record<string, number> }):
    ((paint: {
        missingGlyphs?: 'stock-sdk-diagnostic-v1'
        rows: (Glyph & { glyphX: number; glyphY: number })[]
        fitRows: Glyph[]
        boxes: (Point & { size: number; checked?: boolean; height?: number; scriptBox?: true })[]
        textOrigin: Point
        camera: Point
        w: number
        h: number
        backing?: ImageData
        scale: number
        retain?: { id: number; baseId?: number }
        measuredGlyphPhases: Record<string, FacePhase>
    }) => Promise<{ frame: ImageData | null; region: Clip | null; baseId?: number; faceDelta: Record<string, number>; glyphs: number; masks: number; init: number }>) & { prime(): Promise<unknown> }

export function clearOutsideViewport(frame: ImageData, clip?: Clip): void
