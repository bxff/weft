declare module 'bidi-js' {
    export default function bidiFactory(): {
        getEmbeddingLevels(text: string, baseDirection?: 'rtl' | 'ltr'): {
            levels: Uint8Array
            paragraphs: { start: number; end: number; level: number }[]
        }
    }
}
