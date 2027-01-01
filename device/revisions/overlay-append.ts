import { isPageOverlay, itemRefKey, type OverlayDocument, type OverlayShape } from '../../packages/sync-engine/src/types'
import { sameBytes } from '../../packages/sync-engine/src/storage'

// The ordinary full parser, also used for the newly serialized tail.
export function parseOverlay(data?: Uint8Array): OverlayDocument {
    if (!data) return { shapes: [] }
    let overlay: unknown
    try { overlay = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) }
    catch { throw Error('Invalid page overlay') }
    if (!isPageOverlay(overlay)) throw Error('Invalid page overlay')
    return overlay
}

const start = new TextEncoder().encode('{"shapes":[')
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const MAX_CERTIFIED_OVERLAY = 2 << 20
const MAX_CERTIFIED_ROWS = 32768
interface RowSpan { readonly start: number; readonly end: number }
// Only the complete accepted row-byte walk can mint this hidden span
// proof. It cannot be supplied as an advisory caller hint.
const rowSpans = Symbol('accepted overlay spans')

function canonicalEnvelope(bytes: Uint8Array) {
    const n = bytes.length - 2
    return n > start.length && bytes[n - 1] === 125 && bytes[n] === 93 && bytes[n + 1] === 125 &&
        sameBytes(bytes.subarray(0, start.length), start)
}

// A certificate contains only accepted immutable bytes and exact location,
// never an editor object, an unaccepted prepare or a revision/hash alone.
export interface OverlayEncodeCertificate<T extends object> {
    readonly stream: T
    readonly page: string
    readonly bytes: Uint8Array
    readonly reordered?: true
    readonly [rowSpans]?: readonly RowSpan[]
}

// Only populated from the successful pure append reparse and deterministic
// fresh-row proof. IDs preserve the actual prior array order, not a sort
// inferred from a later signed projection. Do not retain mutable rows.
export interface AcceptedAppendProof {
    readonly oldIds: readonly string[]
    readonly freshIds: readonly string[]
}

export function matchesOverlayEncodeCertificate<T extends object>(
    certificate: OverlayEncodeCertificate<T> | undefined, stream: T, page: string,
    prior: Uint8Array | undefined,
): boolean {
    return !!certificate && !!prior && certificate.stream === stream && certificate.page === page &&
        sameBytes(certificate.bytes, prior)
}

// Fresh rows must be ordinary deterministic JSON records. In particular a
// root toJSON can depend on its position in an array; never encode such a
// row in a different array. Accessors/exotic objects also stay ordinary.
function plainJson(value: unknown, stack: Set<object>, depth: number): boolean {
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value !== 'object' || depth === 0 || stack.has(value)) return false
    const prototype = Object.getPrototypeOf(value)
    if (Array.isArray(value) ? prototype !== Array.prototype :
        prototype !== Object.prototype && prototype !== null) return false
    if ('toJSON' in value || Object.getOwnPropertySymbols(value).length) return false
    stack.add(value)
    for (const field of Object.values(Object.getOwnPropertyDescriptors(value))) {
        if (!('value' in field) || !plainJson(field.value, stack, depth - 1)) return false
    }
    stack.delete(value)
    return true
}

export function plainFreshAppend(
    oldRows: readonly OverlayShape[], applied: OverlayDocument,
): boolean {
    if (!oldRows.length || applied.tombstones !== undefined || Object.keys(applied).length !== 1 ||
        applied.shapes.length <= oldRows.length || !oldRows.every((row, i) => applied.shapes[i] === row)) return false
    try {
        return applied.shapes.slice(oldRows.length).every(row => plainJson(row, new Set(), 32))
    } catch { return false }
}

// Only when the caller has the exact accepted canonical prior certificate
// and applyOps's pure append proof (including plainFreshAppend) may it use
// this spelling. The resulting full edit is still passed to normal Rust
// validation and the ordinary journal; this is not a sparse edit API.
export function encodeAppendedOverlay(
    prior: Uint8Array, oldRows: readonly OverlayShape[], applied: OverlayDocument,
): Uint8Array | undefined {
    if (!canonicalEnvelope(prior)) return
    let tail: Uint8Array
    try { tail = encode({ shapes: applied.shapes.slice(oldRows.length) }) }
    catch { return }
    if (!canonicalEnvelope(tail)) return
    const prefix = prior.subarray(0, -2)
    const suffix = tail.subarray(start.length)
    const bytes = new Uint8Array(prefix.length + 1 + suffix.length)
    bytes.set(prefix)
    bytes[prefix.length] = 44
    bytes.set(suffix, prefix.length + 1)
    return bytes
}

// Exact top-level row framing, not a substitute for normal parseOverlay:
// both sheets already passed normal parsing and global validation. Only
// canonical envelope/separators qualify. UTF-8 multibyte data is opaque;
// ASCII quote/backslash/brackets cannot occur inside a UTF-8 continuation.
export function canonicalRowSpans(bytes: Uint8Array): RowSpan[] | undefined {
    if (bytes.length > MAX_CERTIFIED_OVERLAY || !canonicalEnvelope(bytes)) return
    const stop = bytes.length - 2
    let i = start.length
    const spans: RowSpan[] = []
    while (i < stop) {
        const from = i
        if (spans.length >= MAX_CERTIFIED_ROWS || bytes[i++] !== 123) return
        const closes = [125]
        let quoted = false
        for (; i < stop; i++) {
            const b = bytes[i]!
            if (quoted) {
                if (b === 92) {
                    // The ordinary parser has already validated the escape;
                    // skip the escaped byte so a quote cannot end the string.
                    if (++i >= stop) return
                } else if (b === 34) quoted = false
                else if (b < 32) return
            } else if (b === 34) quoted = true
            else if (b === 123 || b === 91) {
                if (closes.length >= 128) return
                closes.push(b === 123 ? 125 : 93)
            } else if (b === 125 || b === 93) {
                if (closes.pop() !== b) return
                if (!closes.length) { i++; break }
            }
        }
        if (quoted || closes.length || i > stop) return
        spans.push({ start: from, end: i })
        if (i === stop) break
        if (bytes[i++] !== 44 || i === stop) return
    }
    return spans.length && i === stop ? spans : undefined
}

// Complete expected ID domain: normal read already checked uniqueness,
// but do not certify an unrequested peer row, deletion or recreation.
function expectedAppendIds(proof: AcceptedAppendProof, sheet: OverlayDocument) {
    if (!proof.oldIds.length || !proof.freshIds.length ||
        sheet.shapes.length !== proof.oldIds.length + proof.freshIds.length ||
        sheet.shapes.length > MAX_CERTIFIED_ROWS) return
    const old = new Map<string, number>()
    const expected = new Set<string>()
    for (const [i, id] of proof.oldIds.entries()) {
        if (!id || expected.has(id)) return
        old.set(id, i)
        expected.add(id)
    }
    for (const id of proof.freshIds) {
        if (!id || expected.has(id)) return
        expected.add(id)
    }
    for (const row of sheet.shapes) if (!expected.delete(row.shapeId)) return
    return !expected.size ? old : undefined
}

// Compare a full expected row directly at the cursor. Exact inherited
// byte slices and freshly serialized new rows give their own lengths;
// neither a content hash nor a delimiter guess is used to advance.
function sameRowAt(actual: Uint8Array, at: number, expected: Uint8Array,
    from: number, end: number): boolean {
    const length = end - from
    if (length <= 0 || at + length > actual.length - 2) return false
    for (let i = 0; i < length; i++) if (actual[at + i] !== expected[from + i]) return false
    return true
}

// Previous rows are literally the unchanged prefix of the submitted
// ordinary canonical encode. The normal accepted parse gives actual row
// order. Walk the raw accepted bytes in precisely that order, proving
// each full row and exact separators from its known expected length.
// This establishes the row spans without scanning accepted JSON at all.
function reorderedCanonicalRows(
    prior: Uint8Array, actual: Uint8Array, old: ReadonlyMap<string, number>, sheet: OverlayDocument,
    cached: readonly RowSpan[] | undefined,
): RowSpan[] | undefined {
    const priorStart = performance.now()
    const previous = cached ?? canonicalRowSpans(prior)
    performance.measure('weft-lab:prepare.overlay-certify-prior-spans', { start: priorStart, duration: performance.now() - priorStart })
    if (!previous || previous.length !== old.size) return
    performance.mark(cached ? 'weft-lab:overlay-encode-prior-spans-reused' : 'weft-lab:overlay-encode-prior-spans-scanned')
    const rowStart = performance.now()
    let freshEncodeMs = 0
    const accepted: RowSpan[] = []
    let at = start.length
    for (const [i, shape] of sheet.shapes.entries()) {
        const from = at
        const oldIndex = old.get(shape.shapeId)
        if (oldIndex === undefined) {
            const encodeStart = performance.now()
            const fresh = encode(shape)
            freshEncodeMs += performance.now() - encodeStart
            if (!sameRowAt(actual, at, fresh, 0, fresh.length)) return
            at += fresh.length
        } else {
            const inherited = previous[oldIndex]!
            if (!sameRowAt(actual, at, prior, inherited.start, inherited.end)) return
            at += inherited.end - inherited.start
        }
        accepted.push({ start: from, end: at })
        if (i + 1 < sheet.shapes.length && actual[at++] !== 44) return
    }
    if (at !== actual.length - 2) return
    performance.measure('weft-lab:prepare.overlay-certify-row-bytes', { start: rowStart, duration: performance.now() - rowStart })
    performance.measure('weft-lab:prepare.overlay-certify-fresh-encode', { start: rowStart, duration: freshEncodeMs })
    return accepted
}

// Full submitted spelling is known canonical from the ordinary
// JSON.stringify or a prior exact certificate. Only successful accepted
// reads may update a certificate. A reordered projection may qualify
// through complete exact row slices, never just a matching ID set.
export function certifyAcceptedOverlay<T extends object>(
    stream: T, page: string, actual: Uint8Array | undefined, submitted: Uint8Array | undefined,
    prior: Uint8Array | undefined, proof: AcceptedAppendProof | undefined, sheet: OverlayDocument,
    previousCertificate?: OverlayEncodeCertificate<T>,
): OverlayEncodeCertificate<T> | undefined {
    if (!actual || !submitted || !prior || !proof ||
        actual.length > MAX_CERTIFIED_OVERLAY || submitted.length > MAX_CERTIFIED_OVERLAY ||
        prior.length > MAX_CERTIFIED_OVERLAY || !canonicalEnvelope(actual) ||
        !canonicalEnvelope(submitted) || !canonicalEnvelope(prior) ||
        sheet.tombstones !== undefined || Object.keys(sheet).length !== 1) return
    const idsStart = performance.now()
    const old = expectedAppendIds(proof, sheet)
    performance.measure('weft-lab:prepare.overlay-certify-id-domain', { start: idsStart, duration: performance.now() - idsStart })
    if (!old) return
    const gateStart = performance.now()
    const n = prior.length - 2
    if (submitted[n] !== 44 || !sameBytes(submitted.subarray(0, n), prior.subarray(0, n))) return
    if (sameBytes(actual, submitted)) return { stream, page, bytes: actual.slice() }
    if (actual[n] === 44 && sameBytes(actual.subarray(0, n), prior.subarray(0, n))) {
        const fresh = encode({ shapes: sheet.shapes.slice(old.size) })
        if (!sameBytes(actual.subarray(n + 1), fresh.subarray(start.length))) return
        return { stream, page, bytes: actual.slice() }
    }
    // A span proof belongs only to the exact accepted bytes, location and
    // array order that produced it. On stale/absent proof scan prior once;
    // derive current spans directly from full exact row matches.
    const cached = matchesOverlayEncodeCertificate(previousCertificate, stream, page, prior)
        ? previousCertificate?.[rowSpans] : undefined
    performance.measure('weft-lab:prepare.overlay-certify-prefix-gate', { start: gateStart, duration: performance.now() - gateStart })
    const matched = reorderedCanonicalRows(prior, actual, old, sheet, cached)
    if (!matched) return
    const copyStart = performance.now()
    const result: OverlayEncodeCertificate<T> = {
        stream, page, bytes: actual.slice(), reordered: true, [rowSpans]: matched,
    }
    performance.measure('weft-lab:prepare.overlay-certify-copy', { start: copyStart, duration: performance.now() - copyStart })
    return result
}

/**
 * Old rows come from parseOverlay(prior) and may only be reused after
 * applyOps's pure append observer. Keep updated intact for the ordinary
 * signed edit. The old byte prefix must match literally, including raw
 * JSON numbers/props/key order/escaping; no semantic hint is trusted.
 */
export function reparseAppendedOverlay(
    prior: Uint8Array, updated: Uint8Array,
    oldRows: readonly OverlayShape[], applied: OverlayDocument,
): OverlayDocument | undefined {
    const n = prior.length - 2
    if (!oldRows.length || applied.tombstones !== undefined || Object.keys(applied).length !== 1 ||
        applied.shapes.length <= oldRows.length || !oldRows.every((row, i) => applied.shapes[i] === row) ||
        n <= start.length || prior[n - 1] !== 125 || prior[n] !== 93 || prior[n + 1] !== 125 ||
        !sameBytes(prior.subarray(0, start.length), start) ||
        updated.length <= n + 3 || updated[n] !== 44 ||
        updated[updated.length - 2] !== 93 || updated[updated.length - 1] !== 125 ||
        !sameBytes(updated.subarray(0, n), prior.subarray(0, n))) return
    const suffix = updated.subarray(n + 1)
    const bytes = new Uint8Array(start.length + suffix.length)
    bytes.set(start)
    bytes.set(suffix, start.length)
    let tail: OverlayDocument
    try { tail = parseOverlay(bytes) }
    catch { return } // The caller's original full parse reports actual errors.
    if (tail.tombstones !== undefined || !tail.shapes.length ||
        tail.shapes.length !== applied.shapes.length - oldRows.length ||
        tail.shapes.some((row, i) => row.shapeId !== applied.shapes[oldRows.length + i]?.shapeId ||
            row.kind !== 'draw-native' || row.state !== 'live' || row.parentId !== undefined ||
            row.inkChildren !== undefined || row.inkTargets !== undefined)) return

    // parseOverlay already checks unique fresh IDs and claims. The old
    // sheet was likewise verified, but the two domains must be disjoint.
    const ids = new Set(oldRows.map(row => row.shapeId))
    const claims = new Set<string>()
    for (const row of oldRows) for (const part of row.rendered) for (const item of part.items)
        claims.add(itemRefKey(item))
    for (const row of tail.shapes) {
        if (ids.has(row.shapeId)) return
        let owned = false
        for (const part of row.rendered) for (const item of part.items) {
            owned = true
            if (claims.has(itemRefKey(item))) return
        }
        if (!owned) return
    }
    return { shapes: [...oldRows, ...tail.shapes] }
}
