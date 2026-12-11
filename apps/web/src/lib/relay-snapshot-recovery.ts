import { guardedBearer, guardedPageScope, libraryViewScope, type GuardedPageScope } from './auth'

const route = '/api/snapshot-recovery'
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export type RelaySnapshotDraft = {
    id: string
    sha256: string
    size: number
    createdAt: number
    reason?: string
}

function isDraft(value: unknown, doc: string, page: string): value is RelaySnapshotDraft {
    if (!value || typeof value !== 'object') return false
    const row = value as Partial<RelaySnapshotDraft> & { doc?: unknown; page?: unknown }
    return row.doc === doc && row.page === page &&
        typeof row.id === 'string' && idPattern.test(row.id) &&
        typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) &&
        typeof row.size === 'number' && Number.isSafeInteger(row.size) && row.size > 0 && row.size <= 32 * 1024 * 1024 &&
        typeof row.createdAt === 'number' && Number.isSafeInteger(row.createdAt) && row.createdAt > 0 && row.createdAt <= 8.64e15
}

export function relaySnapshotRecovery(scope: GuardedPageScope, doc: string, page: string, signal: AbortSignal) {
    const owner = libraryViewScope()
    const pathname = window.location.pathname
    const current = () => !!owner && !signal.aborted && window.location.pathname === pathname &&
        guardedPageScope()?.key === scope.key && libraryViewScope() === owner

    async function request<T>(path: string, method: 'GET' | 'DELETE' | 'POST', parse: (response: Response) => Promise<T>,
        ifMatch?: string): Promise<T | null> {
        if (!current()) return null
        const bearer = await guardedBearer(scope)
        if (!current()) return null
        if (!bearer || libraryViewScope(bearer) !== owner) throw new Error('Snapshot recovery requires a current account session')
        const response = await fetch(`${scope.relay}${path}`, {
            method, signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
            headers: { authorization: `Bearer ${bearer}`, ...(ifMatch && { 'if-match': `"${ifMatch}"` }) },
        })
        if (!current() || libraryViewScope(bearer) !== owner) return null
        const result = await parse(response)
        return current() && libraryViewScope(bearer) === owner ? result : null
    }

    return {
        current,
        list(before?: number) {
            const query = new URLSearchParams({ doc, page })
            if (before !== undefined) query.set('before', String(before))
            return request(`${route}?${query}`, 'GET', async (response): Promise<{
                drafts: RelaySnapshotDraft[]; nextBefore: number | null
            }> => {
                if (response.status === 404) return { drafts: [], nextBefore: null }
                if (!response.ok) throw new Error('Snapshot recovery list unavailable')
                const body = await response.json() as { drafts?: unknown; nextBefore?: unknown } | null
                if (!body || !Array.isArray(body.drafts) || body.drafts.length > 50 ||
                    !body.drafts.every(row => isDraft(row, doc, page)) ||
                    (body.nextBefore !== null && (typeof body.nextBefore !== 'number' ||
                        !Number.isSafeInteger(body.nextBefore) || body.nextBefore <= 0 ||
                        (before !== undefined && body.nextBefore >= before)))) {
                    throw new Error('Invalid snapshot recovery list')
                }
                return { drafts: body.drafts, nextBefore: body.nextBefore }
            })
        },
        download(draft: RelaySnapshotDraft) {
            if (!idPattern.test(draft.id)) throw new Error('Invalid snapshot recovery ID')
            return request(`${route}/${draft.id}`, 'GET', async response => {
                if (response.status !== 200 || response.headers.get('etag') !== `"${draft.sha256}"`) {
                    throw new Error('Snapshot recovery download unavailable')
                }
                const bytes = new Uint8Array(await response.arrayBuffer())
                if (bytes.length !== draft.size) throw new Error('Incomplete snapshot recovery download')
                return bytes
            })
        },
        readCurrent(draft: RelaySnapshotDraft) {
            if (!idPattern.test(draft.id)) throw new Error('Invalid saved draft')
            return request(`${route}/${draft.id}/current`, 'GET', async response => {
                const etag = /^"([a-f0-9]{64})"$/.exec(response.headers.get('etag') ?? '')?.[1]
                if (!response.ok || !etag) return null
                return { etag, bytes: new Uint8Array(await response.arrayBuffer()) }
            })
        },
        restore(draft: RelaySnapshotDraft) {
            if (draft.reason !== 'stock-notebook' || !idPattern.test(draft.id)) throw new Error('Invalid recovery notebook')
            return request(`${route}/${draft.id}/restore`, 'POST', async response => {
                if (!response.ok) throw new Error('Recovery notebook could not be restored')
                const body = await response.json() as { id?: unknown }
                if (typeof body.id !== 'string' || !idPattern.test(body.id)) throw new Error('Invalid restored notebook ID')
                return body.id
            })
        },
        combine(draft: RelaySnapshotDraft, current: string) {
            if (!idPattern.test(draft.id)) throw new Error('Invalid saved draft')
            return request(`${route}/${draft.id}/combine`, 'POST', async response => {
                const body = await response.json() as { id?: unknown; pages?: unknown; error?: unknown } | null
                if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'Couldn’t combine these versions.')
                if (typeof body?.id !== 'string' || !idPattern.test(body.id) || typeof body.pages !== 'number') {
                    throw new Error('Invalid combined notebook')
                }
                return { id: body.id, pages: body.pages }
            }, current)
        },
        remove(draft: RelaySnapshotDraft) {
            if (!idPattern.test(draft.id)) throw new Error('Invalid snapshot recovery ID')
            return request(`${route}/${draft.id}`, 'DELETE', async response => {
                if (response.status !== 204) throw new Error('Snapshot recovery deletion unavailable')
                return true
            })
        },
    }
}
