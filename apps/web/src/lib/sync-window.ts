import { getAuthToken, libraryViewScope } from './auth'
import { connection } from './settings'

export type TabletAvailability = 'on-tablet' | 'fetching'
export interface SyncWindow {
    enabled: boolean
    documents: Record<string, TabletAvailability>
    capBytes?: number
    usedBytes?: number
}

const inactive = new Map<string, number>()
const cacheKey = (scope: string) => `weft-sync-window/${scope}`

function parseWindow(value: unknown): SyncWindow {
    if (!value || typeof value !== 'object') throw new Error('Invalid sync window')
    const { enabled, documents, capBytes, usedBytes } = value as Partial<SyncWindow>
    if (typeof enabled !== 'boolean' || !documents || typeof documents !== 'object' || Array.isArray(documents) ||
        Object.values(documents).some(status => status !== 'on-tablet' && status !== 'fetching')) {
        throw new Error('Invalid sync window')
    }
    const size = (bytes: unknown): bytes is number =>
        typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
    return {
        enabled, documents,
        ...(size(capBytes) && { capBytes }),
        ...(size(usedBytes) && { usedBytes }),
    }
}

export function readCachedSyncWindow(scope: string): SyncWindow | null {
    try {
        return parseWindow(JSON.parse(localStorage.getItem(cacheKey(scope)) ?? 'null'))
    } catch {
        return null
    }
}

export function documentAvailability(window: SyncWindow | null, doc: string): TabletAvailability | undefined {
    if (window && Object.hasOwn(window.documents, doc)) return window.documents[doc]
}

async function request(scope: string, path: string, signal: AbortSignal, method = 'GET'): Promise<Response> {
    const relay = connection().cloudUrl
    const token = await getAuthToken()
    const current = () => libraryViewScope() === scope && connection().cloudUrl === relay
    if (!token || !current() || libraryViewScope(token) !== scope) throw new Error('Selection changed')
    const response = await fetch(relay + path, {
        method, signal: AbortSignal.any([signal, AbortSignal.timeout(method === 'POST' ? 30_000 : 5_000)]),
        cache: 'no-store', redirect: 'error', headers: { authorization: 'Bearer ' + token },
    })
    if (signal.aborted || !current()) throw new Error('Selection changed')
    return response
}

export function syncWindowKnownInactive(scope: string): boolean {
    return (inactive.get(scope) ?? 0) > Date.now()
}

export async function readSyncWindow(scope: string, signal: AbortSignal, recheck = false): Promise<SyncWindow | null> {
    if (!recheck && syncWindowKnownInactive(scope)) return { enabled: false, documents: {} }
    const response = await request(scope, '/api/sync-window', signal)
    if (response.status === 404) {
        // Keep the last known window if an enrolled account's relay is
        // downgraded. An unavailable status service cannot reopen its copies.
        if (readCachedSyncWindow(scope)?.enabled) {
            throw new Error('Sync window unavailable')
        }
        inactive.set(scope, Date.now() + 60_000)
        return null
    }
    if (!response.ok) throw new Error('Sync window unavailable')
    const status = parseWindow(await response.json())
    if (signal.aborted || libraryViewScope() !== scope) throw new Error('Selection changed')
    try {
        localStorage.setItem(cacheKey(scope), JSON.stringify(status))
    } catch {
        // The live status still applies when local storage is unavailable.
    }
    if (!status.enabled && !Object.keys(status.documents).length) inactive.set(scope, Date.now() + 60_000)
    else inactive.delete(scope)
    return status
}

export async function fetchFromTablet(scope: string, doc: string, signal: AbortSignal): Promise<'ready' | TabletAvailability> {
    const response = await request(scope, `/api/documents/${encodeURIComponent(doc)}/fetch`, signal, 'POST')
    if (!response.ok && response.status !== 409) throw new Error('Tablet fetch unavailable')
    const { availability } = await response.json()
    if (signal.aborted || libraryViewScope() !== scope) throw new Error('Selection changed')
    if (response.status === 200 && availability === 'ready') return availability
    if (response.status === 202 && availability === 'ready') return 'ready'
    if (response.status === 202 && availability === 'fetching') return availability
    if (response.status === 409 && availability === 'on-tablet') return availability
    throw new Error('Invalid tablet fetch response')
}
