import { checkedTiming, listenTimings, type LocalTiming } from '../../../../packages/sync-engine/src/local-timing'

// Separate from notes, keys and outboxes. All databases share origin quota.
// One fixed ring per origin. The private browser epoch is rotated at sign-out
// and belongs only to the control record, never to the rows or download.
const database = 'weft-local-timing'
export const timingLimit = 512
const batchLimit = 64
type Control = { owner: string; generation: string; paused: boolean; next: number }
export type TimingSnapshot = { paused: boolean; rows: LocalTiming[]; limited: boolean }

// Leave space for the signed journal. Estimates are advisory, so the log
// also drops failed batches and never requests eviction or retries a write.
async function roomForTimings() {
    try {
        const { quota, usage } = await navigator.storage.estimate()
        return quota !== undefined && usage !== undefined && quota - usage >= 64 * 1024 * 1024
    } catch { return false }
}

// Read the fence and write the batch in one transaction, including when
// two tabs clear, pause or rotate access while a flush is queued.
function transaction<T>(work: (store: IDBObjectStore, state?: Control) => () => T) {
    return new Promise<T>((resolve, reject) => {
        const open = indexedDB.open(database, 1)
        open.onupgradeneeded = () => open.result.createObjectStore('history')
        let blocked = false
        open.onblocked = () => { blocked = true; reject(Error('History blocked')) }
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            if (blocked) return db.close()
            try {
                const tx = db.transaction('history', 'readwrite')
                const store = tx.objectStore('history')
                const read = store.get('control')
                let result: () => T
                read.onsuccess = () => {
                    try { result = work(store, read.result) }
                    catch (error) {
                        try { tx.abort() } catch { /* Already aborted. */ }
                        reject(error)
                    }
                }
                tx.onabort = () => reject(tx.error ?? Error('History unavailable'))
                tx.oncomplete = () => {
                    try { resolve(result()) }
                    catch (error) { reject(error) }
                }
            } catch (error) { reject(error) }
            finally { db.close() }
        }
    })
}

function channel() {
    try { return new BroadcastChannel(database) }
    catch { return undefined }
}

export async function forgetTimingHistory(epoch: string) {
    const removed = await transaction((store, state) => {
        const matches = state?.owner === epoch
        if (matches) store.clear()
        return () => matches
    })
    if (removed) {
        const tabs = channel()
        tabs?.postMessage('reset')
        tabs?.close()
    }
}

export function openTimingHistory(owner = 'mac', current = () => true) {
    const pending: LocalTiming[] = []
    const subscribers = new Set<() => void>()
    const tabs = channel()
    let generation: string | undefined, paused = false, closed = false, limited = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let writing = false
    let serial = Promise.resolve()
    const notify = () => {
        for (const change of subscribers) {
            try { change() } catch { /* A failed viewer cannot affect editing. */ }
        }
    }

    type Action = 'open' | 'flush' | 'read' | 'clear' | 'pause' | 'resume'
    function run(action: Action) {
        const space = serial.then(() => pending.length && action !== 'open' && action !== 'clear'
            ? roomForTimings() : undefined)
        const task = space.then(room => transaction((store, stored) => {
            let state = stored
            const reset = action === 'clear' || action === 'pause' || action === 'resume'
            if (action !== 'flush' && (closed || !current())) throw Error('History closed')
            if (action === 'open' && state?.owner !== owner) {
                store.clear()
                state = { owner, generation: crypto.randomUUID(), next: 0, paused: false }
                store.put(state, 'control')
            }
            if (!state || state.owner !== owner || !Number.isInteger(state.next) ||
                state.next < 0 || state.next >= timingLimit || typeof state.paused !== 'boolean' ||
                typeof state.generation !== 'string')
                throw Error('History unavailable')
            if (room !== undefined) limited = !room
            if (state.paused || generation !== undefined && generation !== state.generation || action === 'clear' || limited)
                pending.length = 0
            const rows = room ? pending.splice(0) : []
            for (const row of rows) {
                store.put(row, state.next)
                state.next = (state.next + 1) % timingLimit
            }
            if (reset) {
                state.generation = crypto.randomUUID()
                if (action === 'clear') {
                    store.clear()
                    state.next = 0
                } else state.paused = action === 'pause'
            }
            if (reset || rows.length) store.put(state, 'control')
            const snapshot = action === 'read' ? store.getAll(IDBKeyRange.bound(0, timingLimit - 1), timingLimit) : undefined
            const { next, generation: version, paused: stopped } = state
            return () => {
                // Long-lived measurements capture their listener on entry.
                // Invalidate that capture on clear, pause and resume too.
                if (generation !== undefined && generation !== version || stopped !== paused) {
                    pending.length = 0
                    stop()
                    if (!closed && !stopped) stop = listenTimings(row => record(row))
                }
                generation = version
                paused = stopped
                if (!closed && (reset || rows.length)) {
                    tabs?.postMessage(reset ? 'reset' : 'changed')
                    notify()
                }
                const all = snapshot?.result ?? []
                return { paused, limited, rows: [...all.slice(next), ...all.slice(0, next)].reverse()
                    .map(checkedTiming).filter((row): row is LocalTiming => !!row) } satisfies TimingSnapshot
            }
        }))
        serial = task.then(() => {}, () => {})
        return task
    }

    function schedule() {
        if (closed || writing || timer || !pending.length) return
        timer = setTimeout(flush, 250)
    }
    function flush() {
        clearTimeout(timer)
        timer = undefined
        if (writing || !pending.length) return
        writing = true
        void run('flush').catch(() => { pending.length = 0; limited = true }).finally(() => {
            writing = false
            if (closed) flush()
            else schedule()
        })
    }
    function record(value: unknown) {
        if (closed || paused) return
        try {
            const row = checkedTiming(value)
            if (!row) return
            if (pending.length === batchLimit) pending.shift()
            pending.push(row)
            schedule()
        } catch { /* Diagnostics must never reject a save. */ }
    }
    let stop = listenTimings(record)
    const refresh = () => { void run('flush').catch(() => {}).finally(notify) }
    const visibility = () => document.hidden ? flush() : refresh()
    if (tabs) tabs.onmessage = event => event.data === 'reset' ? refresh() : notify()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', flush)
    void run('open').catch(() => { pending.length = 0 })
    return {
        record,
        get recording() { return !closed && !paused },
        get generation() { return generation },
        read: () => run('read'),
        async pause(value: boolean) { await run(value ? 'pause' : 'resume') },
        async clear() { await run('clear') },
        subscribe(change: () => void) {
            subscribers.add(change)
            return () => { subscribers.delete(change) }
        },
        close() {
            if (closed) return
            closed = true
            stop()
            subscribers.clear()
            document.removeEventListener('visibilitychange', visibility)
            window.removeEventListener('pagehide', flush)
            tabs?.close()
            flush()
        },
    }
}

export type TimingHistory = ReturnType<typeof openTimingHistory>
const histories = new WeakMap<AbortSignal, TimingHistory>()

export function browserTimings(access: { signal: AbortSignal; current(): boolean }, epoch: string) {
    const { signal } = access
    if (!epoch || signal.aborted) return
    let history = histories.get(signal)
    if (!history) {
        try { history = openTimingHistory(epoch, access.current) }
        catch { return }
        histories.set(signal, history)
        signal.addEventListener('abort', () => {
            histories.delete(signal)
            history?.close()
        }, { once: true })
    }
    return history
}
