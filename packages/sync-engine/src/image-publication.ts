import type { LocalOp } from './apply-ops'
import type { SnapshotIdentity } from './transport'

export type ImagePublication = Omit<SnapshotIdentity, 'canSend'> & { bytes: Uint8Array }

export function encodeImagePublication({ bytes, ...identity }: ImagePublication): Uint8Array {
    const meta = new TextEncoder().encode(JSON.stringify(identity))
    const result = new Uint8Array(5 + meta.length + bytes.length)
    new DataView(result.buffer).setUint32(1, meta.length)
    result[0] = 1
    result.set(meta, 5)
    result.set(bytes, 5 + meta.length)
    return result
}

export function decodeImagePublication(record: Uint8Array): ImagePublication {
    if (record.length < 6 || record[0] !== 1) throw new Error('Invalid saved image publication')
    const size = new DataView(record.buffer, record.byteOffset, record.byteLength).getUint32(1)
    if (size > 256 || size + 5 >= record.length) throw new Error('Invalid saved image publication')
    const meta = JSON.parse(new TextDecoder().decode(record.subarray(5, 5 + size)))
    if (!/^[a-f0-9-]{36}$/.test(meta.id) || !/^[a-f0-9-]{36}$/.test(meta.authority) ||
        !Number.isSafeInteger(meta.base) || meta.base < 0 || !/^[a-f0-9]{64}$/.test(meta.assetHash)) throw new Error('Invalid saved image publication')
    return { id: meta.id, authority: meta.authority, base: meta.base, assetHash: meta.assetHash, bytes: record.subarray(5 + size) }
}

export type ImageIntent = Extract<LocalOp, { type: 'insert-image' }>

export function encodeImageIntent(image: ImageIntent): Uint8Array {
    const bytes = new TextEncoder().encode(JSON.stringify(image))
    const record = new Uint8Array(1 + bytes.length)
    record.set(bytes, 1)
    return record
}

export function decodeImageIntent(record: Uint8Array): ImageIntent {
    const data = JSON.parse(new TextDecoder().decode(record.subarray(1)))
    if (data?.type !== 'insert-image' || !/^[a-f0-9-]{36}$/.test(data.assetUuid) ||
        !/^[a-f0-9-]{36}$/.test(data.placementAuthority) || !/^[a-f0-9]{64}$/.test(data.placementAssetHash) || !Array.isArray(data.vertices) ||
        data.vertices.length !== 16 || !data.vertices.every(Number.isFinite) ||
        ![`${data.assetUuid}.png`, `${data.assetUuid}.jpg`].includes(data.filename)) {
        throw new Error('Invalid saved image placement')
    }
    return data
}
