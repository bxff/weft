import { expect, test } from 'bun:test'
import { libraryBodyLimit, readEnvelope, rotationInputs } from '../../apps/cloud/src/library-access'
import { readJson } from '../../apps/cloud/src/request'
import type { Save } from './browser'
import { RotationRequest } from './rotation-request'

// Size and framing only. Reuse an existing wire vector as an opaque payload.
// No request is sent and no stream is opened, signed or written.
const vector = await Bun.file(new URL('../../apps/cloud/test/pack-v3.json', import.meta.url)).json() as {
    scope: string; saves: Save[]; tags: string[]
}
const save = vector.saves[0]!, tag = vector.tags[0]!, root = vector.scope
const envelope = (padding = 0) => JSON.stringify(['A'.repeat(160 + padding), { recovery: 'B'.repeat(80) }])
const access = { root, anchor: save.commitment, generation: 0, before: null, envelope: envelope() }
const address = (n: number) => (root.startsWith('f') ? 'e' : 'f') + n.toString(16).padStart(31, '0')
const read = (init: RequestInit) => readJson(new Request('https://relay.invalid/api/account/library', init), libraryBodyLimit)
function status(check: () => unknown) {
    try { check(); return 200 }
    catch (error) { return (error as { status?: number }).status }
}

test('rotation retains 128 catalogue markers and every fence past 8192 in one request', async () => {
    const rotation = new RotationRequest()
    for (let i = 1; i <= 8192; i++) {
        const stream = address(i)
        rotation.expect({ stream, tag })
        if (i <= 128) rotation.addCatalogue(stream, save)
    }
    rotation.expect({ stream: root, tag })
    const { request, scopes } = rotation.finish(access, save)
    const body = await read(request) as { expected: unknown[]; additional: unknown[] }
    const { tags, catalogues } = rotationInputs(root, body.expected, body.additional)
    expect(tags.size).toBe(8193)
    expect([...tags.keys()]).toEqual(scopes)
    expect(tags.get(root)).toBe(tag)
    expect(catalogues.size).toBe(128)
    expect(catalogues.get(address(128))).toEqual(save)
    expect(rotationInputs(root, body.expected, []).tags.size).toBe(8193)
    expect(status(() => rotationInputs(root, body.expected.slice(0, -1), body.additional))).toBe(409)
    expect(status(() => rotationInputs(root, body.expected.slice(1), body.additional))).toBe(400)
    expect(status(() => rotationInputs(root, [...body.expected, body.expected[0]], body.additional))).toBe(400)
    expect(status(() => rotationInputs(root, body.expected, [...body.additional, body.additional[0]]))).toBe(400)
    expect(status(() => rotationInputs(root, body.expected, [{ stream: root, save }]))).toBe(400)
})

test('SDK and relay enforce the same byte limit before rotation', async () => {
    const rotation = new RotationRequest()
    rotation.expect({ stream: root, tag })
    // Leave room for the password envelope's separate 6 MiB limit.
    const bytes = JSON.stringify(save).length
    for (let i = 0; i < Math.ceil((2 << 20) / bytes); i++) {
        rotation.expect({ stream: address(i), tag })
        rotation.addCatalogue(address(i), save)
    }
    const { request } = rotation.finish(access, save)
    const room = libraryBodyLimit - (request.body as string).length
    const padded = { ...access, envelope: envelope(room) }
    readEnvelope(padded.envelope)
    const exact = rotation.finish(padded, save).request
    expect((exact.body as string).length).toBe(libraryBodyLimit)
    await read(exact)
    // Same number of characters but one additional UTF-8 byte.
    const over = { ...access, envelope: padded.envelope.replace('A', 'é') }
    expect(status(() => rotation.finish(over, save))).toBe(413)
    await expect(read({ ...exact, body: exact.body + ' ' })).rejects.toMatchObject({ status: 413 })
    const overflow = new RotationRequest()
    expect(status(() => {
        for (let i = 0; i <= libraryBodyLimit / bytes; i++) overflow.addCatalogue(address(i), save)
    })).toBe(413)
    expect(status(() => overflow.finish(access, save))).toBe(413)
})
