// Bundled into an isolated page by browser-stream.spec.ts so a tab can
// disappear at a precise point between a durable edit and its receipt.
import init from '../device/target/revisions/weft_revisions.js'
import { BrowserStorage } from '../device/revisions/browser'
import { Stream } from '../device/revisions/stream'
import { RmDocument } from '../packages/rm-format/src/index'
import { editPageText, parseTextPage } from '../packages/sync-engine/src/page-text'

// Page history records ink and shape edits. A title-only save belongs
// to the notebook and must not create a spurious page restore point.
export function annotation(sheet: string, old: Uint8Array | undefined, text: string) {
    const source = old ?? RmDocument.empty(sheet).serialize()
    const page = parseTextPage(source)
    editPageText(parseTextPage(source), page, text, 'f90669ed-4ca2-48ee-ac74-c899346c09b2')
    return page.serialize()
}

export async function open() {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) throw Error('Expected disposable test relay')
    await init({ module_or_path: '/__stream.wasm' })
    const { token } = await (await fetch('/api/login', {
        method: 'POST', body: JSON.stringify({ password: 'browser-fixture' }), redirect: 'error',
    })).json()
    const stream = new Stream({ relay: location.origin, library: 'a'.repeat(32), key: 'b'.repeat(64) }, {
        store: new BrowserStorage('weft-encrypted/fixture'), token: async () => token,
    })
    await stream.local()
    return stream
}

// A separate private stream shares Main's native author and the PDF
// selected by its fork, but never Main's signed receipt inventory.
export async function draft(main: Stream) {
    await main.originals(undefined, false)
    const stream = new Stream({ relay: main.relay, library: 'c'.repeat(32), key: 'd'.repeat(64) },
        { ...main.connection, lineage: main, generation: main.generation })
    await stream.local()
    if (!stream.log.count()) {
        await stream.append(() => ({ batch: main.log.fork(main.version()) }), 'branch')
        await stream.sync()
    }
    stream.log.link(main.log)
    return stream
}

// Abort the initial save and the first attempt after freeing space.
// A tab can write or close while the browser updates its quota estimate.
export function exhaustWriter(scope: string) {
    const put = IDBObjectStore.prototype.put
    let writes = 0
    IDBObjectStore.prototype.put = function(value, key) {
        const request = put.call(this, value, key)
        if (key === 'v3/' + scope + '/writer' && ++writes <= 2) {
            const tx = this.transaction
            request.addEventListener('success', () => {
                Object.defineProperty(tx, 'error', { value: new DOMException('Full', 'QuotaExceededError') })
                tx.abort()
            })
        }
        return request
    }
    return () => {
        IDBObjectStore.prototype.put = put
        return writes
    }
}
