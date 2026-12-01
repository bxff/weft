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
    setStrict?(key: string, value: Uint8Array): Promise<void>
    setPairStrict?(first: StorageEntry, second: StorageEntry): Promise<void>
    delete(key: string, ...others: string[]): Promise<void>
    keys(prefix: string): Promise<string[]>
    /** Commit both changes together. Required for orphan queue adoption. */
    setAndDelete?(key: string, value: Uint8Array, deleteKey: string): Promise<void>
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
        strict = false,
    ): Promise<T> {
        const db = await this.db
        return new Promise<T>((resolve, reject) => {
            const transaction = strict ? db.transaction(STORE, mode, { durability: 'strict' }) : db.transaction(STORE, mode)
            if (strict && transaction.durability !== 'strict') {
                transaction.abort()
                reject(new Error('This browser cannot confirm strict local image storage'))
                return
            }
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
    async setStrict(key: string, value: Uint8Array): Promise<void> {
        await this.transaction('readwrite', store => {
            store.put(value, key)
            return () => {}
        }, true)
    }
    async setPairStrict(first: StorageEntry, second: StorageEntry): Promise<void> {
        await this.transaction('readwrite', store => {
            store.put(first[1], first[0])
            store.put(second[1], second[0])
            return () => {}
        }, true)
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
    async keys(prefix: string): Promise<string[]> {
        const tail = prefix.charCodeAt(prefix.length - 1)
        const range = Number.isFinite(tail) && tail < 0xffff
            ? IDBKeyRange.bound(prefix, prefix.slice(0, -1) + String.fromCharCode(tail + 1), false, true)
            : undefined
        const all = await this.tx<IDBValidKey[]>('readonly', (s) => s.getAllKeys(range))
        return all.map(String).filter((k) => k.startsWith(prefix))
    }
}
