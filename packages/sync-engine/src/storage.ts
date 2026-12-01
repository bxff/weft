/**
 * Persistence backends for the local-first store: MemoryStorage for
 * tests/SSR, IdbStorage for the browser (no deps).
 */

export type StorageEntry = readonly [key: string, value: Uint8Array]
type StoragePair = [Uint8Array | null, Uint8Array | null]

export interface KeyValueStorage {
    get(key: string): Promise<Uint8Array | null>
    set(key: string, value: Uint8Array): Promise<void>
    /** Read the matching values from one committed checkpoint. */
    getPair(first: string, second: string): Promise<StoragePair>
    /** Check ownership when starting the atomic write, after any storage wait. */
    setPair(first: StorageEntry, second: StorageEntry, mayWrite?: () => boolean): Promise<void>
    delete(key: string, ...others: string[]): Promise<void>
    keys(prefix: string): Promise<string[]>
    /** Commit both changes together. Required for orphan queue adoption. */
    setAndDelete?(key: string, value: Uint8Array, deleteKey: string): Promise<void>
    /** Atomically consume the exact generation of a deferred edit. A replaced
     *  or missing source must not change either key. Keys must be distinct. */
    consume?(source: StorageEntry, destination: StorageEntry, mayWrite: () => boolean, vacant?: boolean): Promise<boolean>
}

function sameBytes(left: Uint8Array | null, right: Uint8Array): boolean {
    return left !== null && left.length === right.length && left.every((byte, i) => byte === right[i])
}

export class MemoryStorage implements KeyValueStorage {
    private map = new Map<string, Uint8Array>()

    async get(key: string): Promise<Uint8Array | null> {
        const v = this.map.get(key)
        return v ? v.slice() : null
    }
    async set(key: string, value: Uint8Array): Promise<void> {
        this.map.set(key, value.slice())
    }
    async getPair(first: string, second: string): Promise<StoragePair> {
        return [this.map.get(first)?.slice() ?? null, this.map.get(second)?.slice() ?? null]
    }
    async setPair(first: StorageEntry, second: StorageEntry, mayWrite?: () => boolean): Promise<void> {
        if (mayWrite && !mayWrite()) return
        const firstValue = first[1].slice()
        const secondValue = second[1].slice()
        this.map.set(first[0], firstValue)
        this.map.set(second[0], secondValue)
    }
    async delete(key: string, ...others: string[]): Promise<void> {
        this.map.delete(key)
        for (const other of others) this.map.delete(other)
    }
    async setAndDelete(key: string, value: Uint8Array, deleteKey: string): Promise<void> {
        this.map.set(key, value.slice())
        this.map.delete(deleteKey)
    }
    async consume(source: StorageEntry, destination: StorageEntry, mayWrite: () => boolean, vacant = false): Promise<boolean> {
        if (source[0] === destination[0]) throw new Error('Cannot consume into the same key')
        if (!mayWrite() || (vacant && this.map.has(destination[0])) ||
            !sameBytes(this.map.get(source[0]) ?? null, source[1])) return false
        this.map.set(destination[0], destination[1].slice())
        this.map.delete(source[0])
        return true
    }
    async keys(prefix: string): Promise<string[]> {
        return [...this.map.keys()].filter((k) => k.startsWith(prefix))
    }
}

const DB_NAME = 'weft'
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

export class IdbStorage implements KeyValueStorage {
    private db: Promise<IDBDatabase>

    constructor() {
        this.db = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1)
            req.onupgradeneeded = () => req.result.createObjectStore(STORE)
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })
    }

    private async transaction<T>(
        mode: IDBTransactionMode,
        run: (store: IDBObjectStore) => () => T,
    ): Promise<T> {
        const db = await this.db
        return new Promise<T>((resolve, reject) => {
            const transaction = db.transaction(STORE, mode)
            transaction.onabort = () => reject(transaction.error ?? new DOMException('Storage transaction aborted', 'AbortError'))
            let readResult: () => T
            try {
                readResult = run(transaction.objectStore(STORE))
            } catch (error) {
                // A failed request can already have aborted the transaction
                // before a subsequent request throws. Preserve that first cause.
                reject(transaction.error ?? error)
                try { transaction.abort() } catch {}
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
    getPair(first: string, second: string): Promise<StoragePair> {
        return this.transaction('readonly', (store) => {
            const firstRequest = store.get(first)
            const secondRequest = store.get(second)
            return () => [this.readBytes(firstRequest.result), this.readBytes(secondRequest.result)]
        })
    }
    async setPair(first: StorageEntry, second: StorageEntry, mayWrite?: () => boolean): Promise<void> {
        await this.transaction('readwrite', (store) => {
            if (!mayWrite || mayWrite()) {
                store.put(storageValue(first[1]), first[0])
                store.put(storageValue(second[1]), second[0])
            }
            return () => {}
        })
    }
    async delete(key: string, ...others: string[]): Promise<void> {
        await this.transaction('readwrite', (store) => {
            store.delete(key)
            for (const other of others) store.delete(other)
            return () => {}
        })
    }
    async setAndDelete(key: string, value: Uint8Array, deleteKey: string): Promise<void> {
        await this.tx('readwrite', (store) => {
            store.put(storageValue(value), key)
            return store.delete(deleteKey)
        })
    }
    async consume(source: StorageEntry, destination: StorageEntry, mayWrite: () => boolean, vacant = false): Promise<boolean> {
        if (source[0] === destination[0]) throw new Error('Cannot consume into the same key')
        return this.transaction('readwrite', (store) => {
            let consumed = false
            // IndexedDB runs these reads in enqueue order inside this
            // readwrite transaction, so the optional presence check has
            // settled when the source is compared.
            const priorKey = vacant ? store.getKey(destination[0]) : undefined
            const read = store.get(source[0])
            read.onsuccess = () => {
                try {
                    if (!mayWrite() || priorKey?.result !== undefined ||
                        !sameBytes(this.readBytes(read.result), source[1])) return
                    store.put(destination[1], destination[0])
                    store.delete(source[0])
                    consumed = true
                } catch {
                    store.transaction.abort()
                }
            }
            return () => consumed
        })
    }
    async keys(prefix: string): Promise<string[]> {
        const all = await this.tx<IDBValidKey[]>('readonly', (s) => s.getAllKeys())
        return all.map(String).filter((k) => k.startsWith(prefix))
    }
}
