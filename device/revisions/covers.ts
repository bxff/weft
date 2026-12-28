import { Kind, Vault, valid_image, type ClientLog } from '../target/revisions/weft_revisions.js'
import type { Stream } from './stream'
import { sameBytes, type KeyValueStorage } from '../../packages/sync-engine/src/storage'

// Never read a tablet PNG from the old covers/<relay>/.../cover slots.
// Retain their entries in the same optional, independently bounded FIFO.
export const covers = 'covers/'
const prefix = covers + 'page-1/'
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const digest = (inputs: unknown[]) => Vault.id(encoder.encode(JSON.stringify(inputs)))

export type Cover = { tag: string; image: Uint8Array | undefined; input?: string; deferred?: 'superseded' | 'oversized' | 'unverified' }

// An edit to another sheet changes the notebook tag without changing the
// cover. Check the actual background, marks and photo bytes before reuse.
export function coverInput(stream: Stream, tip: string, page: string, source: unknown, template: string | undefined,
    photos: string[], landscape: boolean) {
    const fields = ['ink', 'overlay', ...photos]
    return digest([page, source, landscape, template, fields.map(key => [key, stream.fingerprint(tip, page + '/' + key)])])
}

function validCover(bytes: Uint8Array) {
    if (bytes.length > 4 << 20 || !valid_image('cover.png', bytes)) return false
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = header.getUint32(16), height = header.getUint32(20)
    return width <= 4096 && height <= 4096 && width * height <= 4_000_000
}

// A private PNG chunk after IHDR binds the pixels to the revision
// inside the per-book envelope. Older PNG readers can skip it.
const afterHeader = 33
export const coverMedia = 'application/vnd.weft.covers+json; version=4'
const marker = (tag: string, version = 4) => 'wfSt' + digest(['sheet-' + version, tag])

// The v3 PDF renderer already centered the PDF. Its 384 × 512 output
// can be reused. An inserted notebook sheet in a PDF used 288 × 384.
function paperRaster(image: Uint8Array) {
    if (image.length < 24) return false
    const view = new DataView(image.buffer, image.byteOffset, image.byteLength)
    return view.getUint32(16) === 384 && view.getUint32(20) === 512
}

function rasterVersion(image: Uint8Array, tag: string) {
    const offset = afterHeader + 4
    if (decoder.decode(image.subarray(offset, offset + 4)) !== 'wfSt') return 'tablet'
    const proof = decoder.decode(image.subarray(offset, offset + 68))
    if (proof === marker(tag)) return 'current'
    if (proof === marker(tag, 3)) return 'previous'
    return 'invalid'
}

export function paperPacket(vault: Vault, value: Cover) {
    const image = value.image
    if (!value.input || !image || !validCover(image)) return
    const body = encoder.encode(marker(value.tag))
    const added = body.length + 8 // length, type + payload, CRC
    if (image.length + added > 256 << 10) return
    const marked = new Uint8Array(image.length + added)
    const view = new DataView(marked.buffer)
    marked.set(image.subarray(0, afterHeader))
    view.setUint32(afterHeader, body.length - 4)
    marked.set(body, afterHeader + 4)
    let crc = 0xffffffff
    for (const byte of body) {
        crc ^= byte
        for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    view.setUint32(afterHeader + added - 4, crc ^ 0xffffffff)
    marked.set(image.subarray(afterHeader), afterHeader + added)
    return vault.seal(Kind.Cover, marked)
}

const currentCover = 'application/vnd.weft.cover-v3'

// A cold scratch reader needs only the current tag, not all writers and
// checkpoints. A caller with an open book must use its own selection.
export async function legacyCover(stream: Stream, paper = false, knownTag?: string): Promise<Cover & { obsolete?: string }> {
    let tag = knownTag
    const headers = new Headers()
    if (tag === undefined) {
        const { budget, generation, shared, guest } = stream.connection
        if (budget && generation !== undefined && !shared && !guest) {
            headers.set('accept', currentCover)
            headers.set('x-weft-generation', String(generation))
        } else tag = (await stream.inventory()).tag
    }
    const stop = new AbortController()
    const response = await stream.request(stream.path + 'cover', { headers, signal: stop.signal }).catch(error => {
        if (error.status !== 404) throw error
    })
    const id = response?.headers.get('etag')?.match(/^"([0-9a-f]{64})"$/)?.[1]
    const base = response?.headers.get('x-base-revision')
    // Never cache a miss under an unverified tag from a damaged reply.
    const blank = async (): Promise<Cover> => ({ tag: tag ?? (await stream.inventory()).tag, image: undefined })
    if (!response || !id || !base || !/^[0-9a-f]{64}$/.test(base) || tag !== undefined && base !== tag) {
        await response?.body?.cancel()
        return blank()
    }
    // Drain a legacy response while checking its tag. Otherwise simultaneous
    // large covers can hold every HTTP/1 connection needed for inventory.
    const current = response.status === 200 && response.headers.get('content-type') === currentCover
    const [bytes, view] = await Promise.all([
        response.arrayBuffer(),
        tag === undefined && !current ? stream.inventory(stop.signal) : undefined,
    ]).catch(error => { stop.abort(); throw error })
    tag ??= view?.tag
    if (tag !== undefined && base !== tag || bytes.byteLength > (4 << 20) + 57) return blank()
    try {
        const image = stream.vault.open(Kind.Cover, id, new Uint8Array(bytes))
        if (!validCover(image)) return blank()
        const version = rasterVersion(image, base)
        if (version === 'invalid') return blank()
        if (version === 'previous' && !(paper && paperRaster(image))) return { tag: base, image: undefined, obsolete: id }
        return { tag: base, image }
    } catch { return blank() }
}

export function selectedPage(pages: string[], content: {
    coverPageNumber?: number
    formatVersion?: number
    cPages?: { lastOpened?: { value?: string } }
}, metadata: { lastOpenedPage?: number }) {
    let index = content.coverPageNumber
    if (index === undefined || index === -1) {
        if (content.formatVersion === 2) index = pages.indexOf(content.cPages?.lastOpened?.value ?? '')
        else index = metadata.lastOpenedPage
    }
    return (index !== undefined && Number.isSafeInteger(index) && pages[index]) || pages[0]
}

// The directory key protects both the pixels and inventory tag. Only an
// opaque slot and ciphertext size are visible in the browser's cache index.
export async function coverSlot(store: KeyValueStorage, root: ClientLog, scope: string[], stream: string,
    listing: string, active: () => boolean, paper = false) {
    const path = prefix + digest([...scope, stream])
    const cursor = 'v3/' + stream + '/changed'
    const [prior, epoch] = await store.getPair(path, cursor)
    let packet = prior
    const priorBinding = path + '/' + digest([listing, epoch && Vault.id(epoch)])
    const currentBinding = priorBinding + '/preview-4'
    const binding = paper ? currentBinding + '/paper-2' : currentBinding
    // A new geometry changes the local binding even when the book itself has
    // not changed. The stored epoch also lets us reuse an unchanged sheet.
    const sheet = digest([listing, paper])
    const rendered = path + '/sheet-4/' + sheet
    const stamp = digest([epoch && Vault.id(epoch)])
    // Older empty notebook proofs did not check for a drawn fallback
    // page. Retain every nonempty image and recheck only those blanks.
    const blankStamp = digest([stamp, 'automatic-cover'])
    const valid = (id: string) => /^[0-9a-f]{64}$/.test(id)
    let previous: Cover | undefined
    let upgrade = false
    let cached: Cover | undefined
    if (active() && packet && packet.length <= (4 << 20) + 256) {
        try {
            let bytes: Uint8Array, input: string | undefined, stale = false
            try {
                try { bytes = root.open_local(rendered, packet) } catch (error) {
                    if (!paper) throw error
                    bytes = root.open_local(path + '/sheet-3/' + sheet, packet)
                    if (!paperRaster(bytes.subarray(192))) throw error
                }
                stale = decoder.decode(bytes.subarray(0, 64)) !== (!paper && bytes.length === 192 ? blankStamp : stamp)
                input = decoder.decode(bytes.subarray(64, 128))
                bytes = bytes.subarray(128)
            } catch {
                const open = (base: string) => {
                    if (!paper) return root.open_local(base, packet!)
                    try { return root.open_local(base + '/paper-2', packet!) } catch {
                        const data = root.open_local(base, packet!)
                        upgrade = true
                        return data
                    }
                }
                try { bytes = open(currentBinding) } catch (error) {
                    // Before sheet proofs, browser drawings and tablet images
                    // shared a slot. Only the PDF frame is safe to carry over.
                    if (!paper) throw error
                    bytes = open(priorBinding)
                    if (!paperRaster(bytes.subarray(64))) throw error
                }
            }
            const tag = decoder.decode(bytes.subarray(0, 64))
            // These are authenticated cache entries, scoped to this listing
            // and local epoch. They carry no pixels or blank-sheet proof.
            // A legacy tag alone could mean either a miss or a confirmed
            // replacement. Recheck it before painting an older local copy.
            const marker = !input && bytes.length === 65 ? bytes[64] : undefined
            const deferred = !input && bytes.length === 64 ? 'unverified'
                : marker === 1 ? 'superseded' : marker === 2 ? 'oversized' : undefined
            const image = !deferred && marker !== 0 && bytes.length > 64 ? bytes.subarray(64) : undefined
            // Downloads were authenticated at their source tag. A later
            // metadata-only move can legitimately rebind the same pixels.
            if (valid(tag) && (input === undefined || valid(input)) && (!image || validCover(image))) {
                const cover: Cover = input ? { tag, image, input } : deferred ? { tag, image, deferred } : { tag, image }
                if (stale) previous = cover
                else cached = cover
            }
        } catch { /* Absent, stale or damaged optional data can always be redrawn. */ }
    }

    let persisted = cached?.tag
    async function save({ tag, image, input, deferred }: Cover) {
        if (!active()) return false
        if (!valid(tag) || input !== undefined && !valid(input) || image && !validCover(image)) throw Error('Invalid preview')
        const version = !paper && !image ? blankStamp : stamp
        const header = encoder.encode(input ? version + input + tag : tag)
        if (deferred && (image || input)) throw Error('Invalid deferred preview')
        // A zero marker identifies a new, retryable miss without pixels.
        const marker = !input && !image && deferred !== 'unverified'
        const bytes = new Uint8Array(header.length + (marker ? 1 : image?.length ?? 0))
        bytes.set(header)
        if (image) bytes.set(image, header.length)
        if (marker) bytes[header.length] = deferred === 'superseded' ? 1 : deferred === 'oversized' ? 2 : 0
        const next = root.seal_local(input ? rendered : binding, bytes)
        // Compare the local notebook epoch and previous cover together.
        // An edit or another tab's newer preview wins over a slow render.
        const saved = await store.update([covers, path, cursor], ([index, old, now]) => {
            if (!active() || !sameBytes(old!, packet) || !sameBytes(now!, epoch)) return { result: false }
            const sizes = new Map<string, number>(index ? JSON.parse(decoder.decode(index)) : [])
            sizes.delete(path)
            sizes.set(path, next.length)
            let total = 0
            for (const [name, size] of sizes) {
                if (!name.startsWith(covers) || name === covers || !Number.isSafeInteger(size) || size <= 0)
                    throw Error('Invalid preview index')
                total += size
            }
            const writes: [string, Uint8Array | null][] = []
            for (const [name, size] of sizes) {
                if (total <= 16 << 20 && sizes.size <= 512) break
                total -= size
                sizes.delete(name)
                writes.push([name, null])
            }
            writes.push([covers, encoder.encode(JSON.stringify([...sizes]))], [path, next])
            return { result: true, writes }
        }, { evict: false }).catch(() => undefined)
        // A disposable cache write can fail for lack of space. Still let
        // the active grid use the verified image without evicting a book.
        if (saved === undefined) {
            const [latest, now] = await store.getPair(path, cursor)
            return active() && sameBytes(latest, packet) && sameBytes(now, epoch)
        }
        if (saved) {
            packet = next
            persisted = tag
        }
        return saved
    }
    // A new tag is confirmed but the size lookup or render failed.
    // Keep the old tag for the next inventory check, with no old pixels.
    // The same packet + epoch check protects a concurrent successful draw.
    async function expire(tag: string) {
        if (tag === persisted) await save({ tag, image: undefined, deferred: 'superseded' })
    }
    return { cached, previous, epoch, expire, upgrade: upgrade && !!cached?.image, local: !!epoch, save }
}
