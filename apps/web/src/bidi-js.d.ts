declare module 'bidi-js' {
    export default function bidiFactory(): {
        getBidiCharTypeName(character: string): string
        getEmbeddingLevels(text: string, baseDirection?: 'rtl' | 'ltr'): {
            levels: Uint8Array
            paragraphs: { start: number; end: number; level: number }[]
        }
    }
}
