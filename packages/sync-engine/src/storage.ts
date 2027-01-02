/**
 * Persistence backends for the local-first store: MemoryStorage for
 * tests/SSR, IdbStorage for the browser (no deps).
 */

type Mutation = readonly [key: string, bytes: Uint8Array | null]
export type StoragePair = readonly [Uint8Array | null, Uint8Array | null]
type Visit = (suffix: string, record: Uint8Array, linked: Uint8Array | null) => void
type Known = { prefix: string; includes(suffix: string, proof: Uint8Array): boolean }
type VisitOptions = { known?: Known; compact?: boolean; only?: string }
type WriteOptions = {
    evict?: boolean
    /** A likely repeat. Backends can always perform the original write. */
    compare?: string | undefined
}

// The callback runs synchronously in a single read/write transaction. An
// aborted transaction may be retried, so publish results only on resolution.
type Change<T> = (values: readonly (Uint8Array | null)[]) => {
    result: T
    writes?: readonly Mutation[]
    insert?: readonly (readonly [string, Uint8Array])[]
    require?: readonly string[]
}

function plan<T>(change: Change<T>, values: (Uint8Array | null)[]) {
    const { result, writes = [], insert = [], require = [] } = change(values)
    const names = new Set<string>()
    for (const [key] of [...writes, ...insert]) {
        if (!key || names.has(key)) throw Error('Duplicate atomic write')
        names.add(key)
    }
    return { result, writes, insert, require }
}

type Restore = () => Promise<void>
type SaveCommit = {
    onFailure?: Restore[] | undefined
    strict?: boolean
    optional?: boolean
    expected: StoragePair
    checkpoint: readonly [Mutation, Mutation]
    writes: readonly Mutation[]
    mayWrite: () => boolean
}
type SaveResult = 'committed' | 'conflict' | 'inactive'

export function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

function validateSave({ checkpoint, writes }: SaveCommit): void {
    const keys = [...checkpoint, ...writes].map(([key]) => key)
    if (checkpoint.length !== 2 || !keys.every(Boolean) || new Set(keys).size !== keys.length) {
        throw new Error('Invalid atomic save checkpoint')
    }
}

export interface KeyValueStorage {
    get(key: string): Promise<Uint8Array | null>
    set(key: string, value: Uint8Array): Promise<void>
    /** Read the matching values from one committed checkpoint. */
    getPair(first: string, second: string): Promise<StoragePair>
    /** Scan one prefix and its corresponding records in a single snapshot.
     * With only, visit the given suffix if it is the sole entry in the prefix.
     * Optional compact proofs let the caller skip records it already holds. */
    visit(prefix: string, linked: string | null, receive: Visit, options?: VisitOptions): Promise<void>
    update<T>(keys: readonly string[], change: Change<T>, options?: WriteOptions): Promise<T>
    /** Compare both pointers before committing the new values and any related records. */
    commitSave?(commit: SaveCommit): Promise<SaveResult>
    setStrict?(key: string, value: Uint8Array): Promise<void>
    delete(key: string, ...others: string[]): Promise<void>
    keys(prefix: string): Promise<string[]>
}

export class MemoryStorage implements KeyValueStorage {
    private map = new Map<string, Uint8Array>()

    /** Remove transient data between short-lived requests in a single turn. */
    retain(keep: (key: string) => boolean, unless: (key: string) => boolean): void {
        for (const key of this.map.keys()) if (unless(key)) return
        for (const key of this.map.keys()) if (!keep(key)) this.map.delete(key)
    }

    async get(key: string): Promise<Uint8Array | null> {
        const v = this.map.get(key)
        return v ? v.slice() : null
    }
    async set(key: string, value: Uint8Array): Promise<void> {
        this.map.set(key, value.slice())
    }
    setStrict(key: string, value: Uint8Array): Promise<void> {
        return this.set(key, value)
    }
    async getPair(first: string, second: string): Promise<StoragePair> {
        return [this.map.get(first)?.slice() ?? null, this.map.get(second)?.slice() ?? null]
    }
    async visit(prefix: string, linked: string | null, receive: Visit, { known, only }: VisitOptions = {}) {
        const names = [...this.map.keys()].filter(key => key.startsWith(prefix))
        if (only !== undefined && (names.length !== 1 || names[0] !== prefix + only)) return
        for (const name of names.sort()) {
            const suffix = name.slice(prefix.length)
            const proof = known && this.map.get(known.prefix + suffix)
            if (proof && known!.includes(suffix, proof.slice())) continue
            receive(suffix, this.map.get(name)!.slice(), linked ? this.map.get(linked + suffix)?.slice() ?? null : null)
        }
    }
    async update<T>(keys: readonly string[], change: Change<T>): Promise<T> {
        const { result, writes, insert, require } = plan(change, keys.map(key => this.map.get(key)?.slice() ?? null))
        if (insert.some(([key]) => this.map.has(key))) throw new DOMException('Duplicate key', 'ConstraintError')
        if (require.some(key => !this.map.has(key))) throw Error('Missing local object')
        const copies = [...writes, ...insert].map(([key, value]) => [key, value?.slice()] as const)
        for (const [key, value] of copies) {
            if (value) this.map.set(key, value)
            else this.map.delete(key)
        }
        return result
    }
    async commitSave(commit: SaveCommit): Promise<SaveResult> {
        validateSave(commit)
        const { checkpoint, expected, writes, mayWrite } = commit
        if (!mayWrite()) return 'inactive'
        if (!checkpoint.every(([key], i) => sameBytes(this.map.get(key) ?? null, expected[i]!))) {
            return 'conflict'
        }
        const copies = [...checkpoint, ...writes].map(([key, bytes]) => [key, bytes?.slice()] as const)
        for (const [key, bytes] of copies) {
            if (bytes) this.map.set(key, bytes)
            else this.map.delete(key)
        }
        return 'committed'
    }
    async delete(key: string, ...others: string[]): Promise<void> {
        this.map.delete(key)
        for (const other of others) this.map.delete(other)
    }
    async keys(prefix: string): Promise<string[]> {
        return [...this.map.keys()].filter((k) => k.startsWith(prefix))
    }
}

const STORE = 'pages'
const LARGE_BACKING_BYTES = 64 * 1024 * 1024

function storageValue(bytes: Uint8Array): Uint8Array {
    // IndexedDB clones the entire backing buffer of a view. The native
    // serializer can leave a large unused tail after growing its buffer.
    if (bytes.buffer.byteLength >= LARGE_BACKING_BYTES && bytes.byteLength < bytes.buffer.byteLength) {
        return new Uint8Array(bytes)
    }
    return bytes
}

function keyRange(prefix: string) {
    const tail = prefix.charCodeAt(prefix.length - 1)
    return Number.isFinite(tail) && tail < 0xffff
        ? IDBKeyRange.bound(prefix, prefix.slice(0, -1) + String.fromCharCode(tail + 1), false, true)
        : undefined
}

// A committed IDB deletion may still count against the next write. Ask
// the browser to refresh its accounting before creating another large blob.
// The numbers themselves can be padded. The write decides whether it fits.
async function refreshStorageUsage() {
    try { await globalThis.navigator?.storage?.estimate() } catch { /* optional browser API */ }
}

export class IdbStorage implements KeyValueStorage {
    private opening: Promise<IDBDatabase> | undefined

    constructor(private readonly databaseName: string, private readonly disposable?: string) {}

    // Only retry an aborted transaction. The original save compares its
    // pointers and checks the caller is still active on every attempt.
    // A verified eviction can supply a best-effort refill if even removing
    // all eligible books cannot make the incoming packet fit.
    makeRoom?: (only?: string) => Promise<boolean | Restore>

    hold(prefix: string, signal?: AbortSignal) {
        return new Promise<() => void>((ready, reject) => {
            navigator.locks.request(this.databaseName + '/' + prefix, { mode: 'shared', ...signal && { signal } },
                () => new Promise<void>(release => ready(() => release()))).catch(reject)
        })
    }

    whenIdle<T>(prefix: string, work: () => Promise<T>) {
        return navigator.locks.request(this.databaseName + '/' + prefix, { ifAvailable: true },
            lock => lock ? work() : false)
    }

    has(key: string) {
        return this.tx('readonly', store => store.getKey(key)).then(id => id !== undefined)
    }

    // Even a small replacement marker can abort at quota. Recheck the
    // pointers and delete the selected keys together, without any puts.
    removeIf(prefix: string, expected: [string, Uint8Array | null][], select: (names: string[]) => string[]) {
        return this.transaction('readwrite', (store, abort) => {
            const reads = expected.map(([key]) => store.get(key))
            const names = store.getAllKeys(keyRange(prefix))
            let removed = false
            names.onsuccess = () => {
                try {
                    if (!reads.every((r, i) => r.result === undefined ? expected[i]![1] === null :
                        r.result instanceof Uint8Array && sameBytes(r.result, expected[i]![1]))) return
                    for (const key of select(names.result.map(String))) {
                        store.delete(key)
                        removed = true
                    }
                } catch (error) { abort(error) }
            }
            return () => removed
        }, true)
    }

    private get db() {
        if (this.opening) return this.opening
        const opened = new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(this.databaseName, 1)
            req.onupgradeneeded = () => req.result.createObjectStore(STORE)
            req.onblocked = () => reject(Error('Close other tabs and try again'))
            req.onsuccess = () => {
                const db = req.result
                if (this.opening !== opened) return db.close()
                db.onclose = db.onversionchange = () => {
                    db.close()
                    if (this.opening === opened) this.opening = undefined
                }
                resolve(db)
            }
            req.onerror = () => reject(req.error)
        })
        void opened.catch(() => { if (this.opening === opened) this.opening = undefined })
        return this.opening = opened
    }

    private async transaction<T>(
        mode: IDBTransactionMode,
        run: (store: IDBObjectStore, abortWith: (error: unknown) => void) => () => T,
        strict = false, retry: boolean | 'after-eviction' = false, onFailure?: Restore[],
    ): Promise<T> {
        const db = await this.db
        return new Promise<T>((resolve, reject) => {
            const transaction = strict ? db.transaction(STORE, mode, { durability: 'strict' }) : db.transaction(STORE, mode)
            if (strict && transaction.durability !== 'strict') {
                transaction.abort()
                reject(new Error('This browser cannot confirm strict local storage'))
                return
            }
            transaction.onabort = () => {
                const error = transaction.error ?? new DOMException('Storage transaction aborted', 'AbortError')
                if (error.name !== 'QuotaExceededError' || !retry) return reject(error)
                // One bounded retry if quota still lagged the deletion.
                if (retry === 'after-eviction') {
                    resolve(refreshStorageUsage().then(() => this.transaction(mode, run, strict, true, onFailure)))
                    return
                }
                // Drop replaceable cache entries before evicting any verified pages,
                // even when the editor is offline.
                const discard = this.disposable ? this.removeIf(this.disposable, [], keys => keys) : Promise.resolve(false)
                resolve(discard.then(async freed => {
                    const room = freed || await this.makeRoom?.().catch(() => false)
                    if (!room) throw error
                    if (typeof room === 'function') onFailure?.push(room)
                    try {
                        await refreshStorageUsage()
                        return await this.transaction(mode, run, strict, 'after-eviction', onFailure)
                    } catch (failure) {
                        if (!onFailure && typeof room === 'function') await room().catch(() => {})
                        throw failure
                    }
                }))
            }
            let readResult: () => T
            const abortWith = (error: unknown) => {
                retry = false
                reject(transaction.error ?? error)
                try { transaction.abort() } catch { /* already inactive */ }
            }
            try {
                readResult = run(transaction.objectStore(STORE), abortWith)
            } catch (error) {
                abortWith(error)
                return
            }
            // Request success can still be followed by a transaction abort.
            transaction.oncomplete = () => resolve(readResult())
        })
    }

    private tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
        return this.transaction(mode, (store) => {
            const request = run(store)
            return () => request.result
        })
    }

    private readBytes(value: unknown): Uint8Array | null {
        return value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : null
    }

    async get(key: string): Promise<Uint8Array | null> {
        const v = await this.tx<unknown>('readonly', (s) => s.get(key) as IDBRequest<unknown>)
        return this.readBytes(v)
    }
    async set(key: string, value: Uint8Array): Promise<void> {
        await this.tx('readwrite', (s) => s.put(storageValue(value), key))
    }

    // Consume in request order, with just one read ahead. A single
    // encrypted attachment can be 32 MiB, so avoid buffering a batch.
    readBatch(keys: string[], receive: (bytes: Uint8Array | null, index: number) => void) {
        return this.transaction('readonly', (store, abort) => {
            const load = (i: number) => {
                if (i >= keys.length) return
                const req = store.get(keys[i]!)
                req.onsuccess = () => {
                    try {
                        receive(this.readBytes(req.result), i)
                        load(i + 2)
                    } catch (error) { abort(error) }
                }
            }
            load(0)
            load(1)
            return () => {}
        })
    }

    getPair(first: string, second: string): Promise<StoragePair> {
        return this.transaction('readonly', (store) => {
            const firstRequest = store.get(first)
            const secondRequest = store.get(second)
            return () => [this.readBytes(firstRequest.result), this.readBytes(secondRequest.result)]
        })
    }
    // Discovering an outbox and fetching its records in separate transactions
    // lets an intervening acknowledgement and eviction remove their contents.
    visit(prefix: string, linked: string | null, receive: Visit, { known, compact, only }: VisitOptions = {}) {
        return this.transaction('readonly', (store, abort) => {
            const range = keyRange(prefix)
            const request = store.getAllKeys(range, range && only !== undefined ? 2 : undefined)
            let names: string[]
            const load = (index: number) => {
                if (index >= names.length) return
                const key = names[index]!
                const suffix = key.slice(prefix.length)
                const record = store.get(key)
                const paired = linked ? store.get(linked + suffix) : null
                const last = paired ?? record
                last.onsuccess = () => {
                    try {
                        if (only !== undefined && range &&
                            (request.result.length !== 1 || request.result[0] !== key)) return
                        const bytes = this.readBytes(record.result)
                        if (!bytes) throw Error('Invalid local record')
                        receive(suffix, bytes, this.readBytes(paired?.result))
                        load(index + 2)
                    } catch (error) { abort(error) }
                }
            }
            // The key query runs first in this snapshot. Queue the known
            // marker and body in the same turn, without a per-save scan.
            if (only !== undefined && range && !known) {
                names = [prefix + only]
                load(0)
                return () => {}
            }
            request.onsuccess = () => {
                try {
                    names = request.result.map(String).filter(key => key.startsWith(prefix))
                    if (only !== undefined && (names.length !== 1 || names[0] !== prefix + only)) return
                    const start = () => { load(0); load(1) }
                    if (!(known || compact && !linked) || !names.length) return start()
                    // Check small proofs in batches. A checkpoint can cover
                    // thousands of large records, with a hole at any position.
                    const needed: string[] = []
                    const check = (from: number) => {
                        const batch = names.slice(from, from + 128)
                        const suffixes = batch.map(key => key.slice(prefix.length))
                        const base = known?.prefix ?? prefix
                        const range = IDBKeyRange.bound(base + suffixes[0], base + suffixes.at(-1))
                        const ids = known && store.getAllKeys(range, batch.length)
                        const values = store.getAll(range, batch.length)
                        values.onsuccess = () => {
                            try {
                                if (known && ids) {
                                    // Compaction can leave extra proofs in the
                                    // range. Read any unpaired body in full.
                                    const proofs = new Map(ids.result.map((id, i) => [id, this.readBytes(values.result[i])]))
                                    for (const [i, suffix] of suffixes.entries()) {
                                        const proof = proofs.get(base + suffix)
                                        if (!proof || !known.includes(suffix, proof)) needed.push(batch[i]!)
                                    }
                                } else {
                                    for (const [i, suffix] of suffixes.entries()) {
                                        const record = this.readBytes(values.result[i])
                                        if (!record) throw Error('Invalid local record')
                                        receive(suffix, record, null)
                                    }
                                }
                                if (from + batch.length < names.length) return check(from + batch.length)
                                names = needed
                                start()
                            } catch (error) { abort(error) }
                        }
                    }
                    check(0)
                } catch (error) { abort(error) }
            }
            return () => {}
        })
    }
    update<T>(keys: readonly string[], change: Change<T>, { evict = true, compare }: WriteOptions = {}): Promise<T> {
        return this.transaction('readwrite', (store, abort) => {
            const reads = keys.map(key => store.get(key))
            let value: T
            const apply = () => {
                try {
                    const { result, writes, insert, require } = plan(change, reads.map(read => {
                        if (read.result === undefined) return null
                        const bytes = this.readBytes(read.result)
                        if (!bytes) throw Error('Invalid local record')
                        return bytes
                    }))
                    for (const key of require) {
                        const exists = store.getKey(key)
                        exists.onsuccess = () => {
                            if (exists.result === undefined) abort(Error('Missing local object'))
                        }
                    }
                    for (const [key, bytes] of insert) store.add(storageValue(bytes), key)
                    for (const [key, bytes] of writes) {
                        if (!bytes) store.delete(key)
                        else if (key !== compare) store.put(storageValue(bytes), key)
                        else {
                            // Keep the check and repair in this same transaction.
                            // Neither a past write nor key existence proves the
                            // bytes survived eviction, damage or another tab.
                            const next = new Uint8Array(bytes)
                            const prior = store.get(key)
                            prior.onsuccess = () => {
                                try {
                                    if (!sameBytes(this.readBytes(prior.result), next)) store.put(next, key)
                                } catch (cause) { abort(cause) }
                            }
                        }
                    }
                    value = result
                } catch (cause) { abort(cause) }
            }
            if (reads.length) reads.at(-1)!.onsuccess = apply
            else apply()
            return () => value
        }, true, evict)
    }
    async commitSave(commit: SaveCommit): Promise<SaveResult> {
        validateSave(commit)
        return this.transaction('readwrite', (store, abortWith) => {
            const { checkpoint, expected, writes, mayWrite } = commit
            let result: SaveResult = 'inactive'
            const reads = checkpoint.map(([key]) => store.get(key))
            reads[1]!.onsuccess = () => {
                try {
                    if (!mayWrite()) return
                    if (!reads.every((read, i) => {
                        const bytes = this.readBytes(read.result)
                        return (read.result === undefined || bytes !== null) && sameBytes(bytes, expected[i]!)
                    })) {
                        result = 'conflict'
                        return
                    }
                    // The verified checkpoint may already hold a large import.
                    // Writing it again can consume twice its size against quota.
                    const changed = checkpoint.filter(([, value], i) => value !== expected[i])
                    for (const [key, bytes] of [...changed, ...writes]) {
                        if (bytes) store.put(storageValue(bytes), key)
                        else store.delete(key)
                    }
                    result = 'committed'
                } catch (error) { abortWith(error) }
            }
            return () => result
        }, commit.strict, !commit.optional, commit.onFailure)
    }
    async setStrict(key: string, value: Uint8Array, onFailure?: Restore[]): Promise<void> {
        await this.transaction('readwrite', store => {
            store.put(value, key)
            return () => {}
        }, true, true, onFailure)
    }
    async delete(key: string, ...others: string[]): Promise<void> {
        await this.transaction('readwrite', (store) => {
            store.delete(key)
            for (const other of others) store.delete(other)
            return () => {}
        })
    }
    async keys(prefix: string): Promise<string[]> {
        const all = await this.tx<IDBValidKey[]>('readonly', (s) => s.getAllKeys(keyRange(prefix)))
        return all.map(String).filter((k) => k.startsWith(prefix))
    }
}
