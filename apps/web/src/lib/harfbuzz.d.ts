declare module 'harfbuzzjs/hb.js' {
    export default function initialize(options?: { locateFile: (file: string) => string }): Promise<unknown>
}

declare module 'harfbuzzjs/hbjs.js' {
    export interface Blob { destroy(): void }
    export interface Face { collectUnicodes(): Uint32Array }
    export interface Font { setVariations(axes: Record<string, number>): void }
    export interface Buffer {
        addText(text: string, start: number, length: number): void
        setDirection(direction: 'rtl' | 'ltr'): void
        setScript(script: string): void
        setLanguage(language: string): void
        setClusterLevel(level: number): void
        getGlyphPositions(): { x_advance: number }[]
        getGlyphInfos(): { codepoint: number; cluster: number }[]
        destroy(): void
    }
    export interface HarfBuzz {
        createBlob(bytes: ArrayBuffer): Blob
        createFace(blob: Blob, index: number): Face
        createFont(face: Face): Font
        createBuffer(): Buffer
        shape(font: Font, buffer: Buffer): void
    }
    export default function wrap(instance: unknown): HarfBuzz
}
