import { compiledInk } from '@weft/rm-ink/paper-pro/compiled'
import type { NativeCamera, NativeStroke } from '@weft/rm-ink/paper-pro'
import binary from '@weft/rm-ink/native/ink.wasm?url&inline'

let paint: ReturnType<typeof compiledInk> | null | undefined
export function paintCompiledInk(
    strokes: readonly NativeStroke[],
    camera: NativeCamera,
    sheet?: { foreground?: number | undefined },
) {
    if (paint === undefined) {
        try {
            const bytes = Uint8Array.from(atob(binary.slice(binary.indexOf(',') + 1)), (c) => c.charCodeAt(0))
            paint = compiledInk(new WebAssembly.Module(bytes))
        } catch {
            paint = null
        }
    }
    try {
        return paint?.(strokes, camera, sheet)
    } catch {
        paint = null
        return undefined
    }
}
