import type { RmTemplate } from '@weft/rm-ink'
import { assetHeadersMatchSelection, authHeaders } from './authedAsset'
import { libraryCacheScope } from './library-cache'
import { apiBase } from './settings'

type PageTemplate = { dsl: RmTemplate } | { url: string }

/** Share the template read between the route and its canvas. */
export function createPageTemplateSource() {
    const reads = new Map<string, { users: number; abort: AbortController; read: ReturnType<typeof readTemplate> }>()
    return (name: string) => {
        let entry = reads.get(name)
        if (!entry) {
            const abort = new AbortController()
            entry = { users: 0, abort, read: readTemplate(name, abort.signal) }
            reads.set(name, entry)
        }
        const active = entry
        active.users++
        return {
            ...active.read,
            release() {
                if (--active.users > 0) return
                reads.delete(name)
                active.abort.abort()
            },
        }
    }
}

export type PageTemplateSource = ReturnType<typeof createPageTemplateSource>

function readTemplate(name: string, signal: AbortSignal) {
    const relay = apiBase()
    let selected = libraryCacheScope()
    let value: PageTemplate | null = null
    const current = () => !signal.aborted && apiBase() === relay && libraryCacheScope() === selected
    const promise = new Promise<PageTemplate | null>((resolve) => {
        let retry: ReturnType<typeof setTimeout> | undefined
        let failures = 0
        signal.addEventListener('abort', () => {
            clearTimeout(retry)
            if (value && 'url' in value) URL.revokeObjectURL(value.url)
            resolve(null)
        }, { once: true })
        const retrySoon = () => {
            if (current() && failures < 2) retry = setTimeout(() => void load(), 750 * 2 ** failures++)
            else resolve(null)
        }
        const load = async () => {
            try {
                if (signal.aborted || apiBase() !== relay) return resolve(null)
                const headers = await authHeaders(relay)
                const scope = libraryCacheScope()
                if ((selected !== null && selected !== scope) || !assetHeadersMatchSelection(headers, scope)) return resolve(null)
                selected = scope
                if (!current()) return resolve(null)
                const response = await fetch(`${relay}/api/templates/${encodeURIComponent(name)}`, { headers, signal })
                if (!current()) return resolve(null)
                if (!response.ok) {
                    if (response.status === 404 || response.status === 429 || response.status >= 500) retrySoon()
                    else resolve(null)
                    return
                }
                if (response.headers.get('content-type')?.includes('json')) {
                    const dsl = (await response.json()) as RmTemplate
                    if (current()) value = { dsl }
                } else {
                    const blob = await response.blob()
                    if (current()) value = { url: URL.createObjectURL(blob) }
                }
                resolve(value)
            } catch (error) {
                if (current()) console.warn('template underlay failed:', error)
                retrySoon()
            }
        }
        void load()
    })
    return { promise, ready: () => current() ? value : null }
}
