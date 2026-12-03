import { assetHeadersMatchSelection, authHeaders } from './authedAsset'
import { libraryCacheScope } from './library-cache'
import { apiBase } from './settings'

export async function openRemotePdfPreview(doc: string, page: string, signal: AbortSignal) {
    try {
        const relay = apiBase()
        const selected = libraryCacheScope()
        const headers = await authHeaders(relay)
        const scope = libraryCacheScope()
        if ((selected !== null && selected !== scope) || !assetHeadersMatchSelection(headers, scope)) return null
        const isCurrent = () => !signal.aborted && relay === apiBase() && scope === libraryCacheScope()
        if (!isCurrent()) return null
        const response = await fetch(`${relay}/api/documents/${encodeURIComponent(doc)}/pages/${encodeURIComponent(page)}/pdf-preview`, {
            headers, signal, cache: 'no-store', priority: 'low',
        })
        if (response.status !== 200 || response.headers.get('content-type') !== 'image/jpeg' || !isCurrent()) return null
        const index = Number(response.headers.get('x-weft-pdf-index') ?? -1)
        const w = Number(response.headers.get('x-weft-pdf-width'))
        const h = Number(response.headers.get('x-weft-pdf-height'))
        const etag = response.headers.get('etag')
        if (!etag || !Number.isSafeInteger(index) || index < 0 ||
            !(w > 0 && h > 0 && w <= 100_000 && h <= 100_000)) return null
        const body = await response.blob()
        if (!isCurrent() || body.size > 512 * 1024) return null
        const data = URL.createObjectURL(body)
        const release = () => URL.revokeObjectURL(data)
        signal.addEventListener('abort', release, { once: true })
        try {
            const image = new Image()
            image.src = data
            await image.decode()
            return isCurrent() ? { index, w, h, etag, data, isCurrent } : null
        } catch {
            release()
            signal.removeEventListener('abort', release)
            return null
        }
    } catch {
        return null
    }
}

export type RemotePdfPreview = ReturnType<typeof openRemotePdfPreview>
