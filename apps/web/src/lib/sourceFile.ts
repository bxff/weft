/**
 * Source-file (PDF/EPUB underlay) access with a bounded offline cache. Files
 * <= SMALL_MAX are cached whole in a Cache API bucket; bigger files never
 * use bounded, revision-checked ranges when the relay supports them. Opens
 * request a short prefix conditionally when a cached revision is available.
 * The prefix can contain a complete small file. The etag is the file's
 * revision, so a 304 means the cached copy is current. The Cache API needs a
 * secure context: on plain http `caches` is undefined and everything degrades
 * to plain fetches.
 */
import { apiBase } from './settings'
import { assetHeadersMatchSelection, authHeaders } from './authedAsset'
import { libraryCacheScope } from './library-cache'
import { pausePdfWarmup, pdfByteCache, rememberedPdfRevision, rememberPdfRevision, type PdfRevision } from './pdfByteCache'

export const SOURCE_CACHE = 'weft-files'
/** cache whole files up to this size; larger ones range-stream */
export const SMALL_MAX = 20 * 1024 * 1024
const COLD_PREFIX_BYTES = 64 * 1024
const LARGE_PDF_TAIL_BYTES = 512 * 1024
const INTERACTIVE_RANGE_MIN = 1024 * 1024
/** total bucket budget; least-recently-used entries evict past it */
export const CACHE_MAX = 300 * 1024 * 1024
const INDEX_KEY = 'weft-files-index'
const offlineFills = new Map<string, { etag: string; abort: AbortController }>()

interface SourceOwner {
    scope: string | null
    isCurrent(): boolean
}

export type SourceHandle = { kind: 'error'; detail: string; retryable?: boolean } | (SourceOwner & (
    | { kind: 'preview'; etag: string; fillOfflineCache(signal: AbortSignal): void }
    /** full bytes in hand (small, cached, or offline fallback). `etag` is the
     *  source revision for keying a rendered-page cache; '' when unknown. */
    | { kind: 'data'; data: ArrayBuffer; etag: string }
    | {
          kind: 'partial'
          initialData: Uint8Array
          size: number
          etag: string
          readRange(begin: number, end: number, signal: AbortSignal): Promise<Uint8Array>
          cancelReadAhead(): void
          fillOfflineCache(signal?: AbortSignal): void
      }
    /** hand pdf.js the URL: it Range-streams just the pages it renders */
    | {
          kind: 'range'
          url: string
          /** Header supplier, not a frozen snapshot: a large PDF ranges on
           *  demand for the whole session, so a bearer frozen at probe time
           *  would expire mid-read and 401 every later range. */
          getHeaders: () => Promise<Record<string, string>>
          size: number
          etag: string
      }
    /** the source is not resident on the cloud (tablet-only) */
    | { kind: 'cold' }
))

interface IndexEntry {
    bytes: number
    at: number
}

function readIndex(): Record<string, IndexEntry> {
    try {
        return JSON.parse(localStorage.getItem(INDEX_KEY) ?? '{}') as Record<string, IndexEntry>
    } catch {
        return {}
    }
}

function writeIndex(index: Record<string, IndexEntry>): void {
    try {
        localStorage.setItem(INDEX_KEY, JSON.stringify(index))
    } catch {
        // best-effort
    }
}

function touchIndex(url: string): void {
    const index = readIndex()
    if (index[url]) {
        index[url].at = Date.now()
        writeIndex(index)
    }
}

function dropIndex(url: string): void {
    const index = readIndex()
    if (index[url]) {
        delete index[url]
        writeIndex(index)
    }
}

async function openBucket(): Promise<Cache | null> {
    if (typeof caches === 'undefined') return null
    try {
        return await caches.open(SOURCE_CACHE)
    } catch {
        return null // e.g. Firefox private mode throws
    }
}

/** Store a whole file + record it in the LRU index; evict past the budget. */
async function putCache(
    bucket: Cache,
    url: string,
    data: ArrayBuffer,
    etag: string,
    mime: string | null,
): Promise<void> {
    try {
        await bucket.put(
            url,
            new Response(data, {
                headers: {
                    etag,
                    'content-type': mime ?? 'application/pdf',
                },
            }),
        )
        const index = readIndex()
        index[url] = { bytes: data.byteLength, at: Date.now() }
        // LRU eviction down to the budget (never the just-written entry)
        let total = Object.values(index).reduce((n, e) => n + e.bytes, 0)
        if (total > CACHE_MAX) {
            const oldestFirst = Object.entries(index).sort((a, b) => a[1].at - b[1].at)
            for (const [key, entry] of oldestFirst) {
                if (total <= CACHE_MAX) break
                if (key === url) continue // don't evict what we just cached
                await bucket.delete(key)
                delete index[key]
                total -= entry.bytes
            }
        }
        writeIndex(index)
    } catch {
        // caching is best-effort; the caller already has the bytes
    }
}

/** Resolve how to read a document's source file right now. */
export async function openSource(
    docId: string,
    prepareDecoder?: () => void,
    { preferRanges = false, hasLargePdfReader, previewEtag, signal }: {
        preferRanges?: boolean
        hasLargePdfReader?: (scope: string, etag: string) => boolean
        previewEtag?: string
        signal?: AbortSignal
    } = {},
): Promise<SourceHandle> {
    pausePdfWarmup()
    const checkedAt = Date.now()
    const relay = apiBase()
    const startingScope = libraryCacheScope()
    const retryableStatus = (status: number) => status === 429 || status >= 500
    const changed: SourceHandle = { kind: 'error', detail: 'The account or relay changed' }
    let headers: Record<string, string>
    try {
        // On a hosted cold open, the first authenticated request may be what
        // establishes the account. Resolve it before looking in local caches.
        headers = await authHeaders(relay)
    } catch (error) {
        return { kind: 'error', detail: String(error) }
    }
    const scope = libraryCacheScope()
    if (apiBase() !== relay || (startingScope !== null && startingScope !== scope) ||
        !assetHeadersMatchSelection(headers, scope)) return changed
    const owner: SourceOwner = {
        scope,
        isCurrent: () => apiBase() === relay && libraryCacheScope() === scope,
    }
    const activeOpen = () => owner.isCurrent() && !signal?.aborted
    const getHeaders = async () => {
        if (!owner.isCurrent()) throw new Error('The account or relay changed')
        const next = await authHeaders(relay)
        if (!owner.isCurrent() || !assetHeadersMatchSelection(next, scope)) throw new Error('The account or relay changed')
        return next
    }
    const url = `${relay}/api/documents/${docId}/file`
    const cacheKey = new URL(url)
    if (scope) cacheKey.searchParams.set('weft-cache-owner', scope)
    const key = cacheKey.href
    const bucket = scope ? await openBucket() : null
    const cached = bucket ? await bucket.match(key).catch(() => null) : null
    const cachedEtag = cached?.headers.get('etag') ?? null
    const observedPdf = scope ? rememberedPdfRevision(key) : undefined
    const hasCachedPdf = observedPdf && observedPdf.size > 0
    const previousPdf = preferRanges && hasCachedPdf ? observedPdf : undefined
    const fetchPinnedRange = async (
        file: PdfRevision, begin: number, end: number, rangeSignal: AbortSignal, priority: 'auto' | 'low' = 'auto',
    ) => {
        const response = await fetch(url, {
            headers: { ...await getHeaders(), range: `bytes=${begin}-${end - 1}` },
            cache: 'no-store', signal: rangeSignal, priority,
        })
        if (rangeSignal.aborted || !owner.isCurrent() || response.status !== 206 ||
            response.headers.get('etag') !== file.etag ||
            response.headers.get('content-range') !== `bytes ${begin}-${end - 1}/${file.size}`) {
            void response.body?.cancel()
            throw new Error('Source range is unavailable for the original revision')
        }
        const data = await response.arrayBuffer()
        rangeSignal.throwIfAborted()
        if (!owner.isCurrent() || data.byteLength !== end - begin) throw new Error('Incomplete source range')
        return new Uint8Array(data)
    }
    const localBlocks = (file: PdfRevision) => pdfByteCache(file, owner.isCurrent, (begin, end, rangeSignal) =>
        fetchPinnedRange(file, begin, end, rangeSignal, 'low'))
    const pinnedReader = (
        file: PdfRevision, blocks: ReturnType<typeof pdfByteCache> | null, isCurrent = owner.isCurrent,
    ) =>
        async (begin: number, end: number, rangeSignal: AbortSignal) => {
            const data = await blocks?.read(begin, end)
            rangeSignal.throwIfAborted()
            if (!isCurrent()) throw new Error('The source revision, account, or relay changed')
            return data ?? fetchPinnedRange(file, begin, end, rangeSignal)
        }
    const readCachedPdf = async (): Promise<SourceHandle | null> => {
        if (!previousPdf || !activeOpen()) return null
        const current = () => {
            const latest = rememberedPdfRevision(key)
            return owner.isCurrent() && latest?.etag === previousPdf.etag && latest.size === previousPdf.size
        }
        if (!current()) return null
        const blocks = localBlocks(previousPdf)
        const initialData = await blocks.read(0, COLD_PREFIX_BYTES)
        if (!initialData || !activeOpen() || !current()) return null
        return {
            ...owner, isCurrent: current, kind: 'partial', size: previousPdf.size, etag: previousPdf.etag, initialData,
            readRange: pinnedReader(previousPdf, blocks, current),
            cancelReadAhead() {},
            fillOfflineCache() {},
        }
    }
    const readCached = async (): Promise<SourceHandle> => {
        if (!cached || !activeOpen()) return changed
        const data = await cached.arrayBuffer()
        if (!activeOpen()) return changed
        touchIndex(key)
        return { ...owner, kind: 'data', data, etag: cachedEtag ?? '' }
    }
    if (!activeOpen()) return changed

    if (preferRanges && !cached) prepareDecoder?.()

    // Validate the cache or take the first read of a cold source.
    const probeEtag = previewEtag ?? cachedEtag
    let probe: Response
    try {
        probe = await fetch(url, {
            cache: 'no-store',
            signal,
            headers: {
                ...headers,
                range: previewEtag || (cached && !preferRanges) ? 'bytes=0-0' : `bytes=0-${COLD_PREFIX_BYTES - 1}`,
                ...(probeEtag ? { 'if-none-match': probeEtag } : {}),
            },
        })
    } catch (e) {
        if (!activeOpen()) return changed
        if (previewEtag) return { kind: 'error', detail: String(e) }
        if (cached) return readCached()
        return await readCachedPdf() ?? { kind: 'error', detail: String(e), retryable: true }
    }

    if (!activeOpen()) {
        void probe.body?.cancel()
        return changed
    }
    const filling = offlineFills.get(key)
    if (filling && (probe.status === 204 || ((probe.status === 200 || probe.status === 206) &&
        probe.headers.get('etag') !== filling.etag))) {
        filling.abort.abort()
        offlineFills.delete(key)
    }
    if (hasCachedPdf && ([204, 401, 403, 404].includes(probe.status) ||
        ((probe.status === 200 || probe.status === 206) && probe.headers.get('etag') !== observedPdf.etag))) {
        rememberPdfRevision({ key, size: 0, etag: '', checkedAt }, observedPdf)
    }
    if (previewEtag) {
        void probe.body?.cancel()
        if (probe.status !== 304 &&
            (!(probe.status === 200 || probe.status === 206) || probe.headers.get('etag') !== previewEtag)) {
            return { kind: 'error', detail: 'The rendered PDF needs reloading' }
        }
        const blocks = observedPdf && observedPdf.etag === previewEtag && observedPdf.size > SMALL_MAX
            ? localBlocks(observedPdf) : null
        return {
            ...owner, kind: 'preview', etag: previewEtag,
            fillOfflineCache: lifetime => blocks?.fill(lifetime),
        }
    }

    const readSource = async (response: Response, etag: string, expectedSize?: number): Promise<SourceHandle> => {
        const data = await response.arrayBuffer().catch(() => null)
        if (!activeOpen()) return changed
        if (!data || (expectedSize !== undefined && data.byteLength !== expectedSize)) {
            return { kind: 'error', detail: 'Incomplete source response', retryable: true }
        }
        if (bucket && etag && data.byteLength <= SMALL_MAX) {
            await putCache(bucket, key, data, etag, response.headers.get('content-type'))
        }
        return activeOpen() ? { ...owner, kind: 'data', data, etag } : changed
    }

    // Download a cacheable source whose prefix did not cover the file.
    const fullFetch = async (etagHint: string, expectedSize?: number): Promise<SourceHandle> => {
        try {
            prepareDecoder?.()
            const full = await fetch(url, { headers: await getHeaders(), cache: 'no-store', signal })
            if (!activeOpen()) {
                void full.body?.cancel()
                return changed
            }
            if (full.status === 204) return coldResult()
            if (full.status !== 200) {
                void full.body?.cancel()
                return { kind: 'error', detail: `file fetch ${full.status}`, retryable: retryableStatus(full.status) }
            }
            // An intervening upload can replace the probe revision before
            // this GET. Use validators from the response carrying the bytes.
            const etag = full.headers.get('etag') ?? ''
            return await readSource(full, etag, etag && etag === etagHint ? expectedSize : undefined)
        } catch (e) {
            return activeOpen() ? { kind: 'error', detail: String(e), retryable: true } : changed
        }
    }
    const coldResult = async (): Promise<SourceHandle> => {
        // tablet-only: the cloud holds no source. Drop any stale cached copy
        // (may predate a re-import) and report cold.
        if (bucket && cached) {
            await bucket.delete(key)
            dropIndex(key)
        }
        return activeOpen() ? { ...owner, kind: 'cold' } : changed
    }

    if (probe.status === 304 && cached) return readCached()
    if (probe.status === 204) return coldResult()
    if (probe.status === 200) {
        prepareDecoder?.()
        return readSource(probe, probe.headers.get('etag') ?? '')
    }
    if (probe.status === 206) {
        const etag = probe.headers.get('etag') ?? ''
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(probe.headers.get('content-range') ?? '')
        const end = Number(range?.[1] ?? -1)
        const total = Number(range?.[2] ?? 0)
        // A cached copy that failed revalidation belongs to an old revision.
        if (bucket && cached) {
            await bucket.delete(key)
            dropIndex(key)
        }
        if (!activeOpen()) {
            void probe.body?.cancel()
            return changed
        }
        if (total > 0 && total <= COLD_PREFIX_BYTES && end === total - 1) {
            prepareDecoder?.()
            return readSource(probe, etag, total)
        }
        if ((total > SMALL_MAX || (preferRanges && !cached && bucket)) &&
            Number.isSafeInteger(total) && total >= INTERACTIVE_RANGE_MIN &&
            end === COLD_PREFIX_BYTES - 1 && /^"[a-f0-9]{64}"$/.test(etag)) {
            if (cached || !preferRanges) prepareDecoder?.()
            const file = { key, etag, size: total, checkedAt }
            const blocks = total > SMALL_MAX && scope ? localBlocks(file) : null
            if (blocks) rememberPdfRevision(file, observedPdf)
            const readPinnedRange = pinnedReader(file, blocks)
            // The final chunk points to the PDF index. For large files, read
            // several adjacent chunks together so the decoder can walk the
            // index without a network round trip for each chunk.
            const finalChunk = Math.floor((total - 1) / COLD_PREFIX_BYTES) * COLD_PREFIX_BYTES
            const tailStart = total > SMALL_MAX ? finalChunk + COLD_PREFIX_BYTES - LARGE_PDF_TAIL_BYTES : finalChunk
            const readAhead = new AbortController()
            const tailSignal = AbortSignal.any([readAhead.signal, AbortSignal.timeout(20_000), ...(signal ? [signal] : [])])
            const tail = total > SMALL_MAX && scope && hasLargePdfReader?.(scope, etag)
                ? null
                : readPinnedRange(tailStart, total, tailSignal).catch(() => null)
            const prefix = await probe.arrayBuffer().catch(() => null)
            if (!activeOpen() || !prefix || prefix.byteLength !== COLD_PREFIX_BYTES) {
                readAhead.abort()
                if (!activeOpen()) return changed
                return total > SMALL_MAX
                    ? { kind: 'error', detail: 'Incomplete source prefix', retryable: true }
                    : fullFetch(etag, total)
            }
            const readRange = async (begin: number, end: number, signal: AbortSignal) => {
                if (begin < tailStart || end > total) return readPinnedRange(begin, end, signal)
                signal.throwIfAborted()
                const prefetched = await tail
                signal.throwIfAborted()
                if (!prefetched) return readPinnedRange(begin, end, signal)
                if (!owner.isCurrent()) throw new Error('The account or relay changed')
                // PDF.js can transfer the result to its worker.
                return prefetched.slice(begin - tailStart, end - tailStart)
            }
            const fillOfflineCache = (lifetime?: AbortSignal) => {
                if (total > SMALL_MAX) {
                    blocks?.fill(lifetime)
                    return
                }
                if (!bucket || !owner.isCurrent() || offlineFills.has(key)) return
                const fill = { etag, abort: new AbortController() }
                const current = () => owner.isCurrent() && offlineFills.get(key) === fill
                offlineFills.set(key, fill)
                void (async () => {
                    const response = await fetch(url, {
                        headers: await getHeaders(), cache: 'no-store', priority: 'low',
                        signal: AbortSignal.any([fill.abort.signal, AbortSignal.timeout(300_000)]),
                    })
                    if (!current() || response.status !== 200 || response.headers.get('etag') !== etag) {
                        void response.body?.cancel()
                        return
                    }
                    const data = await response.arrayBuffer()
                    if (!current() || data.byteLength !== total || await bucket.match(key) || !current()) return
                    await putCache(bucket, key, data, etag, response.headers.get('content-type'))
                })().catch(() => {}).finally(() => {
                    if (offlineFills.get(key) === fill) offlineFills.delete(key)
                })
            }
            return { ...owner, kind: 'partial', initialData: new Uint8Array(prefix), size: total, etag,
                readRange, cancelReadAhead: () => readAhead.abort(), fillOfflineCache }
        }
        void probe.body?.cancel()
        // With no usable Content-Range, fall back to the whole-file path.
        if (total === 0 || total <= SMALL_MAX) return fullFetch(etag, total || undefined)
        return { ...owner, kind: 'range', url, getHeaders, size: total, etag }
    }
    if (probe.status >= 500) {
        if (cached) return readCached()
        const local = await readCachedPdf()
        if (local) return local
    }
    return { kind: 'error', detail: `file probe ${probe.status}`, retryable: retryableStatus(probe.status) }
}
