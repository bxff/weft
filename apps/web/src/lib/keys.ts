/**
 * API-key management client. Keys let a third-party app act on the user's
 * notes via the same cloud API. Management calls require a session token: an
 * API key cannot mint/list/revoke keys.
 */
import { clerkEnabled, getAuthToken, guardedBearer, guardedPageScope, selfHostExpiry, watchGuardedPageScope, type GuardedPageScope } from './auth'

export interface AccessEntry {
    id: string
    label: string
    preview: string
    createdAt: number
    lastUsedAt: number | null
}

export type Access = ReturnType<typeof accessFor>

export function watchAccess(change: (next?: Access) => void) {
    const lifetime = new AbortController()
    let expiry: ReturnType<typeof setTimeout> | undefined
    let selected: Access | undefined
    let ready = false
    function select() {
        if (lifetime.signal.aborted) return
        clearTimeout(expiry)
        let scope = guardedPageScope()
        if (scope?.owner === 'self-hosted') {
            const remaining = selfHostExpiry() - Date.now()
            if (remaining <= 0) scope = null
            else expiry = setTimeout(select, Math.min(remaining, 2_000_000_000))
        }
        if (ready && scope?.key === selected?.scope.key) return
        ready = true
        selected?.close()
        // Replacing the scope cancels blocked requests and discards the entire unlocked view.
        selected = scope ? accessFor(scope, () => { ready = false; select() }) : undefined
        change(selected)
    }
    void getAuthToken().catch(() => null).then(() => {
        select()
        watchGuardedPageScope(() => {
            select()
            // Modal sign-in stays on this page. Select the account only once
            // the signed session has supplied its issuer and subject.
            if (!selected && clerkEnabled()) void getAuthToken().catch(() => null)
        }, lifetime.signal)
    })
    return () => { lifetime.abort(); clearTimeout(expiry); selected?.close() }
}

function accessFor(scope: GuardedPageScope, lock: () => void) {
    const lifetime = new AbortController()
    const current = () => !lifetime.signal.aborted && guardedPageScope()?.key === scope.key &&
        (scope.owner !== 'self-hosted' || selfHostExpiry() > Date.now())
    async function token() {
        const value = await guardedBearer(scope)
        if (!value || !current()) throw Error('Sign in again to manage access.')
        return value
    }

    async function request<T>(path: string, method = 'GET', label?: string): Promise<T> {
        const response = await fetch(scope.relay + '/api/' + path, {
            method, signal: lifetime.signal, credentials: 'omit', redirect: 'error',
            headers: { authorization: 'Bearer ' + await token(), 'content-type': 'application/json' },
            ...(label !== undefined && { body: JSON.stringify({ label }) }),
        })
        if (!response.ok) throw Error(`Access request failed (${response.status})`)
        return method === 'DELETE' ? undefined as T : response.json()
    }

    return {
        scope, token, current, lock, signal: lifetime.signal, close: () => lifetime.abort(),
        devices: () => request<{ devices: AccessEntry[] }>('devices'),
        keys: () => request<{ keys: AccessEntry[]; encryptedSync?: boolean; encryptedOnly?: boolean }>('keys'),
        create: (label: string, encrypted: boolean) => request<{ id: string; key: string }>(encrypted ? 'keys/encrypted' : 'keys', 'POST', label),
        pair: async () => (await request<{ token: string }>('pair/encrypted', 'POST', 'Encrypted notebook')).token,
        revoke: (kind: 'device' | 'key', id: string) => request<void>(kind + 's/' + encodeURIComponent(id), 'DELETE'),
    }
}
