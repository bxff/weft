/**
 * API-key management client. Keys let a third-party app act on the user's
 * notes via the same cloud API. Management calls require a session token: an
 * API key cannot mint/list/revoke keys.
 */
import { guardedBearer, guardedPageScope, type GuardedPageScope } from './auth'

export interface AccessEntry {
    id: string
    label: string
    preview: string
    createdAt: number
    lastUsedAt: number | null
}

export function accessFor(scope: GuardedPageScope) {
    const lifetime = new AbortController()
    const current = () => !lifetime.signal.aborted && guardedPageScope()?.key === scope.key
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
        scope, token, current, signal: lifetime.signal, close: () => lifetime.abort(),
        devices: () => request<{ devices: AccessEntry[] }>('devices'),
        keys: () => request<{ keys: AccessEntry[]; encryptedSync?: boolean; encryptedOnly?: boolean }>('keys'),
        create: (label: string, encrypted: boolean) => request<{ id: string; key: string }>(encrypted ? 'keys/encrypted' : 'keys', 'POST', label),
        pair: async () => (await request<{ token: string }>('pair/encrypted', 'POST', 'Encrypted notebook')).token,
        revoke: (kind: 'device' | 'key', id: string) => request<void>(kind + 's/' + encodeURIComponent(id), 'DELETE'),
    }
}
