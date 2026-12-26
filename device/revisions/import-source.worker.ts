import { initSync } from '../target/revisions/weft_revisions.js'
import { sealSource, type Source } from './import-source'

self.addEventListener('messageerror', () => self.postMessage(null))
self.onmessage = async ({ data }: MessageEvent<{ module: WebAssembly.Module; input: Source }>) => {
    try {
        initSync({ module: data.module })
        const result = await sealSource(data.input)
        const transfer = Array.from(result.sealed.objects?.values() ?? [], bytes => bytes.buffer as ArrayBuffer)
        self.postMessage(result, { transfer })
    } catch { self.postMessage(null) }
}
