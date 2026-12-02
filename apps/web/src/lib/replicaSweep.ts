/**
 * Replica LRU sweep. Each opened page leaves a replica in IndexedDB
 * (`page/{doc}/{page}/base` + `.../state`); on app start, once replicas total
 * more than MAX_BYTES the least-recently-opened are deleted down to
 * TARGET_BYTES.
 *
 * Hard rule: a replica with pending (unpushed) ops or a dirty overlay is
 * never swept, those bytes exist nowhere else (everything else re-bootstraps
 * from the cloud). The pending check reads the state blob fresh at delete
 * time, not from the index.
 *
 * The index (`meta/replica-index`: "doc/page" -> { at, bytes }) is updated on
 * session open (recency) and close (size) so the sweep can total without
 * reading hundreds of MB.
 */
import type { KeyValueStorage } from '@weft/sync-engine'
import { idb } from './idb'

type ReplicaScope = {
    storage: KeyValueStorage
    owner?: string
    current: () => boolean
}
const legacy: ReplicaScope = { storage: idb, current: () => true }
export const replicaLockKey = (key: string, owner?: string) => owner ? `guarded-v1/${owner}/${key}` : key

const INDEX_KEY = 'meta/replica-index'
export const MAX_BYTES = 200 * 1024 * 1024
export const TARGET_BYTES = 150 * 1024 * 1024

interface IndexEntry {
    /** last opened, epoch ms */
    at: number
    /** base + state size at last close (0 = not sized yet) */
    bytes: number
}
type ReplicaIndex = Record<string, IndexEntry>

const decoder = new TextDecoder()
const encoder = new TextEncoder()

// Replicas of pages open right now. The sweep skips these even if the recency
// index hasn't caught up, so it never deletes the replica being edited. Marked
// synchronously by the controller on open/dispose.
const inUse = new Set<string>()
export function markReplicaInUse(doc: string, page: string, owner?: string): void {
    inUse.add(replicaLockKey(`${doc}/${page}`, owner))
}
export function clearReplicaInUse(doc: string, page: string, owner?: string): void {
    inUse.delete(replicaLockKey(`${doc}/${page}`, owner))
}

// Without Web Locks, serialize access within this tab (including the
// in-memory store). A persistent index can also be written in other tabs.
const indexChains = new WeakMap<KeyValueStorage, Promise<unknown>>()
async function withIndex<T>(scope: ReplicaScope, fn: (index: ReplicaIndex) => Promise<T> | T): Promise<T | undefined> {
    const update = async () => {
        if (!scope.current()) return
        const index = await readIndex(scope.storage)
        if (scope.current()) return fn(index)
    }
    const locks = globalThis.navigator?.locks
    if (locks) return locks.request(replicaLockKey('weft-replica-index', scope.owner), update)
    const run = (indexChains.get(scope.storage) ?? Promise.resolve()).then(update)
    indexChains.set(scope.storage, run.catch(() => undefined))
    return run
}

async function readIndex(storage: KeyValueStorage): Promise<ReplicaIndex> {
    try {
        const raw = await storage.get(INDEX_KEY)
        if (!raw) return {}
        return JSON.parse(decoder.decode(raw)) as ReplicaIndex
    } catch {
        return {}
    }
}

async function writeIndex(scope: ReplicaScope, index: ReplicaIndex): Promise<void> {
    if (scope.current()) await scope.storage.set(INDEX_KEY, encoder.encode(JSON.stringify(index)))
}

/** Bump a replica's recency — called when a page session opens. */
export async function noteReplicaOpened(doc: string, page: string, scope = legacy): Promise<void> {
    try {
        await withIndex(scope, async (index) => {
            const key = `${doc}/${page}`
            index[key] = { at: Date.now(), bytes: index[key]?.bytes ?? 0 }
            await writeIndex(scope, index)
        })
    } catch {
        // the index is an optimization; sweep sizes unindexed replicas itself
    }
}

/** Record a replica's final size — called when a page session closes. */
export async function noteReplicaClosed(doc: string, page: string, scope = legacy): Promise<void> {
    try {
        if (!scope.current()) return
        const bytes = await replicaBytes(scope.storage, `${doc}/${page}`)
        await withIndex(scope, async (index) => {
            index[`${doc}/${page}`] = { at: Date.now(), bytes }
            await writeIndex(scope, index)
        })
    } catch {
        // best-effort
    }
}

async function replicaBytes(storage: KeyValueStorage, key: string): Promise<number> {
    const [base, state] = await storage.getPair(`page/${key}/base`, `page/${key}/state`)
    return (base?.length ?? 0) + (state?.length ?? 0)
}

/** True when this replica holds bytes that exist nowhere else. */
async function hasPendingWork(storage: KeyValueStorage, key: string): Promise<boolean> {
    // unflushed ops live under per-author keys: any pending queue on this page
    // is unpushed local work, never sweep it.
    const pending = await storage.keys(`page/${key}/pending/`)
    if (pending.length > 0) return true
    const raw = await storage.get(`page/${key}/state`)
    if (!raw) return false
    try {
        const state = JSON.parse(decoder.decode(raw)) as {
            pendingOps?: unknown[]
            overlayDirty?: boolean
        }
        // legacy pendingOps or an unflushed overlay = bytes nowhere else.
        return (state.pendingOps?.length ?? 0) > 0 || state.overlayDirty === true
    } catch {
        return true // unparseable: assume the worst, keep it
    }
}

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
const version = (value: unknown) => record(value) && Number.isFinite(value.ts) && typeof value.actor === 'string'
const checkpointKeys = new Set(['baseRevision', 'opCursor', 'lastSnapshotSeq', 'relayAuthority', 'overlay', 'overlayDirty', 'pendingOps'])
const shapeKinds = new Set<unknown>(['text', 'geo', 'arrow', 'line', 'draw-native'])
const strictDecoder = new TextDecoder('utf-8', { fatal: true })

/** Only an unambiguous guarded checkpoint is safe to refetch. Keep old,
 *  partial, unrecognized and malformed envelopes for possible recovery. */
function isGuardedCheckpointState(bytes: Uint8Array): boolean {
    const state: unknown = JSON.parse(strictDecoder.decode(bytes))
    if (!record(state) || Object.keys(state).some(key => !checkpointKeys.has(key)) ||
        typeof state.baseRevision !== 'string' ||
        !Number.isSafeInteger(state.opCursor) || Number(state.opCursor) < 0 ||
        !Number.isSafeInteger(state.lastSnapshotSeq) || Number(state.lastSnapshotSeq) < 0 ||
        typeof state.relayAuthority !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(state.relayAuthority) ||
        (state.overlayDirty !== undefined && state.overlayDirty !== false) ||
        (state.pendingOps !== undefined && (!Array.isArray(state.pendingOps) || state.pendingOps.length !== 0))) return false
    const overlay = state.overlay
    if (!record(overlay) || Object.keys(overlay).some(key => key !== 'shapes' && key !== 'tombstones') || !Array.isArray(overlay.shapes)) return false
    if (overlay.tombstones !== undefined && (!record(overlay.tombstones) || !Object.values(overlay.tombstones).every(version))) return false
    return overlay.shapes.every(shape => record(shape) && typeof shape.shapeId === 'string' && shapeKinds.has(shape.kind) &&
        'props' in shape && Number.isFinite(shape.x) && Number.isFinite(shape.y) && Number.isFinite(shape.rotation) &&
        (shape.state === 'live' || shape.state === 'detached') && version(shape.version) && typeof shape.renderRevision === 'string' &&
        Array.isArray(shape.rendered) && shape.rendered.every(part => record(part) && typeof part.partKey === 'string' &&
            typeof part.contentHash === 'string' && Array.isArray(part.items) && part.items.every(item =>
                record(item) && typeof item.authorUuid === 'string' && Number.isSafeInteger(item.clock))))
}

export const primaryLockName = (key: string) => 'weft-page:' + key
const useLockName = (key: string) => primaryLockName(key) + '/use'

/** Hold shared access until the route or editor releases the page. */
export async function useReplica(key: string, signal: AbortSignal): Promise<void> {
    const locks = globalThis.navigator?.locks
    if (!locks) return
    await new Promise<void>((acquired, reject) => {
        void locks.request(useLockName(key), { mode: 'shared', signal }, () => {
            acquired()
            if (signal.aborted) return
            return new Promise<void>(release => signal.addEventListener('abort', () => release(), { once: true }))
        }).catch(reject)
    })
}

async function evictIdleReplica(scope: ReplicaScope, key: string): Promise<boolean> {
    const lockKey = replicaLockKey(key, scope.owner)
    const active = () => scope.current() && !inUse.has(lockKey)
    const remove = async () => {
        if (!active()) return false
        if (scope.owner) {
            if (!scope.storage.discardReplica) return false
            const { RmDocument } = await import('@weft/rm-format')
            if (!active()) return false
            return scope.storage.discardReplica(`page/${key}/`, ([base, state]) => {
                // Runs under both leases and the same IndexedDB transaction
                // that checks the pending prefix and deletes the pair.
                if (!active() || !base?.length || !state?.length) return false
                try {
                    if (!isGuardedCheckpointState(state)) return false
                    const { blocks } = RmDocument.parse(base)
                    return blocks.length > 0 && blocks.every(block => block.type !== 'raw')
                } catch { return false }
            })
        }
        if (await hasPendingWork(scope.storage, key) || !active()) return false
        await scope.storage.delete(`page/${key}/base`, `page/${key}/state`)
        return true
    }
    const locks = globalThis.navigator?.locks
    // A persistent cache can be open in another tab. Without Web Locks the
    // browser still manages its own storage quota; only sweep private memory.
    if (!locks) return typeof indexedDB === 'undefined' && await remove()
    return locks.request(useLockName(lockKey), { ifAvailable: true }, use => {
        if (!use) return false
        // Also respect editors opened before shared-use leases were introduced.
        return locks.request(primaryLockName(lockKey), { ifAvailable: true }, primary => primary ? remove() : false)
    })
}

/** Run the sweep. Returns what it removed (for tests/telemetry). */
export async function sweepReplicas(scope = legacy): Promise<{ swept: number; bytes: number }> {
    try {
        return await withIndex(scope, async (index) => {
            // the real replica set, from the store itself (the index may lag)
            const keys = await scope.storage.keys('page/')
            const replicas = new Set<string>()
            for (const k of keys) {
                const m = /^page\/(.+)\/(base|state)$/.exec(k)
                if (m) replicas.add(m[1]!)
            }
            let indexDirty = false
            // drop index rows whose replica is gone; size rows the index missed
            for (const key of Object.keys(index)) {
                if (!replicas.has(key)) {
                    delete index[key]
                    indexDirty = true
                }
            }
            for (const key of replicas) {
                if (!index[key] || index[key].bytes === 0) {
                    index[key] = { at: index[key]?.at ?? 0, bytes: await replicaBytes(scope.storage, key) }
                    indexDirty = true
                }
            }
            let total = Object.values(index).reduce((n, e) => n + e.bytes, 0)
            let swept = 0
            let sweptBytes = 0
            // Guarded DBs share browser origin quota with the legacy DB and
            // other caches. Reclaim only this scope's eligible logical entries;
            // the browser controls its physical compaction and free space.
            let quotaExcess = 0
            if (scope.owner) {
                try {
                    const { usage, quota } = await navigator.storage?.estimate?.() ?? {}
                    if (typeof usage === 'number' && typeof quota === 'number' && quota > 0 && usage > quota * 0.9) {
                        quotaExcess = Math.ceil(usage - quota * 0.8)
                    }
                } catch { /* Keep the ordinary fixed cap if estimates are unavailable. */ }
            }
            const target = Math.min(TARGET_BYTES, Math.max(0, total - quotaExcess))
            if (total > MAX_BYTES || quotaExcess > 0) {
                const oldestFirst = Object.entries(index).sort((a, b) => a[1].at - b[1].at)
                for (const [key, entry] of oldestFirst) {
                    if (total <= target || !scope.current()) break
                    if (!await evictIdleReplica(scope, key)) continue
                    delete index[key]
                    indexDirty = true
                    total -= entry.bytes
                    swept++
                    sweptBytes += entry.bytes
                }
            }
            if (indexDirty) await writeIndex(scope, index)
            return { swept, bytes: sweptBytes }
        }) ?? { swept: 0, bytes: 0 }
    } catch {
        return { swept: 0, bytes: 0 } // a broken sweep must never break the app
    }
}

// A long-lived editor can open many pages. Avoid re-enumerating a scoped
// persistent cache on every route change while still checking after startup.
const lastScopedSweep = new WeakMap<KeyValueStorage, number>()
export async function scheduleScopedReplicaSweep(scope: ReplicaScope): Promise<void> {
    if (!scope.owner || !scope.current()) return
    const now = Date.now()
    const last = lastScopedSweep.get(scope.storage)
    if (last !== undefined && now - last < 60_000) return
    lastScopedSweep.set(scope.storage, now)
    await sweepReplicas(scope)
}
