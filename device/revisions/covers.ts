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

export type Cover = { tag: string; image: Uint8Array | undefined; input?: string }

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
const marker = (tag: string) => 'wfSt' + digest(['sheet-3', tag])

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
        const offset = afterHeader + 4
        if (decoder.decode(image.subarray(offset, offset + 4)) === 'wfSt' &&
            decoder.decode(image.subarray(offset, offset + 68)) !== marker(tag)) return blank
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
    // A v3 packet authenticates the epoch inside the ciphertext. This lets
    // the next epoch recheck the selected sheet without trusting old pixels.
    const rendered = path + '/sheet-3/' + digest([listing, paper])
    const stamp = digest([epoch && Vault.id(epoch)])
    const valid = (id: string) => /^[0-9a-f]{64}$/.test(id)
    let previous: Cover | undefined
    let upgrade = false
    let cached: Cover | undefined
    if (active() && packet && packet.length <= (4 << 20) + 256) {
        try {
            let bytes: Uint8Array, input: string | undefined, stale = false
            try {
                bytes = root.open_local(rendered, packet)
                stale = decoder.decode(bytes.subarray(0, 64)) !== stamp
                input = decoder.decode(bytes.subarray(64, 128))
                bytes = bytes.subarray(128)
            } catch {
                // Keep showing pre-v3 previews while upgrading the raster.
                try { bytes = root.open_local(binding, packet) } catch (error) {
                    if (!paper) throw error
                    bytes = root.open_local(priorBinding, packet)
                    upgrade = true
                }
            }
            const tag = decoder.decode(bytes.subarray(0, 64))
            const image = bytes.length > 64 ? bytes.subarray(64) : undefined
            if (valid(tag) && (input === undefined || valid(input)) && (!image || validCover(image))) {
                const cover = input ? { tag, image, input } : { tag, image }
                if (stale) previous = cover
                else cached = cover
            }
        } catch { /* Absent, stale or damaged optional data can always be redrawn. */ }
    }

    let persisted = cached?.tag
    async function save({ tag, image, input }: Cover) {
        if (!active()) return false
        if (!valid(tag) || input !== undefined && !valid(input) || image && !validCover(image)) throw Error('Invalid preview')
        const header = encoder.encode(input ? stamp + input + tag : tag)
        const bytes = new Uint8Array(header.length + (image?.length ?? 0))
        bytes.set(header)
        if (image) bytes.set(image, header.length)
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
        if (tag === persisted) await save({ tag, image: undefined })
    }
    return { cached, previous, epoch, expire, upgrade: upgrade && !!cached?.image, local: !!epoch, save }
}
