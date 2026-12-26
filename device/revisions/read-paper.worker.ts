import { initSync, read_pdf, Vault } from '../target/revisions/weft_revisions.js'

type Paper = { module: WebAssembly.Module; library: string; key: string; plan: string; objects: Map<string, Uint8Array> }

// No relay credential, browser profile or directory key. A single owner
// book key and its selected encrypted paper live only for this read.
self.addEventListener('messageerror', () => self.postMessage(null))
self.onmessage = ({ data }: MessageEvent<Paper>) => {
    try {
        initSync({ module: data.module })
        const vault = Vault.from_hex(data.library, data.key)
        try {
            const pdf = read_pdf(vault, data.plan, data.objects)
            self.postMessage(pdf, { transfer: [pdf.buffer as ArrayBuffer] })
        } finally { vault.free() }
    } catch { self.postMessage(null) }
}
