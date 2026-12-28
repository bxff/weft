import { readFileSync } from 'node:fs'
import { initSync } from '../../../device/target/revisions/weft_revisions.js'

// Only the packaged CLI selects this provider. Leave help, backup and
// restore independent of WASM until a capture actually needs decoding.
export function page_codec() {
    return initSync({ module: readFileSync(new URL('./weft_revisions_bg.wasm', import.meta.url)) })
}
