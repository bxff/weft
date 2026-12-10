import { getAuthToken, libraryViewScope } from './auth'
import { apiBase } from './settings'

export class DocumentRequestError extends Error {
    constructor(message: string, readonly status: number) {
        super(message)
    }
}

/** A file chosen in one account must never be uploaded after switching accounts. */
export function importSession(scope: string) {
    const relay = apiBase()
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && apiBase() === relay && libraryViewScope() === scope
    async function request(path: string, init: RequestInit = {}) {
        const token = await getAuthToken()
        if (!current() || !token || libraryViewScope(token) !== scope) throw Error('The selected account changed.')
        const headers = new Headers(init.headers)
        headers.set('authorization', 'Bearer ' + token)
        const response = await fetch(relay + path, { ...init, redirect: 'error', headers, signal: controller.signal })
        if (!current()) {
            await response.body?.cancel()
            throw Error('The selected account changed.')
        }
        if (!response.ok) {
            const detail = await response.json().catch(() => null)
            throw new DocumentRequestError(detail?.error || `The relay returned HTTP ${response.status}.`, response.status)
        }
        return response
    }
    return { request, current, abort: () => controller.abort() }
}

export function importName(file: File) {
    return file.name.replace(/\.(rm|pdf)$/i, '').trim() || 'Imported'
}
