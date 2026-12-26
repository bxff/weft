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

export type Cover = { tag: string; image: Uint8Array | undefined }

function validCover(bytes: Uint8Array) {
    if (bytes.length > 4 << 20 || !valid_image('cover.png', bytes)) return false
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = header.getUint32(16), height = header.getUint32(20)
    return width <= 4096 && height <= 4096 && width * height <= 4_000_000
}

// A cold, oversized file may still have an old encrypted thumbnail. Only
// use a matching version. Cache a miss until a normal open or a new tag.
export async function legacyCover(stream: Stream): Promise<Cover> {
    const { tag } = await stream.inventory()
    const blank = { tag, image: undefined }
    const response = await stream.request(stream.path + 'cover').catch(error => {
        if (error.status !== 404) throw error
    })
    if (!response) return blank
    const id = response.headers.get('etag')?.match(/^"([0-9a-f]{64})"$/)?.[1]
    if (!id || response.headers.get('x-base-revision') !== tag) {
        await response.body?.cancel()
        return blank
    }
    const packet = new Uint8Array(await response.arrayBuffer())
    if (packet.length > (4 << 20) + 57) return blank
    try {
        const image = stream.vault.open(Kind.Cover, id, packet)
        return validCover(image) ? { tag, image } : blank
    } catch { return blank }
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
    const binding = paper ? priorBinding + '/paper-2' : priorBinding
    let upgrade = false
    let cached: Cover | undefined
    if (active() && packet && packet.length <= (4 << 20) + 256) {
        try {
            // Display an authenticated older raster while the higher resolution
            // replacement is prepared. Never relax the document/epoch binding.
            let bytes: Uint8Array
            try { bytes = root.open_local(binding, packet) } catch (error) {
                if (!paper) throw error
                bytes = root.open_local(priorBinding, packet)
                upgrade = true
            }
            const tag = decoder.decode(bytes.subarray(0, 64))
            const image = bytes.length > 64 ? bytes.subarray(64) : undefined
            if (/^[0-9a-f]{64}$/.test(tag) && (!image || validCover(image))) cached = { tag, image }
        } catch { /* Absent, stale or damaged optional data can always be redrawn. */ }
    }

    async function save({ tag, image }: Cover) {
        if (!active()) return false
        if (!/^[0-9a-f]{64}$/.test(tag) || image && !validCover(image)) throw Error('Invalid preview')
        const bytes = new Uint8Array(64 + (image?.length ?? 0))
        bytes.set(encoder.encode(tag))
        if (image) bytes.set(image, 64)
        const next = root.seal_local(binding, bytes)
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
        if (saved) packet = next
        return saved
    }
    return { cached, epoch, upgrade: upgrade && !!cached?.image, local: !!epoch, save }
}
