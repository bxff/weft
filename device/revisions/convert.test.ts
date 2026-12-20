import { beforeAll, expect, test } from 'bun:test'
import { MemoryStorage } from '../../packages/sync-engine/src/storage'
import init, { ClientLog, EditSet, PreviousLog, Vault } from '../target/revisions/weft_revisions.js'
import type { Save, Sealed } from './browser'
import { convert, ImportFailure } from './convert'
import { Stream, unpack, withBlobs } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const ink = '10000000-1111-4111-8111-111111111111/ink'
const library = '01'.repeat(16)
const key = '02'.repeat(32)
const receive = (log: ClientLog, row: Sealed) => withBlobs(row.objects ?? new Map(), b => log.receive(JSON.stringify(row.save), b))

for (const scenario of ['conflict before upload', 'conflict on retry', 'conflict during upload', 'empty export', 'independent edit']) {
    test('import reads the combined notebook with ' + scenario, async () => {
        const stream = new Stream({ library, key, relay: 'https://relay.invalid' }, {
            store: new MemoryStorage(), token: async () => 'unused', generation: 0,
        })
        try {
            // The fixture and the separate v3 enrollment both materialize
            // alone. An opaque page and native ink cannot occupy one path.
            const source = await Bun.file(new URL('./tests/fixtures/restore-v2.json', import.meta.url)).json()
            const bytes = source.siblings[0]
            const sealed = Buffer.from(bytes, 'base64')
            const id = Vault.id(sealed)
            using input = new PreviousLog(stream.vault)
            const [branch, parent] = input.route(id, sealed)
            const edit = new EditSet()
            edit.put(scenario === 'independent edit' ? 'other' : ink, undefined, new Uint8Array([7]))
            const local = unpack(stream.log.prepare(JSON.stringify({
                seed: '03'.repeat(32), seq: 1, now: 1, previous: [0, 0], generation: 0, kind: 'edit',
            }), edit, ''))
            if (scenario !== 'conflict during upload') {
                receive(stream.log, local)
                expect(stream.log.state_hash()).toHaveLength(64)
            }
            if (scenario === 'conflict on retry' || scenario === 'empty export') {
                input.ingest(id, sealed, branch!, parent!, true)
                input.convert(0)
                receive(stream.log, unpack(input.take()!))
                expect(stream.confirmed(id)).toBeFalse()
            }

            using remote = new ClientLog(stream.vault)
            const uploaded: Save[] = []
            stream.request = async (path, init) => {
                if (path.startsWith('/api/encrypted/v3/import?')) {
                    const rows = scenario === 'empty export' ? [] : [{ id, branch, parent, library, bytes }]
                    return Response.json({ rows, next: null })
                }
                if (path === stream.path + 'append') {
                    const { saves }: { saves: Save[] } = JSON.parse(String(init?.body))
                    for (const save of saves) {
                        withBlobs(new Map(), b => remote.receive(JSON.stringify(save), b))
                        uploaded.push(save)
                    }
                    if (scenario === 'conflict during upload') receive(stream.log, local)
                    return Response.json({ ok: true })
                }
                if (path === stream.path + 'inventory') return Response.json({
                    version: 3, generation: 0, have: JSON.parse(remote.have()), tag: remote.tag(), checkpoints: [],
                })
                if (path === stream.path + 'read') return Response.json({ saves: uploaded })
                throw Error('Unexpected import request ' + path)
            }
            if (scenario === 'independent edit') {
                await convert(stream, id)
                expect(stream.log.state_hash()).toHaveLength(64)
            } else {
                const error = await convert(stream, id).catch((cause: unknown) => cause)
                expect(error).toBeInstanceOf(ImportFailure)
                expect((error as ImportFailure).cause).toBe('Page needs an earlier edit or an updated reader')
            }
            const sent = scenario === 'conflict during upload' || scenario === 'independent edit'
            expect(uploaded).toHaveLength(sent ? 1 : 0)
            expect(stream.confirmed(id)).toBe(sent)
            expect(stream.log.contains(local.save.commitment)).toBeTrue()
        } finally { stream.close() }
    })
}

test('a large transfer acknowledges small prefixes without splitting a signed save', async () => {
    const stream = new Stream({ library, key, relay: 'https://relay.invalid' }, {
        store: new MemoryStorage(), token: async () => 'unused', generation: 0,
    })
    const batches: number[][] = []
    stream.request = async (path, init) => {
        expect(path).toBe(stream.path + 'append')
        const { saves }: { saves: Save[] } = JSON.parse(String(init?.body))
        batches.push(saves.map(s => s.seq))
        return Response.json({ ok: true })
    }
    try {
        const rows: Save[] = [400, 400, 400, 1200, 1].map((kb, i) => ({
            writer: key, seq: i + 1, generation: 0, commitment: key, signature: '', sealer: key,
            seal: '', header: '', body: 'A'.repeat(kb * 1024), objects: [],
        }))
        await stream.send(rows)
        expect(batches).toEqual([[1, 2], [3], [4], [5]])
    } finally { stream.close() }
})
