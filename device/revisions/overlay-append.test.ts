import { expect, test } from 'bun:test'
import { parseOverlay, reparseAppendedOverlay, plainFreshAppend, encodeAppendedOverlay,
    certifyAcceptedOverlay, matchesOverlayEncodeCertificate, canonicalRowSpans } from './overlay-append'
import type { OverlayShape } from '../../packages/sync-engine/src/types'

const author = '11111111-1111-4111-8111-111111111111'
const encode = (x: unknown) => new TextEncoder().encode(JSON.stringify(x))
const raw = (s: string) => new TextEncoder().encode(s)
const text = new TextDecoder()
const appendProof = (old: readonly OverlayShape[], fresh: readonly OverlayShape[]) => ({
    oldIds: old.map(row => row.shapeId), freshIds: fresh.map(row => row.shapeId),
})
const row = (id: string, clock: number): OverlayShape => ({
    shapeId: id, kind: 'draw-native', x: 0, y: 0, rotation: 0,
    props: { color: 'a', segments: [{ path: 'a' }] }, version: { ts: 1, actor: 'web' },
    renderRevision: id, state: 'live',
    rendered: [{ partKey: 'whole', contentHash: id, items: [{ authorUuid: author, clock }] }],
})

test('exact previous JSON and untouched rows reuse only old parsed objects', () => {
    const prior = encode({ shapes: [row('old', 14), row('old2', 15)] })
    const old = parseOverlay(prior).shapes
    const fresh = row('new', 16)
    fresh.x = -0
    const applied = { shapes: [...old, fresh, row('new2', 17)] }
    const updated = encode(applied)
    const actual = reparseAppendedOverlay(prior, updated, old, applied)!
    expect(actual).toEqual(parseOverlay(updated))
    expect(actual.shapes[0]).toBe(old[0])
    expect(actual.shapes[1]).toBe(old[1])
    expect(actual.shapes[2]).not.toBe(fresh)
    expect(Object.is(actual.shapes[2]!.x, -0)).toBe(false)
})

test('raw spelling differences, stale refs, reordered and mixed sheets fall back', () => {
    const canonical = text.decode(encode({ shapes: [row('old', 14)] }))
    for (const spelling of [
        ' ' + canonical,
        canonical.replace('"x":0', '"x":-0'),
        canonical.replace('"x":0', '"x":0.0'),
        canonical.replace('"color":"a"', '"color":"\\u0061"'),
        canonical.replace('"color":"a"', '"2":2,"1":1,"color":"a"'),
        canonical.replace(/}\]}/, '} ]}'),
    ]) {
        const prior = raw(spelling)
        const old = parseOverlay(prior).shapes
        const applied = { shapes: [...old, row('new', 15)] }
        expect(reparseAppendedOverlay(prior, encode(applied), old, applied)).toBeUndefined()
    }
    const prior = raw(canonical)
    const old = parseOverlay(prior).shapes
    const applied = { shapes: [...old, row('new', 15)] }
    const stale = { shapes: [structuredClone(old[0]!), row('new', 15)] }
    expect(reparseAppendedOverlay(prior, encode(stale), old, stale)).toBeUndefined()
    const reordered = { shapes: [applied.shapes[1]!, applied.shapes[0]!] }
    expect(reparseAppendedOverlay(prior, encode(reordered), old, reordered)).toBeUndefined()
    const tombstones = { ...applied, tombstones: {} }
    expect(reparseAppendedOverlay(prior, encode(tombstones), old, tombstones)).toBeUndefined()
    const mixed = { shapes: [...old, { ...row('new', 15), kind: 'text' as const }] }
    expect(reparseAppendedOverlay(prior, encode(mixed), old, mixed)).toBeUndefined()
})

test('duplicate old/new IDs and overlapping native claims never use tail parse', () => {
    const prior = encode({ shapes: [row('old', 14)] })
    const old = parseOverlay(prior).shapes
    for (const fresh of [
        [row('old', 15)], [row('new', 14)],
        [row('new', 15), row('new', 16)], [row('new', 15), row('other', 15)],
    ]) {
        const applied = { shapes: [...old, ...fresh] }
        const updated = encode(applied)
        expect(reparseAppendedOverlay(prior, updated, old, applied)).toBeUndefined()
        expect(() => parseOverlay(updated)).toThrow('Invalid page overlay')
    }
    const applied = { shapes: [...old, row('new', 15)] }
    const updated = text.decode(encode(applied))
    for (const malformed of [
        updated.slice(0, -2) + ',]}',
        updated.slice(0, -1) + ',"wrong":true}',
        updated + 'null]}',
        updated + ' ',
    ]) expect(reparseAppendedOverlay(prior, raw(malformed), old, applied)).toBeUndefined()
})


test('accepted canonical append certificate is location and exact-byte bound', () => {
    const stream = {}, peer = {}, page = 'page-a'
    const prior = encode({ shapes: [row('old', 14)] })
    const old = parseOverlay(prior).shapes
    const applied = { shapes: [...old, row('new', 15)] }
    const submitted = encode(applied)
    expect(plainFreshAppend(old, applied)).toBe(true)
    const sheet = reparseAppendedOverlay(prior, submitted, old, applied)!
    // No prepared or unaccepted draft can become a certificate.
    expect(certifyAcceptedOverlay(stream, page, undefined, submitted, prior, appendProof(old, applied.shapes.slice(old.length)), sheet)).toBeUndefined()
    expect(certifyAcceptedOverlay(stream, page, submitted, submitted, prior, undefined, sheet)).toBeUndefined()
    const certified = certifyAcceptedOverlay(stream, page, submitted, submitted, prior, appendProof(old, applied.shapes.slice(old.length)), sheet)!
    expect(certified.bytes).not.toBe(submitted)
    expect(matchesOverlayEncodeCertificate(certified, stream, page, submitted)).toBe(true)
    expect(matchesOverlayEncodeCertificate(certified, peer, page, submitted)).toBe(false)
    expect(matchesOverlayEncodeCertificate(certified, stream, 'page-b', submitted)).toBe(false)
    expect(matchesOverlayEncodeCertificate(certified, stream, page, prior)).toBe(false)
    const reordered = encode({ shapes: [applied.shapes[1], old[0]] })
    const reorderedCert = certifyAcceptedOverlay(stream, page, reordered, submitted, prior,
        appendProof(old, applied.shapes.slice(old.length)), parseOverlay(reordered))!
    expect(reorderedCert.reordered).toBe(true)
    expect(reorderedCert.bytes).toEqual(encode(parseOverlay(reordered)))
    submitted[0] = 0
    expect(matchesOverlayEncodeCertificate(certified, stream, page, submitted)).toBe(false)
})

test('fresh tail encoding is exactly the ordinary full stringify and parse', () => {
    const stream = {}
    const prior = encode({ shapes: [row('older', 13), row('old', 14)] })
    const old = parseOverlay(prior).shapes
    const first = { shapes: [...old, row('new', 15)] }
    const accepted = encode(first)
    const cert = certifyAcceptedOverlay(stream, 'p', accepted, accepted, prior,
        appendProof(old, first.shapes.slice(old.length)), parseOverlay(accepted))!
    const before = parseOverlay(accepted).shapes
    const newRow = row('next', 16)
    newRow.props = { text: 'ü🐈"\\', numeric: { 2: 'b', 1: 'a' }, zero: -0, missing: undefined }
    const draft = { shapes: [...before, newRow, row('next2', 17)] }
    expect(matchesOverlayEncodeCertificate(cert, stream, 'p', accepted)).toBe(true)
    expect(plainFreshAppend(before, draft)).toBe(true)
    const bytes = encodeAppendedOverlay(accepted, before, draft)!
    expect(bytes).toEqual(encode(draft))
    expect(reparseAppendedOverlay(accepted, bytes, before, draft)).toEqual(parseOverlay(encode(draft)))
    const next = certifyAcceptedOverlay(stream, 'p', bytes, bytes, accepted,
        appendProof(before, draft.shapes.slice(before.length)), parseOverlay(bytes))
    expect(matchesOverlayEncodeCertificate(next, stream, 'p', bytes)).toBe(true)
})

test('exact old row spans and independently canonical fresh rows may propagate across reordering', () => {
    const stream = {}
    const prior = encode({ shapes: [row('old', 14)] })
    const old = parseOverlay(prior).shapes
    const a = row('a', 15), b = row('b', 16)
    const submitted = encode({ shapes: [...old, a, b] })
    const proof = appendProof(old, [a, b])
    const accepted = encode({ shapes: [...old, b, a] })
    expect(certifyAcceptedOverlay(stream, 'p', accepted, submitted, prior, proof, parseOverlay(accepted))).toBeDefined()
    const noncanonical = raw(text.decode(accepted).replace('"x":0,"y":0,"rotation":0,"props"', '"x":-0,"y":0,"rotation":0,"props"'))
    expect(certifyAcceptedOverlay(stream, 'p', noncanonical, submitted, prior, proof, parseOverlay(noncanonical))).toBeUndefined()
    const actualText = text.decode(accepted)
    const freshZeroAt = actualText.lastIndexOf('"x":0')
    const freshZero = raw(actualText.slice(0, freshZeroAt) + '"x":-0' + actualText.slice(freshZeroAt + '"x":0'.length))
    expect(certifyAcceptedOverlay(stream, 'p', freshZero, submitted, prior, proof, parseOverlay(freshZero))).toBeUndefined()
    const insertedBetween = encode({ shapes: [b, ...old, a] })
    const interleaved = certifyAcceptedOverlay(stream, 'p', insertedBetween, submitted, prior, proof, parseOverlay(insertedBetween))!
    expect(interleaved.reordered).toBe(true)
    expect(interleaved.bytes).toEqual(encode(parseOverlay(insertedBetween)))
    const changedOld = encode({ shapes: [{ ...old[0], x: 5 }, b, a] })
    expect(certifyAcceptedOverlay(stream, 'p', changedOld, submitted, prior, proof, parseOverlay(changedOld))).toBeUndefined()
})

test('mixed edits and nonordinary fresh JSON cannot certify a different serialization', () => {
    const prior = encode({ shapes: [row('old', 14)] })
    const old = parseOverlay(prior).shapes
    const normal = row('new', 15)
    expect(plainFreshAppend(old, { shapes: [structuredClone(old[0]!), normal] })).toBe(false)
    expect(plainFreshAppend(old, { shapes: [...old, normal], tombstones: {} })).toBe(false)
    const withToJSON = { ...normal, toJSON(key: string) { return { ...normal, shapeId: key } } }
    expect(plainFreshAppend(old, { shapes: [...old, withToJSON] })).toBe(false)
    const accessor = { ...normal, get props() { return { value: 1 } } }
    expect(plainFreshAppend(old, { shapes: [...old, accessor] })).toBe(false)
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(plainFreshAppend(old, { shapes: [...old, { ...normal, props: cycle }] })).toBe(false)
})


test('canonical row scanner preserves exact escaped and UTF-8 row boundaries', () => {
    const a = row('a', 14), b = row('b', 15)
    a.props = { path: 'a"}],{[\\ü🐈', child: [{ text: '\\"[}\\' }] }
    const bytes = encode({ shapes: [a, b] })
    const spans = canonicalRowSpans(bytes)!
    expect(spans).toHaveLength(2)
    expect(bytes.subarray(spans[0]!.start, spans[0]!.end)).toEqual(encode(a))
    expect(bytes.subarray(spans[1]!.start, spans[1]!.end)).toEqual(encode(b))
    expect(canonicalRowSpans(raw('{"shapes":[]}'))).toBeUndefined()
    for (const bad of [
        ' ' + text.decode(bytes), text.decode(bytes) + ' ',
        text.decode(bytes).replace('},{', '}, {'),
        '{"shapes":[{"x":[}]}', '{"shapes":[{"x":1},]}',
        '{"shapes":[{"x":"unterminated}]}', '{"shapes":[{}]},{"extra":[]}',
        '{"shapes":[{}],"tombstones":{}}',
    ]) expect(canonicalRowSpans(raw(bad))).toBeUndefined()
    expect(canonicalRowSpans(new Uint8Array((2 << 20) + 1))).toBeUndefined()
})

test('interleaved certification rejects changed/missing/duplicate old and unexpected fresh rows', () => {
    const stream = {}
    const prior = encode({ shapes: [row('old1', 14), row('old2', 15)] })
    const old = parseOverlay(prior).shapes
    const a = row('a', 16), b = row('b', 17)
    const submitted = encode({ shapes: [...old, a, b] })
    const proof = appendProof(old, [a, b])
    const certify = (bytes: Uint8Array, sheet = parseOverlay(bytes)) =>
        certifyAcceptedOverlay(stream, 'p', bytes, submitted, prior, proof, sheet)
    const accepted = encode({ shapes: [b, old[1], a, old[0]] })
    const result = certify(accepted)!
    expect(result.reordered).toBe(true)
    expect(result.bytes).toEqual(encode(parseOverlay(accepted)))
    expect(matchesOverlayEncodeCertificate(result, stream, 'p', accepted)).toBe(true)
    expect(matchesOverlayEncodeCertificate(result, {}, 'p', accepted)).toBe(false)
    for (const altered of [
        { shapes: [b, old[1], a, { ...old[0]!, x: 1 }] },
        { shapes: [b, old[1], a] },
        { shapes: [b, old[1], a, row('unknown', 18)] },
        { shapes: [b, old[1], a, old[0], row('extra', 18)] },
        { shapes: [b, old[1], old[0]] },
        { shapes: [b, old[1], row('unknown', 18), old[0]] },
        { shapes: [b, old[1], a, old[0]], tombstones: {} },
    ]) expect(certify(encode(altered))).toBeUndefined()
    // Defense in depth against an invalid duplicate ID domain (ordinary
    // parseOverlay would already reject such a sheet).
    const duplicate = { shapes: [b, old[1]!, a, old[1]!] }
    expect(certify(encode(duplicate), duplicate)).toBeUndefined()
    const noncanonical = text.decode(accepted)
    const freshZero = raw(noncanonical.replace('"x":0', '"x":-0'))
    expect(certify(freshZero)).toBeUndefined()
    const escapedFresh = raw(noncanonical.replace('"color":"a"', '"color":"\\u0061"'))
    expect(certify(escapedFresh)).toBeUndefined()
    const oldZeroAt = noncanonical.lastIndexOf('"x":0')
    const oldZero = raw(noncanonical.slice(0, oldZeroAt) + '"x":-0' + noncanonical.slice(oldZeroAt + '"x":0'.length))
    expect(certify(oldZero)).toBeUndefined()
})


test('accepted spans are derived by exact byte walk and reused only for the exact prior', () => {
    const stream = {}, prior = encode({ shapes: [row('old1', 14), row('old2', 15)] })
    const old = parseOverlay(prior).shapes
    const a = row('a', 16), b = row('b', 17)
    const firstSubmitted = encode({ shapes: [...old, a, b] })
    const firstActual = encode({ shapes: [b, old[1], a, old[0]] })
    const first = certifyAcceptedOverlay(stream, 'p', firstActual, firstSubmitted, prior,
        appendProof(old, [a, b]), parseOverlay(firstActual))!
    expect(first.reordered).toBe(true)
    expect(first.bytes).toEqual(encode(parseOverlay(firstActual)))

    const before = parseOverlay(firstActual).shapes
    const c = row('c', 18), d = row('d', 19)
    c.props = { path: 'escaped " }],[ \\ ø🐈' }
    const secondSubmitted = encode({ shapes: [...before, c, d] })
    const secondActual = encode({ shapes: [d, before[3], c, before[0], before[1], before[2]] })
    const proof = appendProof(before, [c, d])
    const sheet = parseOverlay(secondActual)
    const reuse = () => performance.getEntriesByName('weft-lab:overlay-encode-prior-spans-reused').length
    const scans = () => performance.getEntriesByName('weft-lab:overlay-encode-prior-spans-scanned').length
    const r = reuse(), s = scans()
    const result = certifyAcceptedOverlay(stream, 'p', secondActual, secondSubmitted, firstActual, proof, sheet, first)!
    expect(result.reordered).toBe(true)
    expect(result.bytes).toEqual(encode(sheet))
    expect(reuse() - r).toBe(1)
    expect(scans() - s).toBe(0)

    // Stale stream, page or bytes cannot reuse offsets. The independent
    // ordinary prior scanner can still prove the request from scratch.
    for (const [actualStream, page, certificate] of [
        [{}, 'p', first],
        [stream, 'other', first],
        [stream, 'p', result],
        [stream, 'p', undefined],
    ] as const) {
        const r0 = reuse(), s0 = scans()
        const cold = certifyAcceptedOverlay(actualStream, page, secondActual, secondSubmitted, firstActual, proof, sheet, certificate)!
        expect(cold.bytes).toEqual(encode(sheet))
        expect(reuse() - r0).toBe(0)
        expect(scans() - s0).toBe(1)
    }

    // The walk must consume the complete raw envelope, not merely match
    // known row contents somewhere within it. Whitespace or added bytes
    // at a separator miss even though ordinary JSON parse accepts spaces.
    const spaced = raw(text.decode(secondActual).replace('},{', '}, {'))
    expect(certifyAcceptedOverlay(stream, 'p', spaced, secondSubmitted, firstActual, proof, parseOverlay(spaced), first)).toBeUndefined()
    const extra = raw(text.decode(secondActual).slice(0, -2) + ',]}')
    expect(certifyAcceptedOverlay(stream, 'p', extra, secondSubmitted, firstActual, proof, sheet, first)).toBeUndefined()
    const changedOld = encode({ shapes: [d, { ...before[3], x: 1 }, c, before[0], before[1], before[2]] })
    expect(certifyAcceptedOverlay(stream, 'p', changedOld, secondSubmitted, firstActual, proof, parseOverlay(changedOld), first)).toBeUndefined()
})
