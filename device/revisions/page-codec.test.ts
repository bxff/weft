import { expect, test } from 'bun:test'
import { END_MARKER, RmDocument } from '../../packages/rm-format/src/index'
import { page_codec as standalone } from '../../packages/rm-format/src/standalone-codec'
import init, { Kind, Vault, page_codec, type InitOutput } from '../target/revisions/weft_revisions.js'

test('the editor and offline SDK use the same page fields without retaining scratch views', async () => {
    const module = await init({ module_or_path: await Bun.file(
        new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    const hosted = page_codec()
    const sdk = standalone()
    expect(hosted).toBe(module)
    expect(hosted.memory).not.toBe(sdk.memory)
    for (const [name, value] of Object.entries(sdk)) {
        if (typeof value === 'function') expect(typeof hosted[name]).toBe('function')
    }

    const authorUuid = '03020100-0504-0706-0809-0a0b0c0d0e0f'
    const doc = RmDocument.empty(authorUuid)
    doc.appendLine({
        kind: 'line', tool: 2, color: 0, thicknessScale: 1, startingLength: 0,
        moveId: null, timestamp: END_MARKER,
        points: [{ x: 0, y: 1, width: 8, speed: 2, pressure: 127, direction: 1 }],
    }, { authorUuid })
    const page = doc.serialize()
    // Include an unfamiliar optional record with a header extension.
    const extended = Uint8Array.of(...page, 3, 0, 0, 0, 1, 0, 1, 251, 42, 8, 9, 10)
    const broken = extended.slice(0, -1)
    const call = (api: InitOutput, input: Uint8Array, numbers?: Float64Array) => {
        api.prepare(numbers?.length ?? 0, input.length)
        new Uint8Array(api.memory.buffer, api.data(0), input.length).set(input)
        if (numbers) new Float64Array(api.memory.buffer, api.values(0), numbers.length).set(numbers)
        const ok = numbers ? api.encode() : api.decode(1, 0)
        return {
            ok,
            bytes: new Uint8Array(api.memory.buffer, api.data(1), api.byte_count()).slice(),
            fields: new Float64Array(api.memory.buffer, api.values(1), api.value_count()).slice(),
        }
    }
    const decoded = call(module, extended)
    expect(decoded.ok).toBe(1)
    expect(decoded).toEqual(call(sdk as unknown as InitOutput, extended))
    const rejected = call(module, broken)
    expect(rejected.ok).toBe(0)
    expect(rejected).toEqual(call(sdk as unknown as InitOutput, broken))

    // Grow memory through the other bindings between page operations.
    using vault = new Vault(new Uint8Array(16), Vault.generate_key())
    const encrypted = vault.seal(Kind.Data, extended)
    module.memory.grow(1)
    expect(call(module, decoded.bytes, decoded.fields).bytes).toEqual(extended)
    expect(vault.open(Kind.Data, Vault.id(encrypted), encrypted)).toEqual(extended)
})
