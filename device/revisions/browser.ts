import { IdbStorage, sameBytes, type KeyValueStorage, type MemoryStorage } from '../../packages/sync-engine/src/storage'

// Promise callbacks alone can replay a whole local history before the
// browser dispatches input. Let it dispatch input before the next synchronous step.
export function inputTurn() {
    return new Promise<void>(resolve => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = () => { port1.close(); port2.close(); resolve() }
        port2.postMessage(null)
    })
}

export type Save = {
    writer: string; seq: number; commitment: string; signature: string
    generation: number; sealer: string; seal: string; header: string; body: string; objects: string[]
}
export type Clock = [number, number]
export type Sealed = {
    save: Save
    clock: Clock
    objects?: ReadonlyMap<string, Uint8Array>
    native?: Record<string, number>
    modified?: number
}
export type Allocation = {
    seed: string; seq: number; previous: Clock; authorUuid: string; native: Record<string, number>
}
export type Wrapper = { seal(plain: Uint8Array): Uint8Array; open(bytes: Uint8Array): Uint8Array }
export type Receipt = Pick<Save, 'writer' | 'seq' | 'commitment' | 'signature'>

type Native = Pick<Allocation, 'authorUuid' | 'native'> & { lineage: string }
type Writer = { stream: string; seed: string; writer: string; seq: number; clock: Clock }
type Checkpoint = { id: string; objects: string[]; isolated?: true }
type Write = [string, Uint8Array | null]
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
const scope = /^[0-9a-f]{32}$/
const digest = /^[0-9a-f]{64}$/
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0
const validClock = (c: Clock) => Array.isArray(c) && c.length === 2 && c.every(counter) && c[1] <= 0xffffffff
const queue = 'v3/send/'
const random = () => crypto.getRandomValues(new Uint8Array(32))

const fields = ['lastOpened', 'lastModified', 'size', 'content', 'received', 'directory'] as const
export type BrowserField = typeof fields[number]
export class BrowserStorage extends IdbStorage {
    constructor(private readonly account: string, disposable?: string) { super(account, disposable) }
    changed: ((field: BrowserField) => void) | undefined

    // Broadcast only invalidations, never dates, document identifiers, sizes
    // or content. Each tab reads its own unlocked, account-bound storage.
    watch(library: string, refresh: (field: BrowserField, peer: boolean) => void) {
        let tabs: BroadcastChannel | undefined
        try {
            tabs = new BroadcastChannel('weft-cards/' + this.account + '/' + library)
            tabs.onmessage = event => { if (fields.includes(event.data)) refresh(event.data, true) }
        } catch { /* Focus and periodic reconciliation still work. */ }
        const changed = (field: BrowserField) => {
            tabs?.postMessage(field)
            refresh(field, false)
        }
        this.changed = changed
        return () => {
            if (this.changed === changed) this.changed = undefined
            tabs?.close()
        }
    }
}

export function notifyBrowser(store: KeyValueStorage, field: BrowserField) {
    if (store instanceof BrowserStorage) {
        try { store.changed?.(field) } catch { /* A UI refresh cannot invalidate a committed edit. */ }
    }
}

function location({ writer, seq }: Receipt) {
    if (!digest.test(writer) || !counter(seq) || !seq) throw Error('Invalid save ID')
    return writer + '/' + String(seq).padStart(16, '0')
}

// Retain the signed commitment independently of the local body cache. A
// refill or key rotation cannot rewrite a previously observed logical save.
function receipt({ commitment, signature }: Receipt) {
    if (!digest.test(commitment) || !/^[0-9a-f]{128}$/.test(signature)) throw Error('Invalid receipt')
    return encode([commitment, signature])
}

function proof(id: string, row: Uint8Array): Receipt {
    const [commitment, signature] = decode(row)
    const result = { writer: id.slice(0, 64), seq: Number(id.slice(65)), commitment, signature }
    if (location(result) !== id || !sameBytes(receipt(result), row)) throw Error('Invalid local receipt')
    return result
}

function checkSave(save: Save) {
    if (!counter(save.generation) || !digest.test(save.sealer) || !/^[0-9a-f]{128}$/.test(save.seal) ||
        typeof save.body !== 'string' || !save.body || typeof save.header !== 'string' || !save.header ||
        !Array.isArray(save.objects) || save.objects.length > 4096 ||
        save.objects.some((id, i) => !digest.test(id) || i > 0 && save.objects[i - 1]! >= id))
        throw Error('Invalid sealed save')
    return location(save)
}

/** One account-scoped store per browser profile. Unlocked clients supply
 * the wrapping key shared by a notebook and its private draft lineage.
 * The log engine verifies signatures and object digests before receipt. */
export class LocalLog {
    static dropScriptCache(store: MemoryStorage) {
        // A caller with an outstanding local edit still owns its journal.
        store.retain(k => /^v3\/(?:[a-f0-9]{32}\/writer|native\/[a-f0-9]{32})$/.test(k), k => k.startsWith(queue))
    }

    private readonly root: string
    private readonly lineage: string
    private readonly authorKey: string
    private readonly outbox: string
    private readonly epoch: string

    constructor(private readonly store: KeyValueStorage, private readonly stream: string,
        lineage: string | undefined, private readonly wrapper: Wrapper, private readonly owner?: string) {
        this.lineage = lineage ?? stream
        if (!scope.test(stream) || !scope.test(this.lineage)) throw Error('Invalid log scope')
        if (owner !== undefined && (!digest.test(owner) || this.lineage === stream)) throw Error('Invalid branch owner')
        this.root = 'v3/' + stream + '/'
        this.authorKey = 'v3/native/' + this.lineage
        this.outbox = queue + stream + '/'
        this.epoch = this.root + 'changed'
    }

    private authorState(bytes?: Uint8Array | null): Native {
        if (!bytes) return { lineage: this.lineage, authorUuid: crypto.randomUUID(), native: {} }
        const state: Native = decode(this.wrapper.open(bytes))
        if (state.lineage !== this.lineage || !uuid.test(state.authorUuid) ||
            !state.native || typeof state.native !== 'object' || Array.isArray(state.native) ||
            Object.entries(state.native).some(([page, clock]) => !uuid.test(page) || !counter(clock)))
            throw Error('Invalid native reservations')
        return state
    }

    private writerState(bytes: Uint8Array): Writer {
        const state: Writer = decode(this.wrapper.open(bytes))
        if (state.stream !== this.stream || !digest.test(state.seed) || !digest.test(state.writer) ||
            !counter(state.seq) || !state.seq || !validClock(state.clock)) throw Error('Invalid local writer')
        return state
    }

    author(): Promise<string> {
        return this.store.update([this.authorKey], ([prior]) => {
            const state = this.authorState(prior)
            return { result: state.authorUuid, writes: prior ? [] : [[this.authorKey, this.wrapper.seal(encode(state))]] }
        })
    }

    // A draft hint is never a reservation. append checks the current state.
    async draftClock(page: string) {
        const raw = await this.store.get(this.authorKey)
        if (!raw) return
        const { authorUuid, native } = this.authorState(raw)
        return { authorUuid, clockFloor: native[page] ?? 0 }
    }

    // In particular, the latest native clock must be read *inside* the same
    // transaction as the append. Two tabs may have rendered the same basis.
    async append<T extends Sealed>(seal: (at: Allocation) => T, active = () => true,
        delivery: 'outbox' | 'conditional' = 'outbox'): Promise<T> {
        const key = this.root + 'writer'
        const date = this.root + 'modified'
        let stale: Writer | undefined
        const allocate = () => this.store.update([key, this.authorKey, date], ([writer, author, modified]) => {
            if (!active()) throw Error('Writer closed')
            const prior = writer && this.writerState(writer)
            const state = this.authorState(author)
            const seed = prior?.seed ?? Array.from(random(), b => b.toString(16).padStart(2, '0')).join('')
            const seq = (prior?.seq ?? 0) + 1
            const previous: Clock = prior?.clock ?? [0, 0]
            if (!counter(seq)) throw Error('Writer exhausted')
            stale = prior ?? undefined
            const result = seal({ seed, seq, previous: [...previous], authorUuid: state.authorUuid, native: { ...state.native } })
            const { save, clock, objects, native } = result
            const id = checkSave(save)
            if (save.seq !== seq || save.writer !== save.sealer || prior && prior.writer !== save.writer ||
                !validClock(clock) || clock[0] < previous[0] || clock[0] === previous[0] && clock[1] <= previous[1])
                throw Error('Invalid writer advance')
            const sealed = this.wrapper.seal(encode({ stream: this.stream, seed, writer: save.writer, seq, clock }))
            const writes: Write[] = [[key, sealed]]
            if (delivery === 'outbox' && result.modified !== undefined) {
                if (!counter(result.modified)) throw Error('Invalid edit time')
                const old = modified && Number(new TextDecoder().decode(modified))
                if (!old || result.modified > old) writes.push([date, encode(result.modified)])
            }
            if (native || (!author && delivery === 'outbox')) {
                for (const [page, end] of Object.entries(native ?? {})) {
                    if (!uuid.test(page) || !counter(end) || end < (state.native[page] ?? 0))
                        throw Error('Invalid native clock')
                    state.native[page] = end
                }
                writes.push([this.authorKey, this.wrapper.seal(encode(state))])
            }
            if (!active()) throw Error('Writer closed')
            // Another tab may write while a conditional request is in flight.
            // Burn its counters even on rejection, but only a relay receipt
            // can make the proposal visible. It must never be retried as ink.
            if (delivery === 'conditional') return { result, writes }
            writes.push([this.epoch, random()])
            const require = this.writeObjects(writes, new Set(save.objects), objects)
            return { result, writes, require, insert: [
                [this.root + 'seen/' + id, receipt(save)],
                [this.root + 'save/' + id, encode(save)],
                [this.outbox + id, this.marker(save)],
            ] }
        })
        const committed = await allocate().catch(async error => {
            // Rust rejects a restored profile's old counter before it signs.
            // Retry just the allocation once. Never retry a remote write here.
            if (error !== 'Writer reused a save number' || !stale) throw error
            await this.retireWriter(stale.writer, stale.seq)
            return allocate()
        })
        if (delivery === 'outbox') notifyBrowser(this.store, 'content')
        return committed
    }

    async disputedReceipt(slot: Receipt) {
        const id = location(slot)
        const [seen, kept] = await this.store.getPair(this.root + 'seen/' + id, this.root + 'conflict/' + id)
        return seen && !kept ? proof(id, seen) : undefined
    }

    // The caller verified both signatures and every referenced object.
    // Commit the evidence outside replay, eviction and the outbox together
    // with any writer retirement. A failed write must leave the key intact.
    async isolate(prior: Receipt, packet: Save, objects: ReadonlyMap<string, Uint8Array>, active: () => boolean) {
        const id = checkSave(packet)
        if (id !== location(prior) || prior.commitment === packet.commitment ||
            objects.size !== packet.objects.length || packet.objects.some(ref => !objects.has(ref)))
            throw Error('Invalid conflict evidence')
        const key = this.root + 'conflict/' + id
        const keys = [this.root + 'seen/' + id, key, this.root + 'writer']
        const changed = await this.store.update(keys, ([seen, existing, writer]) => {
            if (!active() || existing || !seen || !sameBytes(seen, receipt(prior))) return { result: false }
            const retire = this.retirement(packet.writer, writer)
            const insert: [string, Uint8Array][] = [[key, encode({ prior, packet })], ...retire.insert]
            for (const [ref, bytes] of objects) insert.push([key + '/' + ref, bytes])
            return { ...retire, insert }
        }, { evict: false })
        if (changed) await this.forgetRetired(packet.writer)
    }

    private retirement(writer: string, bytes: Uint8Array | null | undefined, expectedSeq?: number) {
        const current = bytes && this.writerState(bytes)
        if (!bytes || current?.writer !== writer || expectedSeq !== undefined && current.seq !== expectedSeq)
            return { result: false, insert: [] }
        // Pending pre-rotation saves must still be signed by the original
        // writer, even after this profile starts a different writer.
        return {
            result: true, insert: [[this.root + 'retired/' + writer, bytes] as [string, Uint8Array]],
            writes: [[this.root + 'writer', null], [this.authorKey, null]] as Write[],
        }
    }

    // Never clear pending work, even after a cloned profile reused an ID.
    async retireWriter(writer: string, expectedSeq?: number): Promise<void> {
        if (!digest.test(writer)) throw Error('Invalid writer')
        const changed = await this.store.update([this.root + 'writer'], ([bytes]) => this.retirement(writer, bytes, expectedSeq))
        if (changed) await this.forgetRetired(writer)
    }

    private async forgetRetired(writer: string) {
        const prefix = this.outbox + writer + '/', retired = this.root + 'retired/' + writer
        if (this.store instanceof IdbStorage)
            await this.store.removeIf(prefix, [], keys => keys.length ? [] : [retired])
        else if (!(await this.store.keys(prefix)).length) await this.store.delete(retired)
    }

    private objectKey(id: string, isolated = false) {
        if (!digest.test(id)) throw Error('Invalid object ID')
        return this.root + (isolated ? 'checkpoint/' : 'object/') + id
    }

    // Older manifests share the ordinary object cache with queued saves.
    // New snapshots own their bytes so retiring one never requires scanning
    // every saved body or guessing whether an offline edit still needs it.
    async checkpointObject(id: string) {
        const [snapshot, legacy] = await this.store.getPair(this.objectKey(id, true), this.objectKey(id))
        return snapshot ?? legacy
    }

    object(id: string) { return this.store.get(this.objectKey(id)) }

    async objectIds() {
        const prefix = this.root + 'object/'
        return (await this.store.keys(prefix)).map(key => key.slice(prefix.length))
    }

    // The caller verified this checkpoint or asset chunk before caching it.
    // An overlapping response must never overwrite an existing local object.
    async cache(id: string, bytes: Uint8Array) {
        await this.cacheObjects(new Map([[id, bytes]]))
    }

    // An editor opening a checkpoint can lack every chunk of its paper.
    // Either all of them fit together, or quota rollback keeps the books
    // it had open before. Background reads never request an eviction.
    async cacheObjects(newObjects: ReadonlyMap<string, Uint8Array>, paper?: string[]) {
        const missing = Array.from(newObjects, ([id, bytes]) => {
            if (!bytes.length || bytes.length > 4 << 20) throw Error('Invalid local object')
            return [this.objectKey(id), bytes] as const
        })
        const require = paper?.filter(id => !newObjects.has(id)).map(id => this.objectKey(id)) ?? []
        await this.store.update(missing.map(([key]) => key), prior => {
            const insert: [string, Uint8Array][] = []
            for (const [i, [key, bytes]] of missing.entries()) {
                const held = prior[i]
                if (!held) insert.push([key, bytes])
                else if (!sameBytes(held, bytes)) throw Error('Conflicting local object')
            }
            return { result: undefined, require, insert, writes: insert.length ? [[this.epoch, random()]] : [] }
        }, { evict: !!paper })
    }

    private writeObjects(writes: Write[], needed: Set<string>, objects?: ReadonlyMap<string, Uint8Array>) {
        if (objects) for (const [id, bytes] of objects) {
            if (!needed.delete(id) || !bytes.length || bytes.length > 4 << 20) throw Error('Invalid local object')
            writes.push([this.objectKey(id), bytes])
        }
        return [...needed].map(id => this.objectKey(id))
    }

    static async pendingStreams(store: KeyValueStorage) {
        const streams = new Set<string>()
        for (const key of await store.keys(queue)) {
            const stream = key.slice(queue.length, queue.length + 32)
            if (scope.test(stream) && key[queue.length + 32] === '/') streams.add(stream)
        }
        return [...streams].sort()
    }

    // The opaque owner locates a draft's notebook without opening every
    // catalogue. It is only a hint. The current encrypted catalogue must
    // still authorize this exact private branch before an upload.
    private marker(save: Save) {
        return encode(this.owner ? [save.seal, this.owner] : save.seal)
    }

    static async outboxes(store: KeyValueStorage) {
        const main = new Set<string>(), branches = new Map<string, Set<string>>()
        const damaged = new Set<string>()
        await store.visit(queue, null, (key, bytes) => {
            const stream = key.slice(0, 32)
            // Leave an unreadable marker in place and report it to the
            // owner. Other notebooks still need a chance to reconnect.
            let marker: unknown
            try { marker = decode(bytes) } catch { /* checked below */ }
            const draft = Array.isArray(marker) ? marker : undefined
            const seal = draft ? draft[0] : marker
            if (!scope.test(stream) || key[32] !== '/' || typeof seal !== 'string' || !/^[0-9a-f]{128}$/.test(seal) ||
                draft && (draft.length !== 2 || typeof draft[1] !== 'string' || !digest.test(draft[1]))) {
                damaged.add(stream)
                return
            }
            if (!draft) {
                main.add(stream)
                return
            }
            const owner: string = draft[1]
            let drafts = branches.get(owner)
            if (!drafts) branches.set(owner, drafts = new Set())
            drafts.add(stream)
        }, { compact: true })
        return { main, branches, damaged: damaged.size }
    }

    pending() { return this.read(true) }
    saved(held?: (proof: Receipt) => boolean) { return this.read(false, held) }

    private async read(pending: boolean, held?: (proof: Receipt) => boolean) {
        const prefix = this.root + 'save/'
        const result: Save[] = []
        await this.store.visit(pending ? this.outbox : prefix, pending ? prefix : null, (id, row, linked) => {
            const data = pending ? linked : row
            if (!data) throw Error('Missing local save')
            const save: Save = decode(data)
            if (checkSave(save) !== id || pending && !sameBytes(row, this.marker(save))) throw Error('Invalid local save')
            result.push(save)
        }, held && { known: { prefix: this.root + 'seen/', includes: (id, row) => held(proof(id, row)) } })
        return result
    }

    // Logical commitments survive eviction. Include local pending saves so
    // callers can verify remote coverage after subtracting the exact outbox.
    async receipts() {
        const result: Receipt[] = []
        await this.store.visit(this.root + 'seen/', null, (id, row) => {
            result.push(proof(id, row))
        }, { compact: true })
        return result
    }

    async ack(save: Save) {
        return (await this.ackMany([save])) === 1
    }

    // The destination has confirmed these exact saves and resources. A
    // racing tab can still remove or reseal any individual marker. Bound
    // each transaction so an interrupted drain leaves a retryable suffix.
    async ackMany(saves: readonly Save[]) {
        let count = 0
        const limit = 128
        try {
            for (let at = 0; at < saves.length; at += limit) {
                const keys: string[] = []
                const writers = new Map<string, number>()
                const rows = saves.slice(at, at + limit).map(save => {
                    const id = checkSave(save), writer = save.writer
                    if (!writers.has(writer)) {
                        writers.set(writer, keys.length)
                        keys.push(this.root + 'retired/' + writer)
                    }
                    const index = keys.length
                    keys.push(this.outbox + id, this.root + 'seen/' + id)
                    const { seq, commitment, signature } = save
                    return { index, marker: this.marker(save), proof: { writer, seq, commitment, signature } }
                })
                const { removed, retired } = await this.store.update(keys, values => {
                    const removed = new Set<string>()
                    const retired = new Set<string>()
                    for (const { index, marker, proof } of rows) {
                        if (!sameBytes(values[index]!, marker) || !sameBytes(values[index + 1]!, receipt(proof))) continue
                        removed.add(keys[index]!)
                        if (values[writers.get(proof.writer)!]) retired.add(proof.writer)
                    }
                    const writes: Write[] = [...removed].map(key => [key, null])
                    return { result: { removed: writes.length, retired }, writes }
                })
                count += removed
                for (const writer of retired) await this.forgetRetired(writer)
            }
            return count
        } finally {
            if (count) notifyBrowser(this.store, 'size')
        }
    }

    // Rewrap only the exact, still-unaccepted packet. Never consume a new
    // sequence, advance a native clock or acknowledge the old representation.
    async retry<T extends Sealed>(save: Save, reseal: (seed: string) => T) {
        const id = checkSave(save)
        const marker = this.outbox + id, body = this.root + 'save/' + id
        const keys = [marker, body, this.root + 'seen/' + id, this.root + 'writer', this.root + 'retired/' + save.writer]
        return this.store.update<T | undefined>(keys, ([pending, bytes, seen, active, retired]) => {
            if (!pending || !sameBytes(pending, this.marker(save))) return { result: undefined }
            const stored: Save | undefined = bytes && decode(bytes)
            if (!stored || checkSave(stored) !== id || stored.seal !== save.seal ||
                stored.generation !== save.generation || !sameBytes(seen!, receipt(stored)) || !sameBytes(seen!, receipt(save)))
                throw Error('Invalid pending save')
            const source = retired ?? active
            const writer = source && this.writerState(source)
            if (!writer || writer.writer !== save.writer || writer.seq < save.seq) throw Error('Missing original writer')
            const result = reseal(writer.seed)
            const next = result.save
            if (checkSave(next) !== id || next.sealer !== writer.writer || next.generation <= stored.generation ||
                next.seal === stored.seal || !sameBytes(receipt(next), seen!)) throw Error('Invalid replacement save')
            const writes: Write[] = [[body, encode(next)], [marker, this.marker(next)], [this.epoch, random()]]
            const require = this.writeObjects(writes, new Set(next.objects), result.objects)
            return { result, writes, require }
        })
    }

    async receive(saves: Save[], objects?: ReadonlyMap<string, Uint8Array>,
        { evict = true, repair, listing }: {
            evict?: boolean
            repair?: Uint8Array | undefined
            listing?: { epoch: Uint8Array; active(): boolean }
        } = {}) {
        const rows = new Map<string, Save>()
        const declared = new Set<string>()
        for (const save of saves) {
            const id = checkSave(save)
            for (const ref of save.objects) declared.add(ref)
            const prior = rows.get(id)
            if (prior && !sameBytes(receipt(prior), receipt(save))) throw Error('Conflicting save ID')
            if (!prior || save.generation > prior.generation) rows.set(id, save)
        }
        if (objects) for (const ref of objects.keys()) if (!declared.has(ref)) throw Error('Invalid local object')
        const keys = [...rows.keys()].flatMap(id => [
            this.root + 'seen/' + id, this.root + 'save/' + id, this.outbox + id,
        ])
        const epoch = random()
        if (listing) keys.push(this.epoch)
        if (repair) keys.push(this.holdKey)
        const changed = await this.store.update(keys, before => {
            if (listing && (!listing.active() || !sameBytes(listing.epoch, before[rows.size * 3]!))) return { result: false }
            if (repair && !sameBytes(repair, before.at(-1)!)) throw Error('Comparison changed')
            const writes: Write[] = []
            const refs = new Set<string>()
            let index = 0
            for (const save of rows.values()) {
                const seen = before[index], prior = before[index + 1], sending = before[index + 2]
                const proof = receipt(save)
                if (seen && !sameBytes(seen, proof)) throw Error('Conflicting save ID')
                if (!seen) writes.push([keys[index]!, proof])
                // An older relay reply cannot displace a newer generation or
                // replace an exact sealed retry still owed by another tab.
                let generation = -1
                if (prior && !sending) {
                    try {
                        const parsed = decode(prior)?.generation
                        if (!counter(parsed)) throw Error('Invalid local generation')
                        generation = parsed
                    } catch (error) {
                        // Only a verified replay of the very same signed
                        // commitment may repair an unreadable cached body.
                        if (!repair || !seen) throw error
                    }
                }
                if (repair && (sending || generation > save.generation)) throw Error('A newer edit is pending')
                if (!prior || !sending && (generation < save.generation || repair && generation === save.generation)) {
                    writes.push([keys[index + 1]!, encode(save)])
                    for (const id of save.objects) refs.add(id)
                }
                index += 3
            }
            // Racing tabs can verify the same download independently.
            // Never rewrite an existing body or its objects on a duplicate.
            if (!writes.length) return { result: false }
            const needed = objects && new Map([...objects].filter(([id]) => refs.has(id)))
            const require = this.writeObjects(writes, refs, needed)
            writes.push([this.epoch, epoch])
            return { result: true, writes, require }
        }, { evict })
        // A received save invalidates local pixels but creates no outbox.
        // Hidden siblings must not treat every download as a new upload.
        if (changed && !repair && !listing) notifyBrowser(this.store, 'received')
        return changed ? epoch : undefined
    }

    private manifests(bytes: Uint8Array | null) {
        const list: Checkpoint[] = bytes ? decode(bytes) : []
        if (!Array.isArray(list) || list.some(row => row.isolated !== undefined && row.isolated !== true ||
            !digest.test(row.id) || !Array.isArray(row.objects) ||
            row.objects.length > 4096 || row.objects.some(id => id === row.id || !digest.test(id))))
            throw Error('Invalid checkpoint index')
        return list
    }

    async checkpoints(): Promise<string[]> {
        return this.manifests(await this.store.get(this.root + 'checkpoints')).map(row => row.id)
    }

    get holdKey() { return this.root + 'disagreement' }
    get repairKey() { return this.root + 'repaired' }
    get verifierKey() { return this.root + 'verifier' }
    get readyKey() { return this.root + 'ready' }

    // Reserve the ability to record a conflict before contacting a peer.
    // Even when IndexedDB can no longer write one byte, it can delete this
    // marker. A verifier without its marker always needs another replay.
    async interrupted() {
        const [seed, ready] = await this.store.getPair(this.verifierKey, this.readyKey)
        return !!seed && !ready
    }

    // The nonce identifies this comparison. A late reply in another tab
    // cannot release a newer hold. The bytes themselves carry no file data.
    async hold(expected: Uint8Array | null = null, repair?: Uint8Array | null) {
        const token = random()
        const keys = [this.holdKey, this.repairKey]
        await this.store.update(keys, ([current, repaired]) => {
            if (!sameBytes(expected, current!) || repair !== undefined && !sameBytes(repair, repaired!))
                throw Error('Comparison changed')
            return { result: undefined, writes: [[this.holdKey, token]] }
        }, { evict: false }).catch(async error => {
            if (!expected && error?.name === 'QuotaExceededError') {
                await this.store.update([...keys, this.verifierKey], ([held, prior, verifier]) => {
                    if (held || !verifier || repair !== undefined && !sameBytes(repair, prior!))
                        return { result: undefined }
                    return { result: undefined, writes: [[this.readyKey, null], [this.epoch, null]] }
                }, { evict: false })
                notifyBrowser(this.store, 'content')
            }
            throw error
        })
        notifyBrowser(this.store, 'content')
        return token
    }

    async release(token: Uint8Array, current: () => boolean) {
        // No snapshot can be installed while this comparison is held.
        // Only inspect this stream's dedicated snapshot keys on repair.
        const snapshots = await this.store.keys(this.root + 'checkpoint/')
        return this.store.update([this.holdKey], ([prior]) => {
            if (!prior || !sameBytes(token, prior) || !current()) return { result: false }
            // A verified replay has already cached the original saves.
            // Leave legacy shared objects to the ordinary guarded prune.
            const writes: Write[] = [[this.holdKey, null], [this.repairKey, token], [this.readyKey, token],
                [this.root + 'checkpoints', null], [this.epoch, random()]]
            for (const key of snapshots) writes.push([key, null])
            return { result: true, writes }
        }, { evict: false })
    }

    // Snapshot pieces can be shared with the other generation. Legacy
    // objects live alongside original saves and are only pruned separately.
    private retire(prior: Checkpoint[], next: Checkpoint[], writes: Write[]) {
        const retired = new Set(prior.filter(row => row.isolated).flatMap(row => [row.id, ...row.objects]))
        for (const row of next) {
            retired.delete(row.id)
            for (const ref of row.objects) retired.delete(ref)
        }
        for (const ref of retired) writes.push([this.objectKey(ref, true), null])
    }

    async forgetCheckpoint(id: string, expected: Uint8Array | null, repair: Uint8Array | null) {
        const key = this.root + 'checkpoints'
        return this.store.update([key, this.epoch, this.holdKey, this.repairKey, this.verifierKey, this.readyKey],
            ([bytes, epoch, held, repaired, seed, ready]) => {
                if (held || !sameBytes(expected, epoch!) || !sameBytes(repair, repaired!) || seed && !ready)
                    return { result: undefined }
                const prior = this.manifests(bytes!)
                const next = prior.filter(row => row.id !== id)
                if (next.length === prior.length) return { result: expected }
                const updated = random()
                const writes: Write[] = [[this.epoch, updated], [key, next.length ? encode(next) : null]]
                this.retire(prior, next, writes)
                return { result: updated, writes }
            }, { evict: false })
    }

    async checkpoint(id: string, data: Uint8Array, objects?: ReadonlyMap<string, Uint8Array>,
        repair: Uint8Array | null = null, expected?: Uint8Array | null, superseded?: string) {
        const key = this.root + 'checkpoints'
        if (!data.length || data.length > 4 << 20) throw Error('Invalid checkpoint manifest')
        const keys = [key, this.holdKey, this.repairKey, this.verifierKey, this.readyKey, this.epoch]
        await this.store.update(keys, ([bytes, held, repaired, seed, ready, epoch]) => {
            if (held || !sameBytes(repaired!, repair) || seed && !ready ||
                expected !== undefined && !sameBytes(expected, epoch!)) return { result: undefined }
            const prior = this.manifests(bytes!)
            const refs = [...(objects?.keys() ?? [])].filter(ref => ref !== id).sort()
            if (refs.length > 4096 || objects?.has(id) && !sameBytes(objects.get(id)!, data))
                throw Error('Invalid checkpoint references')
            // Keep one verified fallback. Publish, pin and retire together.
            const next: Checkpoint[] = [{ id, objects: refs, isolated: true }]
            const fallback = prior.find(row => row.id !== id && row.id !== superseded)
            if (fallback) next.push(fallback)
            const writes: Write[] = [[this.epoch, random()], [this.objectKey(id, true), data], [key, encode(next)]]
            if (objects) for (const ref of refs) {
                const bytes = objects.get(ref)!
                if (!bytes.length || bytes.length > 4 << 20) throw Error('Invalid checkpoint object')
                writes.push([this.objectKey(ref, true), bytes])
            }
            this.retire(prior, next, writes)
            return { result: undefined, writes }
        }, { evict: false })
    }

    // Only evict a complete, reverified remote copy. Read the protection
    // sets off the hot path, then compare the epoch in the deleting transaction.
    async prune(confirmed: Save[], idle?: () => boolean, verified?: ReadonlySet<string>): Promise<boolean> {
        const current = await this.store.get(this.epoch)
        const keep = new Set<string>()
        const proofs = new Map(confirmed.map(save => [checkSave(save), save]))
        const pending = new Set(await this.store.keys(this.outbox))
        if (idle && (pending.size || !idle())) return false
        const writes: Write[] = []
        for (const save of await this.saved()) {
            const id = location(save)
            const proof = proofs.get(id)
            const eligible = proof && !pending.has(this.outbox + id) && proof.generation >= save.generation &&
                sameBytes(receipt(proof), receipt(save))
            if (eligible) writes.push([this.root + 'save/' + id, null])
            else for (const obj of save.objects) keep.add(obj)
        }
        for (const row of this.manifests(await this.store.get(this.root + 'checkpoints'))) {
            if (row.isolated) continue
            keep.add(row.id)
            for (const obj of row.objects) keep.add(obj)
        }
        // Includes temporary checkpoint downloads and old representations
        // from a reseal, provided no retained record still depends on them.
        const objects = this.root + 'object/'
        const unreferenced = (names: string[]) => names.filter(name => {
            const id = name.slice(objects.length)
            return !keep.has(id) && (!verified || verified.has(id))
        })
        // Even rewriting a small epoch can fail at quota. A deletion cannot
        // create new dependencies. Every operation that can does change the
        // epoch, which is compared within the deleting transaction.
        if (this.store instanceof IdbStorage) {
            const [seed, ready] = await this.store.getPair(this.verifierKey, this.readyKey)
            if (seed && !ready) return false
            return this.store.removeIf(objects, [[this.epoch, current], [this.holdKey, null],
                [this.verifierKey, seed], [this.readyKey, ready]], names =>
                idle && !idle() ? [] : [...writes.map(([key]) => key), ...unreferenced(names)])
        }
        for (const name of unreferenced(await this.store.keys(objects))) writes.push([name, null])
        if (!writes.length) return false
        return this.store.update([this.epoch, this.holdKey, this.verifierKey, this.readyKey], ([seen, held, seed, ready]) =>
            !held && !(seed && !ready) && sameBytes(current, seen!)
            ? { result: true, writes: [...writes, [this.epoch, random()]] }
            : { result: false })
    }
}
