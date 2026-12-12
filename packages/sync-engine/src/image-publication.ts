import type { LocalOp } from './apply-ops'
import type { ImageSnapshotIdentity } from './transport'

export type ImagePublication = Omit<ImageSnapshotIdentity, 'canSend'> & { bytes: Uint8Array; intent?: ImageIntent }

export class ImagePublicationRefused extends Error {
    constructor(readonly reason: 'authority' | 'asset' | 'uncommitted' | 'admission' | 'unknown') {
        super('The relay could not complete this image placement')
    }
}

export type HeldImage = { id: string; uncommitted: boolean }

export function encodeImagePublication({ bytes, ...identity }: ImagePublication): Uint8Array {
    const meta = new TextEncoder().encode(JSON.stringify(identity))
    const result = new Uint8Array(5 + meta.length + bytes.length)
    new DataView(result.buffer).setUint32(1, meta.length)
    result[0] = 3 // frozen but not attempted; 1 means possibly transmitted
    result.set(meta, 5)
    result.set(bytes, 5 + meta.length)
    return result
}

export function decodeImagePublication(record: Uint8Array): ImagePublication {
    if (record.length < 6 || (record[0] !== 1 && record[0] !== 3)) throw new Error('Invalid saved image publication')
    const size = new DataView(record.buffer, record.byteOffset, record.byteLength).getUint32(1)
    if (size > 2048 || size + 5 >= record.length) throw new Error('Invalid saved image publication')
    const meta = JSON.parse(new TextDecoder().decode(record.subarray(5, 5 + size)))
    if (!/^[a-f0-9-]{36}$/.test(meta.id) || !isImagePublicationAuthority(meta.authority) ||
        !Number.isSafeInteger(meta.base) || meta.base < 0 || !/^[a-f0-9]{64}$/.test(meta.assetHash)) throw new Error('Invalid saved image publication')
    const intent = meta.intent ? validateIntent(meta.intent) : undefined
    if (intent && (intent.assetUuid !== meta.id || intent.placementAuthority !== meta.authority ||
        intent.placementAssetHash !== meta.assetHash)) throw new Error('Image publication intent does not match')
    return { id: meta.id, authority: meta.authority, base: meta.base, assetHash: meta.assetHash,
        ...(intent ? { intent } : {}), bytes: record.subarray(5 + size) }
}

export type ImageIntent = Extract<LocalOp, { type: 'insert-image' }> & {
    /** Relay authority observed when this image placement was staged. */
    placementAuthority: string
    placementAssetHash: string
}

export function isImagePublicationAuthority(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)
}

export function encodeImageIntent(image: ImageIntent): Uint8Array {
    const bytes = new TextEncoder().encode(JSON.stringify(image))
    const record = new Uint8Array(1 + bytes.length)
    record.set(bytes, 1)
    return record
}

export function decodeImageIntent(record: Uint8Array): ImageIntent {
    return validateIntent(JSON.parse(new TextDecoder().decode(record.subarray(1))))
}

export function validPlacement(data: Extract<LocalOp, { type: 'insert-image' }>) {
    return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.assetUuid) &&
        Array.isArray(data.vertices) && data.vertices.length === 16 &&
        [...data.vertices].every(n => Number.isFinite(n) && Number.isFinite(Math.fround(n))) &&
        [`${data.assetUuid}.png`, `${data.assetUuid}.jpg`].includes(data.filename)
}

function validateIntent(data: any): ImageIntent {
    if (data?.type !== 'insert-image' || !validPlacement(data) ||
        (data.placementAuthority !== '' && !isImagePublicationAuthority(data.placementAuthority)) ||
        !/^[a-f0-9]{64}$/.test(data.placementAssetHash)) {
        throw new Error('Invalid saved image placement')
    }
    return data
}

export function holdImage(record: Uint8Array, uncommitted: boolean): Uint8Array {
    const held = new Uint8Array(2 + record.length)
    held[0] = 2
    held[1] = uncommitted ? 1 : 0
    held.set(record, 2)
    return held
}
