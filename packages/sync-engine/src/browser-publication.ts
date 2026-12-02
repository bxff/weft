/** An immutable relay request. Keep it with the exact pending prefix until the
 * receipt and authoritative state have both been read. A timeout never permits
 * rebuilding or changing a publication ID. */
export interface BrowserPublication {
    id: string
    /** Live relay incarnation which supplied the checkpoint this request uses. */
    relayEpoch?: string
    baseSeq: number
    count: number
    kind: 'ops' | 'snapshot'
    payload: string
    /** Local journal only: independent layer additions before an ordinary suffix. */
    scopedLayers?: true
    /** Verified bearer scope of a typed snapshot. Also selects strict native text admission. */
    scopedText?: { bearerScope: string; owner: string }
    /** Account-scoped ordinary snapshot compiled from a verified complete revision. */
    recoverableSnapshot?: { scope: string; baseRevision: string }
    /** Local journal only: publish-time resolution of provisional native text items. */
    textRefs?: Record<string, string>
}

export type BrowserReceipt =
    | { kind: 'stale'; currentSeq: number }
    | { kind: 'ops'; lastSeq: number; authority?: string }
    | { kind: 'snapshot'; seq: number; authority?: string; merged?: boolean }

export function encodePublicationBytes(bytes: Uint8Array): string {
    const parts: string[] = []
    for (let i = 0; i < bytes.length; i += 8192) {
        parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)))
    }
    return btoa(parts.join(''))
}

export function decodePublicationBytes(data: string): Uint8Array {
    return Uint8Array.from(atob(data), value => value.charCodeAt(0))
}

export function newPublicationId(): string {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
    // Ordinary HTTP self-hosted origins do not expose randomUUID.
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6]! & 15) | 64
    bytes[8] = (bytes[8]! & 63) | 128
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
