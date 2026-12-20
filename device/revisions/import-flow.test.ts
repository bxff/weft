import { beforeAll, expect, test } from 'bun:test'
import { flowSeeds } from '../../scripts/flow-seeds'
import { RmDocument } from '../../packages/rm-format/src/index'
import { Kind, ClientLog, Vault } from '../target/revisions/weft_revisions.js'
import type { Save } from './browser'
import { init, Library, MemoryStorage, RelayUnavailable } from './client'
import { Stream, withBlobs } from './stream'

beforeAll(async () => {
    await init({
        module_or_path: await Bun.file(
            new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)
        ).arrayBuffer(),
    })
})

const relay = 'https://relay.invalid'
const key = '02'.repeat(32)
const token = async () => {
    throw Error('Unexpected network access')
}
const page = '10000000-1111-4111-8111-111111111111'
const overlay = page + '/overlay'
const encode = (value: unknown) => Buffer.from(JSON.stringify(value))
const ink = () => RmDocument.empty(page).serialize()

// Literal Edit packets in the v2 postcard format used by legacy/tests.rs.
// The production reader verifies their routes and before/after fingerprints.
function archive(index: number) {
    const library = index.toString(16).padStart(32, '0')
    const vault = Vault.from_hex(library, key)
    const log = new ClientLog(vault)
    const rows: { id: string; parent: string; branch: string; library: string; bytes: string }[] = []
    const saves: Save[] = []
    const files = new Map<string, Uint8Array>()
    const length = (n: number): number[] => (n < 128 ? [n] : [128 | (n & 127), ...length(n >>> 7)])
    const blob = (b: Uint8Array) => [...length(b.length), ...b]
    const fingerprint = (b?: Uint8Array) => (b ? [1, ...Buffer.from(Vault.id(b), 'hex'), ...length(b.length)] : [0])
    function edit(changes: Record<string, Uint8Array>) {
        const parent = rows.at(-1)?.id ?? 'new'
        const bytes = [
            ...blob(Buffer.from(library)),
            ...blob(Buffer.from(parent)),
            0,
            0,
            ...length(Object.keys(changes).length),
        ]
        for (const name of Object.keys(changes).sort()) {
            const after = changes[name]!
            bytes.push(
                ...blob(Buffer.from(name)),
                ...fingerprint(files.get(name)),
                ...fingerprint(after),
                0,
                0,
                ...blob(after)
            )
            files.set(name, after)
        }
        const sealed = vault.seal(Kind.Revision, Uint8Array.from(bytes))
        rows.push({
            id: Vault.id(sealed),
            parent,
            branch: library,
            library,
            bytes: Buffer.from(sealed).toString('base64'),
        })
    }
    return { library, log, rows, saves, edit, files, vault }
}

async function recoverImport(seed: number) {
    let state = seed
    const pick = (n: number) => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) % n
    const root = archive(0)
    const books = Array.from({ length: 50 + pick(7) }, (_, i) => archive(i + 1))
    const store = new MemoryStorage()
    const original = Stream.prototype.request
    try {
        const entries = books.map((book, i) => {
            const document = (i + 1).toString(16).padStart(8, '0') + '-2222-4222-8222-222222222222'
            const metadata = JSON.stringify({ type: 'DocumentType', visibleName: 'Document ' + i, parent: '' })
            book.edit({
                content: encode({
                    fileType: 'notebook',
                    formatVersion: 2,
                    cPages: { pages: [{ id: page, idx: { value: 'aa' } }] },
                }),
                [page + '/ink']: ink(),
            })
            // Lose the first acknowledgement of a transfer spanning three
            // 500-save batches. Short cases vary write and export boundaries.
            const count = seed === 0 && i === 8 ? 1001 : 1 + pick(5)
            for (let seq = 1; seq <= count; seq++) {
                book.edit({
                    'origin/point': encode({
                        document,
                        page,
                        floor: 0,
                        point: { kind: 'op', seq, ts: Math.ceil(seq / 20), author: 'pen' },
                    }),
                    [overlay]: encode({ shapes: [], tombstones: { ['mark' + i]: { ts: seq, actor: 'pen' } } }),
                })
            }
            return {
                document,
                metadata,
                book: { library: book.library, key, revision: book.rows.at(-1)!.id, kind: 'notebook' },
            }
        })
        root.edit({ directory: encode(entries) })
        const profile = JSON.stringify({ version: 2, relay, library: root.library, key, revision: root.rows[0]!.id })
        const scopes = new Map([root, ...books].map((book) => [book.library, book]))
        const stops = [8, 22, 49].map((i, j) => ({
            scope: books[i]!.library,
            stage: ['append', 'read', 'export'][(j + seed) % 3],
        }))
        const retried = new Set(stops.filter((s) => s.stage !== 'export').map((s) => s.scope))
        let paused = false
        const visits = new Map<string, number>()
        Stream.prototype.request = async function (path, init) {
            const book = scopes.get(this.scope)!
            const pause = (stage: string) => {
                if (stops[0]?.scope === this.scope && stops[0].stage === stage) {
                    stops.shift()
                    paused = true
                    throw new RelayUnavailable('Paused transfer')
                }
            }
            if (path.startsWith('/api/encrypted/v3/import?')) {
                expect(new URL(path, relay).searchParams.get('library')).toBe(this.scope)
                pause('export')
                const start = Number(new URL(path, relay).searchParams.get('after'))
                if (!start) visits.set(book.library, (visits.get(book.library) ?? 0) + 1)
                const end = start + 1 + pick(45)
                return Response.json({
                    rows: book.rows.slice(start, end),
                    next: end < book.rows.length ? String(end) : null,
                })
            }
            if (path === this.path + 'inventory')
                return Response.json({
                    version: 3,
                    generation: 0,
                    have: JSON.parse(book.log.have()),
                    tag: book.log.tag(),
                    checkpoints: [],
                })
            if (path === this.path + 'append') {
                const { saves }: { saves: Save[] } = JSON.parse(String(init?.body))
                for (const save of saves) {
                    expect(withBlobs(new Map(), (b) => book.log.receive(JSON.stringify(save), b))).toBeTrue()
                    book.saves.push(save)
                }
                pause('append')
                return Response.json({ ok: true })
            }
            if (path === this.path + 'read') {
                pause('read')
                const { want }: { want: { writer: string; ranges: [number, number][] }[] } = JSON.parse(
                    String(init?.body)
                )
                const rows = book.saves.filter((s) =>
                    want.some((w) => w.writer === s.writer && w.ranges.some(([a, b]) => a <= s.seq && s.seq <= b))
                )
                return Response.json({ saves: rows.slice(0, 1 + pick(499)) })
            }
            throw Error('Unexpected import path ' + path)
        }
        const recover = () => Library.recover(profile, relay, token, store, undefined, 'online', { convert: true })
        while (stops.length) {
            paused = false
            await expect(recover()).rejects.toThrow('Paused transfer')
            expect(paused).toBeTrue()
        }
        const completed = await recover()
        expect(completed.list()).toHaveLength(books.length)
        completed.close()
        const before = [...visits]
        const reopened = await recover()
        reopened.close()
        expect([...visits]).toEqual(before)
        for (const book of books) {
            expect(visits.get(book.library)).toBe(retried.has(book.library) ? 2 : 1)
            const copy = new Stream({ library: book.library, key, relay }, { store, token, generation: 0 })
            try {
                await copy.local()
                expect(copy.log.versions()).toEqual(book.saves.map((s) => s.commitment))
                expect(copy.log.count()).toBe(book.rows.length)
                expect(copy.log.state_hash()).toBe(book.log.state_hash())
                expect(book.rows.every((row) => copy.log.contains(row.id))).toBeTrue()
                const duplicate = book.saves[pick(book.saves.length)]!
                expect(withBlobs(new Map(), (b) => copy.log.receive(JSON.stringify(duplicate), b))).toBeFalse()
                expect(copy.log.count()).toBe(book.rows.length)
                expect((await copy.cache.receipts()).length).toBe(book.rows.length)
                for (const [name, expected] of book.files) {
                    const value = await copy.read('', name)
                    if (name === overlay || name === 'content') {
                        expect(JSON.parse(new TextDecoder().decode(value))).toEqual(
                            JSON.parse(new TextDecoder().decode(expected))
                        )
                    } else expect(value).toEqual(new Uint8Array(expected))
                }
                let cursor = '',
                    count = 0
                do {
                    const batch = JSON.parse(copy.log.page_history(page, copy.version(), cursor))
                    count += batch.saves.length
                    cursor = batch.before ?? ''
                } while (cursor)
                expect(count).toBe(
                    book.rows.length > 1001 ? 1 + Math.ceil((book.rows.length - 1) / 20) : book.rows.length
                )
            } finally {
                copy.close()
            }
        }
    } finally {
        Stream.prototype.request = original
        for (const book of [root, ...books]) {
            book.log.free()
            book.vault.free()
        }
    }
}

for (const seed of flowSeeds(3)) test('interrupted encrypted library import ' + seed, () => recoverImport(seed), 30_000)
