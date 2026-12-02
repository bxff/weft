import type { DocumentInfo } from '@weft/sync-engine'
import { libraryViewScope } from './auth'

/** The same relay, provider, issuer and account own the library's assets. */
export function libraryCacheScope(bearer?: string): string | null {
    try {
        return libraryViewScope(bearer)
    } catch {
        return null
    }
}

export function readCachedDocumentList(scope = libraryViewScope()): DocumentInfo[] | null {
    if (!scope) return null
    try {
        const raw = localStorage.getItem(`weft-docs-cache/${scope}`)
        const docs: unknown = raw ? JSON.parse(raw) : null
        return Array.isArray(docs) ? docs : null
    } catch {
        return null
    }
}

export function cacheDocumentList(scope: string | null, docs: DocumentInfo[]): void {
    if (!scope) return
    try {
        localStorage.setItem(`weft-docs-cache/${scope}`, JSON.stringify(docs))
    } catch {
        // The network response is still usable if cache storage is unavailable.
    }
}

export function clearCachedDocumentList(scope: string | null): void {
    if (!scope) return
    try {
        localStorage.removeItem(`weft-docs-cache/${scope}`)
    } catch {
        // Cache removal is best-effort.
    }
}
