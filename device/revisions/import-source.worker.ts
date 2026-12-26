import init from '../target/revisions/weft_revisions.js'
import { sealSource, type Source } from './import-source'

self.onmessage = async ({ data }: MessageEvent<Source>) => {
    try {
        await init()
        const result = await sealSource(data)
        const transfer = Array.from(result.sealed.objects?.values() ?? [], bytes => bytes.buffer as ArrayBuffer)
        self.postMessage(result, { transfer })
    } catch { self.postMessage(null) }
}
