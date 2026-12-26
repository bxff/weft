import { beforeAll, expect, test } from 'bun:test'
import init, { ClientLog, Vault, read_pdf } from '../target/revisions/weft_revisions.js'
import { sealSource } from './import-source'
import { randomKey, withBlobs } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

test('a detached checkpoint paper read verifies the complete selected original under this book key', async () => {
    const key = { library: crypto.randomUUID().replaceAll('-', ''), key: randomKey(), relay: 'http://127.0.0.1' }
    const original = new Uint8Array((5 << 20) + 17)
    original.set(new TextEncoder().encode('%PDF-1.7\n'))
    original[4 << 20] = 44
    original[original.length - 1] = 91
    const { index, sealed } = await sealSource({ key, generation: 0, files: new Map([['pdf', original]]) })
    if (!index || !sealed.objects) throw Error('no checkpoint for this import')
    const { info, manifest, tag } = index
    const vault = Vault.from_hex(key.library, key.key)
    const other = Vault.from_hex(key.library, randomKey())
    const log = new ClientLog(vault)
    try {
        expect(log.pdf_plan(tag)).toBeUndefined()
        withBlobs(new Map([[info.id, manifest]]), b => log.resume(info.id, b, undefined))
        const plan = log.pdf_plan(tag)
        if (!plan) throw Error('missing PDF plan')
        const objects = new Map(sealed.objects)
        const { ids, digest, len } = JSON.parse(plan)
        expect(ids.length).toBeGreaterThan(1)
        expect(Buffer.from(read_pdf(vault, plan, objects)).equals(Buffer.from(original))).toBe(true)
        expect(() => read_pdf(other, plan, objects)).toThrow()
        const damaged = new Map(objects)
        const id = ids.at(-1)
        damaged.delete(id)
        expect(() => read_pdf(vault, plan, damaged)).toThrow()
        const chunk = objects.get(id)!.slice()
        chunk[0] = chunk[0]! ^ 1
        damaged.set(id, chunk)
        expect(() => read_pdf(vault, plan, damaged)).toThrow()
        expect(() => read_pdf(vault, JSON.stringify({ ids, digest, len: len - 1 }), objects)).toThrow()
        digest[0] ^= 1
        expect(() => read_pdf(vault, JSON.stringify({ ids, digest, len }), objects)).toThrow()
    } finally { log.free(); vault.free(); other.free() }
})
