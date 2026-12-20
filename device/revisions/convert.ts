// Single-use reader for an old account and unsent browser edits. The
// previous protocol is never used to edit, sign in, or send an update.
import { ClientLog, PreviousLog, Vault } from '../target/revisions/weft_revisions.js'
import { json, Stream, unpack, withBlobs, type ReplayProgress } from './stream'
import { readOldJournal, type OldRow } from './browser-import'
import type { Save } from './browser'

type ImportPage = {
    rows: { id: string; branch: string; parent: string; library: string; bytes: string }[]
    next: string | null
    pending?: { root: string; library: string; anchor: string }[]
}
export type ImportProgress = { checked: number; total: number; deferred?: number; phase: 'checking' | 'sending' | 'complete' }
export type OpenOptions = {
    generation?: number | undefined
    convert?: boolean | undefined
    progress?: ((state: ImportProgress) => void) | undefined
    replayProgress?: ReplayProgress | undefined
}
const utf8 = new TextEncoder()
const decode = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(b)

// Only the old reader's deterministic validation failures can be isolated.
// Storage, network, cancellation and credential errors escape immediately.
export class ImportFailure extends Error {
    override name = 'ImportFailure'
    constructor(cause: unknown, count?: number) {
        const what = count === undefined ? 'the saved directory' : count + (count === 1 ? ' notebook' : ' notebooks')
        super('Weft couldn’t verify the earlier history of ' + what + '. Keep this browser’s site data and contact support.', { cause })
    }
}

function validate<T>(read: () => T): T {
    try { return read() }
    catch (cause) {
        // PreviousLog and ClientLog return static Rust error strings.
        if (typeof cause !== 'string' && !(cause instanceof DOMException && cause.name === 'InvalidCharacterError')) throw cause
        throw new ImportFailure(cause)
    }
}

type Book = { library: string; key: string; revision: string }
type Receipt = { profile: string; directory: string; verified: string[]; complete: boolean; offline?: string }
const digest = (value: unknown) => Vault.id(utf8.encode(JSON.stringify(value)))

// Default API calls have no account.import flag. Once the directory is
// uploaded it can no longer tell us whether its children finished.
export async function begin(root: Stream) {
    const name = 'v3/' + root.scope + '/importProgress'
    await root.store.update([name], ([prior]) => ({
        result: undefined,
        writes: prior ? [] : [[name, root.log.seal_local('importProgress', utf8.encode('{}'))]],
    }))
}

// A sealed receipt is written by the unlocked owner only after checking the
// signed stream and its remote coverage. Directory changes and stronger
// recovery proofs cannot inherit an earlier import's success.
export async function checkpoint(root: Stream, file: string, snapshot: { tip: string; bytes: Uint8Array }) {
    const profile = digest([root.relay, root.scope, root.generation, file])
    const directory = digest([snapshot.tip, Vault.id(snapshot.bytes)])
    const name = 'v3/' + root.scope + '/importProgress'
    function read(packet?: Uint8Array | null): Receipt | undefined {
        root.signal.throwIfAborted()
        if (!packet) return
        try {
            const state: Receipt = JSON.parse(decode(root.log.open_local('importProgress', packet)))
            if (state.profile === profile && Array.isArray(state.verified) && typeof state.complete === 'boolean')
                return state
        } catch { /* Unreadable progress cannot authorize a skip. */ }
    }
    const prior = read(await root.store.get(name))
    const exact = prior?.directory === directory
    const verified = new Set(exact ? prior.verified : [])
    async function update(change: (receipt: Receipt) => void) {
        root.signal.throwIfAborted()
        // Preserve independent successes if two tabs resume together.
        await root.store.update([name], ([packet]) => {
            const current = read(packet)
            const state = current?.directory === directory ? current : { profile, directory, verified: [], complete: false }
            change(state)
            const sealed = root.log.seal_local('importProgress', utf8.encode(JSON.stringify(state)))
            return { result: undefined, writes: [[name, sealed]] }
        })
        root.signal.throwIfAborted()
    }
    return {
        ready(offline: boolean) {
            if (!offline) return exact && prior.complete
            if (!prior?.offline) return false
            // A previously opened selection can gain ordinary v3 edits, or
            // include tablet-only books. Require its entire signed history
            // locally. It never authorizes a skip on the next online import.
            try { return root.log.includes(root.log.remember(prior.offline), snapshot.tip) }
            catch { return false }
        },
        receipt({ library, key, revision }: Book, tips?: Set<string>) {
            const id = digest([library, key, revision, [...tips ?? []].sort()])
            return { id, checked: verified.has(id) }
        },
        save(id: string) {
            return update(state => { if (!state.verified.includes(id)) state.verified.push(id) })
        },
        finish(complete: boolean) {
            return update(state => {
                state.complete ||= complete
                state.offline = root.pin(snapshot.tip)
            })
        },
    }
}

async function legacy(stream: Stream, input: PreviousLog) {
    let next: string | null = null
    const cursors = new Set<string>()
    const pending = new Map<string, string>()
    const seen = new Set<string>()
    do {
        const path: string = '/api/encrypted/v3/import?library=' + stream.scope +
            (next === null ? '' : '&after=' + encodeURIComponent(next))
        const data = await json<ImportPage>(await stream.request(path), stream.connection.replayProgress?.transferred)
        for (const item of data.pending ?? []) {
            if (item.root === stream.scope) pending.set(item.library, item.anchor)
        }
        if (data.next && !data.rows.length) throw new ImportFailure('Incomplete history export')
        for (const { id, branch, parent, library, bytes } of data.rows) {
            if (seen.has(id) || library !== stream.scope || bytes.length > (45 << 20)) throw new ImportFailure('Invalid history export')
            const sealed = validate(() => Uint8Array.from(atob(bytes), c => c.charCodeAt(0)))
            validate(() => input.ingest(id, sealed, branch, parent, true))
            seen.add(id)
            stream.connection.replayProgress?.transferred?.()
        }
        next = data.next
        if (next !== null && (!next || cursors.has(next))) throw new ImportFailure('Incomplete history export')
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
export async function convert(stream: Stream, anchor: string) {
    const generation = stream.generation
    await stream.originals()
    const input = generation ? PreviousLog.resume(stream.log, generation, JSON.stringify(
        (await stream.cache.saved()).filter(row => row.generation < generation)
            .map(row => [row.generation, row.writer, row.seq]),
    )) : new PreviousLog(stream.vault)
    try {
        const local: OldRow[] = await readOldJournal(stream.store, stream.relay, stream.scope,
            (id, bytes) => validate(() => input.route(id, bytes)))
        const { seen, pending } = await legacy(stream, input)
        // Only actual offline saves may extend an already rotated log.
        if (generation && [...seen].some(id => !stream.confirmed(id))) throw new ImportFailure('Missing pre-rotation receipt')
        for (const { id, sealed, branch, parent, pending: unsent } of local) {
            if (seen.has(id)) continue
            if (generation && !unsent && !stream.confirmed(id)) throw new ImportFailure('Missing pre-rotation receipt')
            if (!sealed) throw new ImportFailure('An earlier save must be downloaded before converting this notebook')
            validate(() => input.ingest(id, sealed, branch, parent, !unsent))
            seen.add(id)
            stream.connection.replayProgress?.transferred?.()
        }
        if (!seen.size) {
            if (stream.log.contains(anchor)) {
                stream.replayStep(() => validate(() => stream.log.state_hash()))
                return pending
            }
            throw new ImportFailure('Missing notebook history')
        }
        stream.replayStep(() => validate(() => input.convert(stream.generation)))
        // Verify every converted edit and its resources locally before the
        // first append. Other browsers derive the same logical commitments.
        const check = new ClientLog(stream.vault)
        let combined: ClientLog | undefined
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
                    if (!bytes) throw new ImportFailure('Missing resource in converted notebook')
                    return [id, bytes]
                }))
                stream.replayStep(() => validate(() => withBlobs(refs, data => {
                    check.receive(raw, data)
                    const missing = stream.log.eligible(raw)
                    if (missing && stream.log.count()) {
                        combined ??= stream.log.copy()
                        combined.receive(raw, data)
                    }
                    if (missing || !stream.confirmed(save.commitment)) uploads.push(save)
                })))
                stream.connection.replayProgress?.transferred?.()
                commitments.push(save.commitment)
            }
            if (!(check.contains(anchor) || generation && stream.confirmed(anchor)) || check.held()) {
                throw new ImportFailure('Incomplete notebook history')
            }
            // A complete set of individual receipts can still describe an unreadable page.
            stream.replayStep(() => validate(() => {
                check.state_hash()
                if (stream.log.count()) (combined ?? stream.log).state_hash()
            }))
        } finally {
            combined?.free()
            check.free()
        }
        await sendConverted(stream, uploads, staged)
        await stream.pull()
        if (commitments.some(id => !stream.confirmed(id)) || !stream.log.contains(anchor))
            throw new ImportFailure('One or more saves still need verification')
        stream.replayStep(() => validate(() => stream.log.state_hash()))
        return pending
    } finally { input.free() }
}
