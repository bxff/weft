/** Optional, disposable byte ranges for large PDFs. Notebook edits use separate storage. */
const MIB = 1024 * 1024
const BLOCK_BYTES = MIB
const WHOLE_MAX = 96 * MIB
const SPARSE_MAX = 24 * MIB
const TOTAL_MAX = 192 * MIB
const CACHE = 'weft-pdf-bytes'
const FILES = 'weft-pdf-revisions'
const BLOCKS = 'weft-pdf-byte-index'
const IDLE_DELAY = 1500

export interface PdfRevision {
    key: string
    etag: string
    size: number
    checkedAt: number
}

interface Block {
    file: string
    bytes: number
    at: number
    recent?: number[]
}

let warmup: AbortController | undefined

function readIndex<T>(key: string): Record<string, T> {
    try {
        const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
        if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored
    } catch {}
    return {}
}

const files = () => readIndex<PdfRevision>(FILES)
const blocks = () => readIndex<Block>(BLOCKS)

export function rememberedPdfRevision(key: string): PdfRevision | undefined {
    return files()[key]
}

export function rememberPdfRevision(revision: PdfRevision, observed: PdfRevision | undefined): void {
    try {
        const next = files()
        const prior = next[revision.key]
        const superseded = prior?.etag !== observed?.etag || prior?.size !== observed?.size
        if (superseded && (prior?.etag !== revision.etag || prior?.size !== revision.size)) return
        next[revision.key] = revision
        const inactive = Object.values(next).filter(file => file.key !== revision.key)
            .sort((a, b) => b.checkedAt - a.checkedAt).slice(255)
        for (const file of inactive) delete next[file.key]
        localStorage.setItem(FILES, JSON.stringify(next))
    } catch {} // Storage can be unavailable or full.
}

export function pausePdfWarmup(): void {
    warmup?.abort()
}

function blockKey(file: PdfRevision, offset: number): string {
    const url = new URL(file.key)
    url.searchParams.set('weft-pdf-revision', file.etag)
    url.searchParams.set('weft-pdf-offset', String(offset))
    return url.href
}

const fileCacheLimit = (size: number) => Math.min(size, size <= WHOLE_MAX ? WHOLE_MAX : SPARSE_MAX)

export function pdfCacheBlocks(size: number, recent: number[]): number[] {
    const limit = Math.ceil(fileCacheLimit(size) / BLOCK_BYTES)
    const last = Math.floor((size - 1) / BLOCK_BYTES) * BLOCK_BYTES
    const offsets = new Set<number>([0, last])
    for (const offset of recent) offsets.add(offset)
    for (let offset = BLOCK_BYTES; offset < 3 * BLOCK_BYTES && offset < last; offset += BLOCK_BYTES) {
        offsets.add(offset)
    }
    // PDF objects may be scattered. Start with the blocks the reader actually
    // used, then fill around those positions before reading from the front.
    for (let distance = BLOCK_BYTES; offsets.size < limit && distance <= 8 * BLOCK_BYTES; distance += BLOCK_BYTES) {
        for (const offset of recent) {
            if (offset + distance <= last) offsets.add(offset + distance)
            if (offset - distance >= 0) offsets.add(offset - distance)
        }
    }
    for (let offset = 0; offsets.size < limit && offset <= last; offset += BLOCK_BYTES) offsets.add(offset)
    return [...offsets].slice(0, limit)
}

async function spareBytes(): Promise<number> {
    const { quota, usage } = await navigator.storage?.estimate?.() ?? {}
    if (!quota || usage === undefined) return 0
    const reserve = Math.max(128 * MIB, Math.min(512 * MIB, quota / 10))
    return Math.max(0, quota - usage - reserve)
}

async function reconcileBlocks(bucket: Cache): Promise<Record<string, Block>> {
    const next = blocks()
    const present = new Set((await bucket.keys()).map(request => request.url))
    for (const key of present) {
        // A tab can close after writing bytes and before recording them.
        if (!next[key]) await bucket.delete(key)
    }
    for (const key of Object.keys(next)) {
        if (!present.has(key)) delete next[key]
    }
    return next
}

async function storeBlock(
    bucket: Cache, file: PdfRevision, offset: number, data: Uint8Array<ArrayBuffer>, wanted: Set<string>,
    recent: number[],
): Promise<boolean> {
    const next = blocks()
    const entries = Object.entries(next).sort((a, b) => a[1].at - b[1].at)
    const key = blockKey(file, offset)
    let total = entries.reduce((sum, [, block]) => sum + block.bytes, 0)
    let scoped = entries.reduce((sum, [, block]) =>
        sum + (block.file === file.key ? block.bytes : 0), 0)
    const fileMax = fileCacheLimit(file.size)
    for (const [oldKey, block] of entries) {
        const overFile = scoped + data.byteLength > fileMax && block.file === file.key
        if (!wanted.has(oldKey) && (overFile || total + data.byteLength > TOTAL_MAX)) {
            await bucket.delete(oldKey)
            delete next[oldKey]
            total -= block.bytes
            if (block.file === file.key) scoped -= block.bytes
        }
    }
    if (total + data.byteLength > TOTAL_MAX || scoped + data.byteLength > fileMax) return false
    await bucket.put(key, new Response(data))
    next[key] = { file: file.key, bytes: data.byteLength, at: Date.now(), ...(offset === 0 ? { recent } : {}) }
    try {
        localStorage.setItem(BLOCKS, JSON.stringify(next))
    } catch (error) {
        await bucket.delete(key)
        throw error
    }
    return true
}

export function pdfByteCache(
    file: PdfRevision,
    isCurrent: () => boolean,
    fetchBlock: (begin: number, end: number, signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>,
) {
    let bucket: Promise<Cache | null> | undefined
    const open = () => bucket ??= typeof caches === 'undefined' ? Promise.resolve(null) : caches.open(CACHE).catch(() => null)
    const initial = blocks()
    const firstKey = blockKey(file, 0)
    const available = new Set(Object.keys(initial))
    const recent = new Set<number>(initial[firstKey]?.recent)
    const read = async (begin: number, end: number): Promise<Uint8Array<ArrayBuffer> | null> => {
        const first = Math.floor(begin / BLOCK_BYTES) * BLOCK_BYTES
        for (let offset = first; offset < end; offset += BLOCK_BYTES) {
            recent.delete(offset)
            recent.add(offset)
            if (recent.size > 12) recent.delete(recent.values().next().value!)
        }
        if (!available.has(blockKey(file, first))) return null
        const parts: Uint8Array<ArrayBuffer>[] = []
        try {
            const store = await open()
            if (!store) return null
            for (let offset = first; offset < end; offset += BLOCK_BYTES) {
                const response = await store.match(blockKey(file, offset))
                if (!response) return null
                const data = await response.blob()
                if (data.size !== Math.min(BLOCK_BYTES, file.size - offset)) return null
                parts.push(new Uint8Array(await data.slice(
                    Math.max(0, begin - offset), Math.min(end - offset, data.size),
                ).arrayBuffer()))
            }
        } catch {
            return null
        }
        if (parts.length === 1) return parts[0]!
        const result = new Uint8Array(end - begin)
        let written = 0
        for (const part of parts) {
            result.set(part, written)
            written += part.byteLength
        }
        return result
    }
    const fill = (lifetime?: AbortSignal) => {
        if (!lifetime || lifetime.aborted || !isCurrent() || !navigator.locks) return
        pausePdfWarmup()
        const job = new AbortController()
        warmup = job
        const signal = AbortSignal.any([job.signal, lifetime])
        const visibilityChanged = () => { if (document.hidden) job.abort() }
        const timer = setTimeout(() => {
            if (document.hidden || signal.aborted) return
            document.addEventListener('visibilitychange', visibilityChanged, { signal })
            const run = async () => {
                const store = await open()
                if (!store || !isCurrent() || signal.aborted) return
                const priority = [...recent].reverse()
                if (files()[file.key]?.etag !== file.etag) return
                const next = await reconcileBlocks(store)
                if (next[firstKey]) next[firstKey].recent = [...recent]
                for (const offset of priority) {
                    const block = next[blockKey(file, offset)]
                    if (block) block.at = Date.now()
                }
                localStorage.setItem(BLOCKS, JSON.stringify(next))
                const offsets = pdfCacheBlocks(file.size, priority)
                const wanted = new Set(offsets.map(offset => blockKey(file, offset)))
                for (const offset of offsets) {
                    if (signal.aborted || !isCurrent() || files()[file.key]?.etag !== file.etag) return
                    const key = blockKey(file, offset)
                    if (await store.match(key)) {
                        available.add(key)
                        continue
                    }
                    const end = Math.min(file.size, offset + BLOCK_BYTES)
                    if (await spareBytes() < end - offset) return
                    const data = await fetchBlock(offset, end, AbortSignal.any([signal, AbortSignal.timeout(20_000)]))
                    if (signal.aborted || !isCurrent() || files()[file.key]?.etag !== file.etag) return
                    if (!await storeBlock(store, file, offset, data, wanted, [...recent])) return
                    available.add(key)
                }
            }
            // The origin-wide limit includes other tabs.
            void navigator.locks.request(CACHE, { ifAvailable: true }, lock => {
                if (lock) return run()
            }).catch(() => {}).finally(() => {
                document.removeEventListener('visibilitychange', visibilityChanged)
                if (warmup === job) warmup = undefined
            })
        }, IDLE_DELAY)
        signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    }
    return { read, fill }
}
