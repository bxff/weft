import { browserTab } from './trusted-browser'
import { clerkEnabled, getAuthToken, guardedBearer, guardedPageScope, offlineLibraryScope, selfHostExpiry, watchGuardedPageScope, type GuardedPageScope } from './auth'

export interface AccessEntry {
    id: string
    label: string
    preview: string
    createdAt: number
    lastUsedAt: number | null
}

export type Access = ReturnType<typeof accessFor>

export function watchAccess(change: (next?: Access) => void, { library = false } = {}) {
    // Never change a key-only view into an authenticated editor mid-save.
    let localOnly = library && !navigator.onLine && (clerkEnabled() || selfHostExpiry() <= Date.now())
    let binding = localOnly ? offlineLibraryScope()?.key : undefined
    const lifetime = new AbortController()
    let expiry: ReturnType<typeof setTimeout> | undefined
    let selected: Access | undefined
    let ready = false
    function select() {
        if (lifetime.signal.aborted) return
        clearTimeout(expiry)
        let scope = localOnly ? offlineLibraryScope() : guardedPageScope()
        if (localOnly && scope?.key !== binding) scope = null
        if (!localOnly && scope?.owner === 'self-hosted') {
            const remaining = selfHostExpiry() - Date.now()
            if (remaining > 0) expiry = setTimeout(select, Math.min(remaining, 2_000_000_000))
            else if (library && ready && selected && selected.scope.key === scope.key && offlineLibraryScope()?.key === scope.key) {
                // Expiry revokes network access. Keep the current canvas and
                // its pending input alive until the user closes it.
                localOnly = true
                binding = scope.key
                selected = { ...selected, localOnly }
                change(selected)
                return
            } else scope = null
        }
        if (ready && scope?.key === selected?.scope.key) return
        ready = true
        selected?.close()
        // Replacing the scope cancels blocked requests and discards the entire unlocked view.
        selected = scope ? accessFor(scope, library, () => localOnly) : undefined
        change(selected)
    }
    const watch = () => {
        select()
        watchGuardedPageScope(() => {
            select()
            // Modal sign-in stays on this page. Select the account only once
            // the signed session has supplied its issuer and subject.
            if (!localOnly && !selected && clerkEnabled()) void getAuthToken().catch(() => null)
        }, lifetime.signal, localOnly)
    }
    if (typeof BroadcastChannel !== 'undefined') {
        const tabs = new BroadcastChannel('weft-forget')
        tabs.onmessage = event => {
            if (event.data?.sender === browserTab || !selected || selected.scope.key !== event.data?.account) return
            selected.close()
            change(undefined)
        }
        lifetime.signal.addEventListener('abort', () => tabs.close(), { once: true })
    }
    if (localOnly) watch()
    else void getAuthToken().catch(() => null).then(watch)
    return () => { lifetime.abort(); clearTimeout(expiry); selected?.close() }
}

function accessFor(scope: GuardedPageScope, library: boolean, localOnly: () => boolean) {
    const lifetime = new AbortController()
    const valid = () => scope.owner !== 'self-hosted' || selfHostExpiry() > Date.now()
    const current = () => !lifetime.signal.aborted && (localOnly() ? offlineLibraryScope()?.key === scope.key :
        guardedPageScope()?.key === scope.key && (library || valid()))
    const signedIn = () => !localOnly() && valid() && current()
    async function token() {
        const value = signedIn() && await guardedBearer(scope)
        if (!value || !signedIn()) throw Error('Sign in again to manage access.')
        return value
    }

    async function request<T>(path: string, method = 'GET', label?: string, before?: string | null): Promise<T> {
        const response = await fetch(scope.relay + '/api/' + path, {
            method, signal: lifetime.signal, credentials: 'omit', redirect: 'error',
            headers: { authorization: 'Bearer ' + await token(), 'content-type': 'application/json' },
            ...(label !== undefined && { body: JSON.stringify({ label, before }) }),
        })
        if (!response.ok) throw Error(`Access request failed (${response.status})`)
        const result: T = method === 'DELETE' ? undefined as T : await response.json()
        if (!signedIn()) throw Error('Sign in again to manage access.')
        return result
    }

    function pair(): Promise<string>
    function pair(before?: string): Promise<string | null>
    async function pair(before?: string) {
        const result = await request<{ token: string } | { reuse: true }>('pair/encrypted', 'POST', 'Encrypted notebook', before)
        if ('token' in result) return result.token
        if (before && result.reuse === true) return null
        throw Error('Incomplete tablet profile')
    }

    return {
        scope, localOnly: localOnly(), token, current, signedIn, signal: lifetime.signal, close: () => lifetime.abort(),
        devices: () => request<{ devices: AccessEntry[] }>('devices'),
        keys: () => request<{ keys: AccessEntry[] }>('keys'),
        create: (label: string, before: string | null) => request<{ id: string; key: string }>('keys/encrypted', 'POST', label, before),
        pair,
        revoke: (kind: 'device' | 'key', id: string) => request<void>(kind + 's/' + encodeURIComponent(id), 'DELETE'),
    }
}
