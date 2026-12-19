// Single-use reader for an old account and unsent browser edits. The
// previous protocol is never used to edit, sign in, or send an update.
import { ClientLog, PreviousLog } from '../target/revisions/weft_revisions.js'
import { json, Stream, unpack, withBlobs } from './stream'
import { readOldJournal, type OldRow } from './browser-import'
import type { Save } from './browser'

type ImportPage = {
    rows: { id: string; branch: string; parent: string; library: string; bytes: string }[]
    next: string | null
    pending?: { root: string; library: string; anchor: string }[]
}
export type OpenOptions = {
    generation?: number | undefined
    convert?: boolean | undefined
    progress?: ((state: { checked: number; total: number; phase: 'checking' | 'sending' | 'complete' }) => void) | undefined
}
const utf8 = new TextEncoder()
const decode = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(b)

type Marker = 'import' | 'allConverted'
function marker(stream: Stream, kind: Marker) {
    return 'v3/' + stream.scope + '/' + (kind === 'import' ? 'converted' : kind)
}

export async function converted(stream: Stream, kind: Marker = 'import') {
    const mark = await stream.store.get(marker(stream, kind))
    return !!mark && stream.log.contains(decode(stream.log.open_local(kind, mark)))
}

export function markConverted(stream: Stream, id: string, kind: Marker = 'import') {
    return stream.store.set(marker(stream, kind), stream.log.seal_local(kind, utf8.encode(id)))
}

async function legacy(stream: Stream, input: PreviousLog) {
    let next: string | null = null
    const cursors = new Set<string>()
    const pending = new Set<string>()
    const seen = new Set<string>()
    do {
        const path: string = '/api/encrypted/v3/import?library=' + stream.scope +
            (next === null ? '' : '&after=' + encodeURIComponent(next))
        const data = await json<ImportPage>(await stream.request(path))
        for (const item of data.pending ?? []) pending.add(item.library)
        for (const { id, branch, parent, library, bytes } of data.rows) {
            if (seen.has(id) || library !== stream.scope || bytes.length > (45 << 20)) throw Error('Invalid history export')
            const sealed = Uint8Array.from(atob(bytes), c => c.charCodeAt(0))
            input.ingest(id, sealed, branch, parent, true)
            seen.add(id)
        }
        next = data.next
        if (next !== null && (!next || cursors.has(next))) throw Error('Incomplete history export')
        if (next) cursors.add(next)
    } while (next)
    return { seen, pending }
}

// The relay limits uncommitted objects per account. Verify the complete
// conversion first, then commit bounded prefixes so each append releases
// its temporary storage before we start the next upload. A lost response
// retries the same signed saves and content-addressed objects.
export async function sendConverted(stream: Pick<Stream, 'stage' | 'send'>, saves: Save[], objects: Map<string, Uint8Array>) {
    let batch: Save[] = []
    const refs = new Map<string, Uint8Array>()
    let bytes = 0
    async function flush() {
        if (refs.size) await stream.stage({ objects: refs })
        await stream.send(batch)
        for (const id of refs.keys()) objects.delete(id)
        batch = []
        refs.clear()
        bytes = 0
    }
    for (const save of saves) {
        const added = save.objects.filter(id => !refs.has(id) && objects.has(id))
        const size = added.reduce((n, id) => n + objects.get(id)!.byteLength, 0)
        if (batch.length && (batch.length >= 500 || refs.size + added.length > 1024 || bytes + size > (64 << 20))) {
            await flush()
        }
        for (const id of added) refs.set(id, objects.get(id)!)
        bytes += size
        batch.push(save)
    }
    if (batch.length) await flush()
}

// Each notebook is independent. An acknowledged conversion is checked
// against the local signed receipt, so the whole sequence is retryable.
export async function convert(stream: Stream, anchor: string, offline = false) {
    const generation = stream.generation
    if (generation && offline) throw Error('Reconnect to verify the earlier library keys')
    if (generation) await stream.originals()
    const input = generation ? PreviousLog.resume(stream.log, generation, JSON.stringify(
        (await stream.cache.saved()).filter(row => row.generation < generation)
            .map(row => [row.generation, row.writer, row.seq]),
    )) : new PreviousLog(stream.vault)
    try {
        const local: OldRow[] = await readOldJournal(stream.store, stream.relay, stream.scope,
            (id, bytes) => input.route(id, bytes))
        const { seen, pending } = offline ? { seen: new Set<string>(), pending: new Set<string>() } :
            await legacy(stream, input)
        // Only actual offline saves may extend an already rotated log.
        if (generation && [...seen].some(id => !stream.confirmed(id))) throw Error('Missing pre-rotation receipt')
        for (const { id, sealed, branch, parent, pending: unsent } of local) {
            if (seen.has(id)) continue
            if (generation && !unsent && !stream.confirmed(id)) throw Error('Missing pre-rotation receipt')
            if (!sealed) throw Error('An earlier save must be downloaded before converting this notebook')
            input.ingest(id, sealed, branch, parent, !unsent)
            seen.add(id)
        }
        if (!seen.size) {
            if (stream.log.contains(anchor) || pending.has(stream.scope)) return pending
            throw Error('Missing notebook history')
        }
        if (offline) throw Error('Reconnect once to verify the upgrade. Unsent edits are still on this device.')
        input.convert(stream.generation)
        // Verify every converted edit and its resources locally before the
        // first append. Other browsers derive the same logical commitments.
        const check = new ClientLog(stream.vault)
        const staged = new Map<string, Uint8Array>()
        const uploads: Save[] = []
        const commitments: string[] = []
        try {
            for (let outgoing; (outgoing = input.take());) {
                const sealed = unpack(outgoing)
                const { save } = sealed
                const raw = JSON.stringify(save)
                for (const [id, bytes] of sealed.objects ?? []) staged.set(id, bytes)
                const refs = new Map(save.objects.map(id => {
                    const bytes = staged.get(id)
                    if (!bytes) throw Error('Missing resource in converted notebook')
                    return [id, bytes]
                }))
                withBlobs(refs, data => check.receive(raw, data))
                if (stream.log.eligible(raw) || !stream.confirmed(save.commitment)) {
                    uploads.push(save)
                }
                commitments.push(save.commitment)
            }
            if (!(check.contains(anchor) || generation && stream.confirmed(anchor)) || check.held()) {
                throw Error('Incomplete notebook history')
            }
        } finally { check.free() }
        await sendConverted(stream, uploads, staged)
        await stream.pull()
        if (commitments.some(id => !stream.confirmed(id)) || !stream.log.contains(anchor))
            throw Error('One or more saves still need verification')
        const last = commitments.at(-1)
        if (last) await markConverted(stream, last)
        return pending
    } finally { input.free() }
}
