import { idb } from './idb'
import { libraryCacheScope } from './library-cache'
import { openSource } from './sourceFile'

export interface PdfPreview {
    docId: string
    index: number
    data: string
    w: number
    h: number
    isCurrent(): boolean
    fillOfflineCache(signal: AbortSignal): void
}

export async function preparePdfPreview(docId: string, index: number, signal: AbortSignal): Promise<PdfPreview | null> {
    try {
        const scope = libraryCacheScope()
        if (!scope || signal.aborted) return null
        const prefix = `pdfimg4/${scope}/${docId}/${index}/`
        const keys = await idb.keys(prefix)
        if (keys.length !== 1 || signal.aborted || scope !== libraryCacheScope()) return null
        const etag = keys[0]!.slice(prefix.length)
        if (!/^"[a-f0-9]{64}"$/.test(etag)) return null
        const [saved, source] = await Promise.all([
            idb.get(keys[0]!),
            openSource(docId, undefined, { previewEtag: etag, signal }),
        ])
        if (!saved || source.kind !== 'preview' || source.scope !== scope || !source.isCurrent() || signal.aborted) return null
        const { data, w, h } = JSON.parse(new TextDecoder().decode(saved))
        if (typeof data !== 'string' || !data.startsWith('data:image/jpeg;') ||
            !Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) return null
        const image = new Image()
        image.src = data
        await image.decode()
        if (!source.isCurrent() || signal.aborted) return null
        return {
            docId, index, data, w, h,
            isCurrent: () => !signal.aborted && source.isCurrent(),
            fillOfflineCache: source.fillOfflineCache,
        }
    } catch {
        return null
    }
}
