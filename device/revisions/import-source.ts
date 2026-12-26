import { EditSet } from '../target/revisions/weft_revisions.js'
import { MemoryStorage } from '../../packages/sync-engine/src/storage'
import { Stream, collect, randomKey, withBlobs, type StreamKey } from './stream'
import type { Sealed } from './browser'

export type Source = {
    key: StreamKey
    generation: number
    files: Map<string, Uint8Array | Blob>
    request?: string
}
export type InitialIndex = { tag: string; info: { id: string }; manifest: Uint8Array }
export type Prepared = { sealed: Sealed; index?: InitialIndex }

// The same signed checkpoint as an idle editor, but only if it fits in
// one small manifest. PDFs and EPUBs contribute references only.
function initialIndex(stream: Stream, sealed: Sealed): InitialIndex | undefined {
    if (!sealed.objects?.size) return
    const log = stream.log
    const fresh = withBlobs(sealed.objects, objects => log.receive(JSON.stringify(sealed.save), objects))
    if (!fresh || !log.can_checkpoint()) return
    const result = log.checkpoint(randomKey(), stream.generation)
    const info = JSON.parse(result.info())
    const units = collect(result.blobs())
    const manifest = units.get(info.id)
    if (units.size === 1 && manifest && manifest.length <= 256 << 10) return { tag: log.tag(), info, manifest }
}

// Runs in a disposable worker for large files. Only this new notebook's
// key enters the worker. It has no account credentials or storage handle.
export async function sealSource({ key, generation, files, request }: Source, signal?: AbortSignal): Promise<Prepared> {
    const stream = new Stream(key, { store: new MemoryStorage(), token: async () => '', generation, signal })
    let edits: EditSet | undefined = new EditSet()
    try {
        for (const [name, file] of files) {
            signal?.throwIfAborted()
            const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer())
            signal?.throwIfAborted()
            edits.put(name, undefined, bytes)
        }
        if (request) edits.request(request)
        const batch = edits
        edits = undefined
        const sealed = stream.prepare(batch, 'import')
        const bytes = (file?: Uint8Array | Blob) => file instanceof Uint8Array ? file.length : file?.size ?? 0
        if (bytes(files.get('pdf')) + bytes(files.get('epub')) >= 1 << 20) {
            try {
                const index = initialIndex(stream, sealed)
                if (index) return { sealed, index }
            } catch { /* Indexes are optional. The full signed import is still available. */ }
        }
        return { sealed }
    } finally { edits?.free(); stream.close() }
}
