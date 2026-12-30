import { beforeAll, expect, test } from 'bun:test'
import init, { encode_append } from '../target/revisions/weft_revisions.js'
import { prepare, prepareAppend, unpackAppend } from '../../apps/cloud/src/pack-codec'
import { identity, reseal, save, type Save } from '../../apps/cloud/test/pack-fixture'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

// Exercise the browser's Rust encoder against the relay and independent
// signing fixture. Comparing only decoded ciphertext could miss a change
// to the stored index, attachment order, receipt or quota charge.
const scope = 'a'.repeat(32)
const pack = (saves: Save[]) => encode_append(JSON.stringify(saves))
function roundTrip(stream: string, saves: Save[]) {
    const bytes = pack(saves)
    const rows = unpackAppend(bytes).map(row => ({
        ...row, header: row.header.toString('base64'), body: row.body.toString('base64'),
    }))
    expect(rows).toEqual(saves)
    expect(prepareAppend(stream, bytes)).toEqual(prepare(stream, saves))
    return bytes.byteLength
}

test('ordinary appends preserve the existing v3 interoperability vector', async () => {
    const vector = await Bun.file(new URL('../../apps/cloud/test/pack-v3.json', import.meta.url)).json() as {
        scope: string; saves: Save[]
    }
    roundTrip(vector.scope, vector.saves)
})

test('a drag with one file ID fits the documented 739-byte request', () => {
    // Match the two ciphertext lengths of the recorded example using
    // fresh data and the fixture's own nonce, tag and random prefix.
    const move = save(identity(), scope, 2, 0, ['62'.repeat(32)], Buffer.alloc(323), Buffer.alloc(97))
    expect(Buffer.from(move.header, 'base64').length).toBe(125)
    expect(Buffer.from(move.body, 'base64').length).toBe(383)
    expect(JSON.stringify({ saves: [move] }).length).toBe(1330)
    expect(roundTrip(scope, [move])).toBe(739)
})

test('a batch pays for one writer and one starting sequence, including across 127', () => {
    const key = identity()
    const saves = Array.from({ length: 30 }, (_, i) => save(key, scope, 110 + i))
    const single = saves.map(s => pack([s]).byteLength)
    // Singles carry generation, writer, start and count. The batch keeps
    // that prefix only for the first row.
    const extra = saves.slice(1).reduce((n, s) => n + (s.seq < 128 ? 35 : 36), 0)
    const size = roundTrip(scope, saves)
    expect(size).toBe(single.reduce((n, bytes) => n + bytes, 0) - extra)
    expect(size).toBeLessThan(JSON.stringify({ saves }).length / 2)
})

test('runs retain arrival order across writers, holes, duplicates and a full page', () => {
    const a = identity(), b = identity()
    const generation = 0xffffffff, last = Number.MAX_SAFE_INTEGER
    const one = save(a, scope, 1, generation, ['01'.repeat(32), 'dd'.repeat(32)], Buffer.alloc(17000))
    const saves = [one, save(b, scope, 2, generation), one, save(b, scope, last - 1, generation), save(b, scope, last, generation)]
    while (saves.length < 500) saves.push(save(a, scope, saves.length + 400, generation))
    roundTrip(scope, saves)
    expect(() => pack([...saves, one])).toThrow()
})

test('a second signer or generation is never silently folded into an ordinary batch', () => {
    const a = identity(), b = identity()
    const first = save(a, scope, 1), second = save(a, scope, 2)
    const replacement = reseal(b, scope, first, 0)
    expect(() => prepare(scope, [replacement], true)).not.toThrow()
    expect(() => pack([replacement])).toThrow()
    expect(() => pack([first, reseal(a, scope, second, 1)])).toThrow()
})
