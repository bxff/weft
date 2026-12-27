import { beforeAll, expect, test } from 'bun:test'
import { MemoryStorage, sameBytes } from '../../packages/sync-engine/src/storage'
import init, { Vault, Kind } from '../target/revisions/weft_revisions.js'
import { LocalLog, type Allocation, type Clock, type Save, type Wrapper } from './browser'
import { readOldJournal } from './browser-import'
import { Stream } from './stream'

const id = (n: number) => n.toString(16).padStart(64, '0')
const stream = '12'.repeat(16), draft = '98'.repeat(16)
const page = 'a5f7ec49-c1f8-4232-9cff-3101c05aaac1'
let wrap: Wrapper

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    const vault = Vault.from_hex(stream, id(123))
    wrap = {
        seal: value => vault.seal(Kind.Data, value),
        open: bytes => vault.open(Kind.Data, Vault.id(bytes), bytes),
    }
})

// Mock only the log engine's signed envelopes. Storage must preserve its
// ciphertext and identifiers exactly, including through an interrupted retry.
function packet(seq: number, writer = id(0), objects: string[] = []): Save {
    return { writer, seq, commitment: id(seq), signature: id(seq).repeat(2), generation: 0,
        sealer: writer, seal: id(1000 + seq).repeat(2), header: 'aA==', body: 'Lw==', objects }
}
function commit(at: Allocation) {
    const writer = Vault.id(new TextEncoder().encode(at.seed))
    const clock: Clock = [Math.max(100, at.previous[0]), at.previous[1] + 1]
    return { save: packet(at.seq, writer), clock, native: { [page]: (at.native[page] ?? 10) + 3 }, author: at.authorUuid }
}

test('tabs share one encrypted counter, while drafts share native reservations only', async () => {
    const db = new MemoryStorage()
    const a = new LocalLog(db, stream, undefined, wrap)
    const b = new LocalLog(db, stream, undefined, wrap)
    const branch = new LocalLog(db, draft, stream, wrap)
    const author = await a.author()
    let privateSeed = ''
    const [x, y, z] = await Promise.all([
        a.append(at => { privateSeed = at.seed; return commit(at) }),
        branch.append(commit), b.append(commit),
    ])
    expect([x.save.seq, y.save.seq, z.save.seq]).toEqual([1, 1, 2])
    expect([x.native[page], y.native[page], z.native[page]]).toEqual([13, 16, 19])
    expect([x.author, y.author, z.author]).toEqual([author, author, author])
    expect(x.save.writer).toBe(z.save.writer)
    expect(y.save.writer).not.toBe(x.save.writer)
    expect(z.clock).toEqual([100, 2])
    expect(await b.saved()).toEqual([x.save, z.save])
    expect(await LocalLog.pendingStreams(db)).toEqual([stream, draft])
    for (const name of await db.keys('')) {
        const value = name + new TextDecoder().decode((await db.get(name))!)
        for (const secret of [privateSeed, page, author]) expect(value).not.toContain(secret)
    }
    const other = new LocalLog(new MemoryStorage(), stream, undefined, wrap)
    expect(await other.author()).not.toBe(author)
    expect((await other.append(commit)).save.writer).not.toBe(x.save.writer)
})

test('a private branch keeps its owner hint until the exact last acknowledgement, including after rekey', async () => {
    const db = new MemoryStorage(), owner = id(71)
    const main = new LocalLog(db, stream, undefined, wrap)
    const branch = new LocalLog(db, draft, stream, wrap, owner)
    const other = new LocalLog(db, draft, stream, wrap, id(91))
    await main.append(commit)
    const first = await branch.append(commit), second = await branch.append(commit)
    const both = { main: new Set([stream]), branches: new Map([[owner, new Set([draft])]]), damaged: 0 }
    expect(await LocalLog.outboxes(db)).toEqual(both)
    await expect(other.pending()).rejects.toThrow('Invalid local save')
    expect(await other.ack(first.save)).toBeFalse()
    expect(await branch.ack(first.save)).toBeTrue()
    expect(await LocalLog.outboxes(db)).toEqual(both)
    const rotated = await branch.retry(second.save, () => ({
        ...second, save: { ...second.save, generation: 1, seal: id(80).repeat(2) },
    }))
    expect(await branch.ack(second.save)).toBeFalse()
    expect(await LocalLog.outboxes(db)).toEqual(both)
    expect(await branch.ack(rotated!.save)).toBeTrue()
    expect(await LocalLog.outboxes(db)).toEqual({ main: new Set([stream]), branches: new Map(), damaged: 0 })
    expect(() => new LocalLog(db, draft, undefined, wrap, owner)).toThrow('Invalid branch owner')
})

test('a damaged private marker stays queued while other notebooks can sync', async () => {
    const db = new MemoryStorage()
    const main = new LocalLog(db, stream, undefined, wrap)
    const branch = new LocalLog(db, draft, stream, wrap, id(42))
    const change = await main.append(commit)
    const held = await branch.append(commit)
    const [key] = await db.keys('v3/send/' + draft + '/')
    for (const bytes of [Uint8Array.of(255), new TextEncoder().encode('[]')]) {
        await db.set(key!, bytes)
        expect(await LocalLog.outboxes(db)).toEqual({ main: new Set([stream]), branches: new Map(), damaged: 1 })
        expect(await branch.ack(held.save)).toBeFalse()
        expect(await db.get(key!)).toEqual(bytes)
    }
    expect(await main.ack(change.save)).toBeTrue()
    expect(await LocalLog.pendingStreams(db)).toEqual([draft])
})

test('an aborted save cannot consume a number or a native clock, leave an object or advance the outbox', async () => {
    const db = new MemoryStorage()
    const log = new LocalLog(db, stream, undefined, wrap)
    const first = await log.append(commit)
    const keys = await db.keys('')
    await expect(log.append(() => { throw Error('Unable to sign') })).rejects.toThrow('Unable to sign')
    await expect(log.append(at => ({ ...commit(at), native: { [page]: 1 } }))).rejects.toThrow('native clock')
    await expect(log.append(at => ({ ...commit(at), clock: first.clock }))).rejects.toThrow('writer advance')
    await expect(log.append(at => {
        const next = commit(at)
        next.save.seq++
        return next
    })).rejects.toThrow('writer advance')
    await expect(log.append(at => {
        const next = commit(at)
        next.save.objects.push(id(9), id(10))
        return { ...next, objects: new Map([[id(9), Uint8Array.of(9)]]) }
    })).rejects.toThrow('Missing local object')
    let open = true
    await expect(log.append(at => { open = false; return commit(at) }, () => open)).rejects.toThrow('Writer closed')
    expect(await db.keys('')).toEqual(keys)
    expect(await log.pending()).toEqual([first.save])
    const retry = await log.append(commit)
    expect(retry.save.seq).toBe(2)
    expect(retry.clock).toEqual([100, 2])
    expect(retry.native[page]).toBe(16)
})

test('a confirmed listing is cached only on the clean local epoch prepared for it', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const first = (await log.receive([packet(1)]))!
    const listing = { epoch: first, active: () => true }
    const second = packet(2)
    expect(await log.receive([second], undefined, { listing: { ...listing, active: () => false } })).toBeUndefined()
    expect(await log.saved()).toEqual([packet(1)])
    const installed = await log.receive([second], undefined, { listing })
    if (!installed) throw Error('Listing was not cached')
    expect(await db.get('v3/' + stream + '/changed')).toEqual(installed)
    expect(installed).not.toEqual(first)
    const { save } = await log.append(commit)
    const stale = { epoch: installed, active: () => true }
    expect(await log.receive([packet(3)], undefined, { listing: stale })).toBeUndefined()
    expect(await log.pending()).toEqual([save])
    expect((await log.saved()).map(row => row.commitment)).not.toContain(id(3))
})

test('only user edits advance the browser date, and a corrupt marker cannot substitute a pending save', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const date = 'v3/' + stream + '/modified'
    await log.receive([packet(18)])
    await log.append(commit)
    expect(await db.get(date)).toBeNull()
    for (const modified of [1000, 999])
        await log.append(at => ({ ...commit(at), modified }))
    await expect(log.append(at => ({ ...commit(at), modified: -1 }))).rejects.toThrow('Invalid edit time')
    expect(new TextDecoder().decode((await db.get(date))!)).toBe('1000')
    const pending = await log.pending()
    const markers = await db.keys('v3/send/')
    await db.set(markers[0]!, (await db.get(markers[1]!))!)
    await expect(log.pending()).rejects.toThrow('Invalid local save')
    expect(await log.ack(pending[0]!)).toBeFalse()
    expect(await db.keys('v3/send/')).toEqual(markers)
})

test('replaying an upload never replaces its bytes or releases a different marker', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const { save } = await log.append(commit)
    const second = await log.append(commit)
    const reopened = new LocalLog(db, stream, undefined, wrap)
    await reopened.receive([save, save])
    const updated = { ...save, seal: 'a'.repeat(128), generation: 1, body: 'AQ==' }
    await reopened.receive([updated])
    expect(await reopened.ack(updated)).toBeFalse()
    expect(await reopened.ack({ ...save, commitment: id(66) })).toBeFalse()
    expect(await reopened.pending()).toEqual([save, second.save])
    expect(await reopened.ack(save)).toBeTrue()
    expect(await log.ack(save)).toBeFalse()
    expect(await log.pending()).toEqual([second.save])
    await reopened.receive([updated])
    await reopened.receive([save])
    expect(await log.saved()).toEqual([updated, second.save])
    expect(await reopened.ack(second.save)).toBeTrue()
    expect(await LocalLog.pendingStreams(db)).toEqual([])
})

test('rotation can reseal an outstanding retired writer exactly once without advancing its replacement', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    let oldSeed = ''
    const first = await log.append(at => {
        oldSeed = at.seed
        const result = commit(at)
        result.save.objects.push(id(5))
        return { ...result, objects: new Map([[id(5), Uint8Array.of(5)]]) }
    })
    const other = await log.append(commit)
    await log.retireWriter(first.save.writer)
    const replacement = await log.append(commit)
    const retired = 'v3/' + stream + '/retired/' + first.save.writer
    const newer = { ...first.save, generation: 1, seal: 'e'.repeat(128), body: 'AQ==', objects: [id(6)] }
    const version = { save: newer, clock: first.clock }
    const sealed = { ...version, objects: new Map([[id(6), Uint8Array.of(6)]]) }
    await expect(log.retry(first.save, () => version)).rejects.toThrow('Missing local object')
    for (const change of [{ seq: 99 }, { writer: id(77) }, { sealer: id(77) }, { commitment: id(99) }, { generation: 0 }]) {
        await expect(log.retry(first.save, () => ({ ...sealed, save: { ...newer, ...change } })))
            .rejects.toThrow('Invalid replacement save')
    }
    expect(await log.pending()).toContainEqual(first.save)
    expect(await log.object(id(6))).toBeNull()
    const secondTab = new LocalLog(db, stream, undefined, wrap)
    const result = await secondTab.retry(first.save, seed => {
        expect(seed).toBe(oldSeed)
        return sealed
    })
    expect(result?.save).toEqual(newer)
    expect(await log.retry(first.save, () => { throw Error('stale') })).toBeUndefined()
    expect(await log.ack(first.save)).toBeFalse()
    expect(await log.pending()).toContainEqual(newer)
    expect(await log.prune([])).toBeTrue()
    expect(await log.object(id(5))).toBeNull()
    expect(await log.object(id(6))).toEqual(Uint8Array.of(6))
    expect(await secondTab.ack(newer)).toBeTrue()
    expect(await db.get(retired)).not.toBeNull()
    expect(await log.ack(other.save)).toBeTrue()
    expect(await db.get(retired)).toBeNull()
    const following = await log.append(commit)
    expect(following.save.writer).toBe(replacement.save.writer)
    expect(following.save.seq).toBe(2)
    expect(following.native[page]).toBe(16)
})

test('a PDF from a checkpoint keeps all verified chunks together across racing downloads', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const chunks = [id(1), id(2), id(3)]
    const first = Uint8Array.of(1), second = Uint8Array.of(2), third = Uint8Array.of(3)
    await log.cache(id(1), first)
    await expect(log.cacheObjects(new Map([[id(2), second]]), chunks)).rejects.toThrow('Missing local object')
    expect(await log.object(id(2))).toBeNull()
    await expect(log.cacheObjects(new Map([[id(2), second], [id(3), third], [id(1), third]]), chunks))
        .rejects.toThrow('Conflicting local object')
    expect(await log.object(id(2))).toBeNull()
    expect(await log.object(id(3))).toBeNull()
    await log.cacheObjects(new Map([[id(2), second], [id(3), third]]), chunks)
    const epoch = await db.get('v3/' + stream + '/changed')
    await log.cacheObjects(new Map([[id(2), second], [id(3), third]]), chunks)
    expect(await db.get('v3/' + stream + '/changed')).toEqual(epoch)
    expect(await Promise.all(chunks.map(key => log.object(key)))).toEqual([first, second, third])
})

test('temporary checkpoint downloads are immutable and evictable until a manifest claims them', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    await log.cache(id(8), Uint8Array.of(8))
    await log.cache(id(8), Uint8Array.of(8))
    await expect(log.cache(id(8), Uint8Array.of(9))).rejects.toThrow('Conflicting local object')
    expect(await log.object(id(8))).toEqual(Uint8Array.of(8))
    await log.cache(id(9), Uint8Array.of(9))
    await log.checkpoint(id(1), Uint8Array.of(1), new Map([[id(8), Uint8Array.of(8)]]))
    expect(await log.prune([])).toBeTrue()
    expect(await log.checkpointObject(id(8))).toEqual(Uint8Array.of(8))
    expect(await log.object(id(9))).toBeNull()
    expect(await log.prune([])).toBeFalse()
})

test('two checkpoint generations keep shared parts and never retire ordinary objects', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const bytes = (n: number) => Uint8Array.of(n)
    const snapshot = (n: number, ...parts: number[]) =>
        log.checkpoint(id(n), bytes(n), new Map(parts.map(ref => [id(ref), bytes(ref)])))
    const all = db.keys.bind(db)
    db.visit = db.keys = async () => { throw Error('Retirement must not scan storage') }
    await log.cache(id(6), bytes(6))
    await log.cache(id(7), bytes(7))
    await snapshot(1, 4, 5, 6)
    await snapshot(2, 5)
    await snapshot(3)
    expect(await log.checkpoints()).toEqual([id(3), id(2)])
    expect(await log.checkpointObject(id(1))).toBeNull()
    expect(await log.checkpointObject(id(4))).toBeNull()
    expect(await log.checkpointObject(id(5))).toEqual(bytes(5))
    await snapshot(3)
    expect(await log.checkpoints()).toEqual([id(3), id(2)])
    await snapshot(8)
    expect(await log.checkpointObject(id(5))).toBeNull()
    expect(await log.checkpointObject(id(6))).toEqual(bytes(6))
    expect(await log.checkpointObject(id(7))).toEqual(bytes(7))
    expect(await all('v3/' + stream + '/object/')).toHaveLength(2)
    expect(await all('v3/' + stream + '/checkpoint/')).toHaveLength(2)
})

test('a sleeping reader retries a retired list once and survives an older tab’s object prune', async () => {
    const db = new MemoryStorage(), cache = new LocalLog(db, stream, undefined, wrap)
    const install = (n: number) => cache.checkpoint(id(n), Uint8Array.of(n))
    await install(1)
    await install(2)
    const reads: string[][] = []
    let ready = false
    const reader: Stream = Object.assign(Object.create(Stream.prototype), {
        connection: { store: db }, scope: stream, cache, signal: new AbortController().signal,
        state: { count: () => Number(ready) },
        async resume(ids: string[]) {
            reads.push(ids)
            if (reads.length === 1) {
                await install(3)
                await install(4)
                // An older tab can discard anything under object/ except
                // bare IDs explicitly named in its own index.
                const prefix = 'v3/' + stream + '/object/'
                for (const key of await db.keys(prefix)) await db.delete(key)
            }
            ready = !!await cache.checkpointObject(ids[0]!)
        },
        async replay() { expect(ready).toBe(true) },
    })
    await reader.local()
    expect(reads).toEqual([[id(2), id(1)], [id(4), id(3)]])
    expect(await cache.checkpointObject(id(3))).toEqual(Uint8Array.of(3))
})

test('a racing install, invalid part or interrupted verification cannot evict the fallback', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const epoch = 'v3/' + stream + '/changed'
    await log.checkpoint(id(1), Uint8Array.of(1))
    const before = await db.get(epoch)
    const other = new LocalLog(db, stream, undefined, wrap)
    await other.checkpoint(id(2), Uint8Array.of(2), undefined, null, before)
    const latest = await db.get(epoch)
    await log.checkpoint(id(3), Uint8Array.of(3), undefined, null, before)
    await expect(log.checkpoint(id(4), Uint8Array.of(4), new Map([[id(5), new Uint8Array()]])))
        .rejects.toThrow('Invalid checkpoint object')
    await db.set(log.verifierKey, Uint8Array.of(1))
    await log.checkpoint(id(6), Uint8Array.of(6), undefined, null, latest)
    expect(await log.checkpoints()).toEqual([id(2), id(1)])
    expect(await db.get(epoch)).toEqual(latest)
    for (const n of [1, 2]) expect(await log.checkpointObject(id(n))).toEqual(Uint8Array.of(n))
    for (const n of [3, 4, 5, 6]) expect(await log.checkpointObject(id(n))).toBeNull()
})

test('old mixed-cache checkpoints remain readable and retire through the existing guarded prune', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const legacy = [{ id: id(1), objects: [id(2)] }]
    await db.set('v3/' + stream + '/checkpoints', encode(legacy))
    await log.cache(id(1), Uint8Array.of(1))
    await log.cache(id(2), Uint8Array.of(2))
    await log.checkpoint(id(3), Uint8Array.of(3))
    expect(await log.checkpoints()).toEqual([id(3), id(1)])
    expect(await log.prune([])).toBeFalse()
    expect(await log.checkpointObject(id(2))).toEqual(Uint8Array.of(2))
    await log.checkpoint(id(4), Uint8Array.of(4))
    expect(await log.checkpoints()).toEqual([id(4), id(3)])
    expect(await log.checkpointObject(id(2))).toEqual(Uint8Array.of(2))
    expect(await log.prune([])).toBeTrue()
    expect(await log.checkpointObject(id(2))).toBeNull()
    expect(await log.checkpointObject(id(4))).toEqual(Uint8Array.of(4))
})

test('a duplicate download never rewrites the epoch or its objects, including a mixed batch', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const first = packet(1, id(99), [id(1)])
    const second = packet(2, id(99), [id(2)])
    const epoch = 'v3/' + stream + '/changed'
    await log.receive([first], new Map([[id(1), Uint8Array.of(1)]]))
    const initial = await db.get(epoch)
    await log.receive([first], new Map([[id(1), Uint8Array.of(1)]]))
    expect(await db.get(epoch)).toEqual(initial)
    await log.receive([first, second], new Map([[id(1), Uint8Array.of(3)], [id(2), Uint8Array.of(2)]]))
    expect(await db.get(epoch)).not.toEqual(initial)
    expect(await log.object(id(1))).toEqual(Uint8Array.of(1))
    expect(await log.object(id(2))).toEqual(Uint8Array.of(2))
    await expect(log.receive([first], new Map([[id(3), Uint8Array.of(3)]]))).rejects.toThrow('Invalid local object')
})

test('writer conflicts, missing state and a switched lineage never reuse an occupied ID', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const next = await log.append(commit)
    const writerKey = 'v3/' + stream + '/writer'
    const old = (await db.get(writerKey))!
    const second = await log.append(commit)
    await db.set(writerKey, old)
    await expect(log.append(commit)).rejects.toMatchObject({ name: 'ConstraintError' })
    expect(await log.pending()).toEqual([next.save, second.save])
    await log.retireWriter(id(999))
    expect(await db.get(writerKey)).toEqual(old)
    await log.retireWriter(next.save.writer)
    const replacement = await log.append(commit)
    expect(replacement.save.writer).not.toBe(next.save.writer)
    expect(replacement.author).not.toBe(next.author)
    expect(replacement.save.seq).toBe(1)
    expect(await log.pending()).toHaveLength(3)
    await db.delete(writerKey)
    const afterLoss = await log.append(commit)
    expect(afterLoss.save.writer).not.toBe(replacement.save.writer)
    expect(afterLoss.native[page]).toBe(16)
    const different = new LocalLog(db, draft, undefined, wrap)
    await db.set('v3/' + draft + '/writer', old)
    await expect(different.append(commit)).rejects.toThrow('Invalid local writer')
    await db.set('v3/native/' + draft, (await db.get('v3/native/' + stream))!)
    await expect(different.author()).rejects.toThrow('Invalid native reservations')
})

test('a stalled comparison cannot clear another tab’s hold or replace its local checkpoint', async () => {
    const db = new MemoryStorage()
    const one = new LocalLog(db, stream, undefined, wrap)
    const two = new LocalLog(db, stream, undefined, wrap)
    await one.checkpoint(id(8), Uint8Array.of(8))
    const first = await one.hold()
    const second = await two.hold(first)
    await expect(one.hold(first)).rejects.toThrow('Comparison changed')
    await one.checkpoint(id(9), Uint8Array.of(9))
    expect(await one.release(first, () => true)).toBeFalse()
    expect(await two.release(second, () => false)).toBeFalse()
    expect(await one.prune([])).toBeFalse()
    expect(await two.checkpoints()).toEqual([id(8)])
    expect(await two.release(second, () => true)).toBeTrue()
    await expect(one.hold(null, null)).rejects.toThrow('Comparison changed')
    await one.checkpoint(id(9), Uint8Array.of(9))
    expect(await one.checkpoints()).toEqual([])
    await one.checkpoint(id(7), Uint8Array.of(7), undefined, second)
    expect(await one.checkpoints()).toEqual([id(7)])
    expect(await one.checkpointObject(id(8))).toBeNull()
    expect(await one.prune([])).toBeFalse()
})

test('a full cache records a conflict with a deletion and keeps originals across restart', async () => {
    const db = new MemoryStorage()
    const one = new LocalLog(db, stream, undefined, wrap)
    await one.receive([packet(1)])
    await db.set(one.verifierKey, Uint8Array.of(1))
    await db.set(one.readyKey, Uint8Array.of(1))
    const update = db.update.bind(db)
    db.update = async () => {
        db.update = update
        throw new DOMException('Full', 'QuotaExceededError')
    }
    await expect(one.hold()).rejects.toThrow('Full')
    const reopened = new LocalLog(db, stream, undefined, wrap)
    expect(await reopened.interrupted()).toBeTrue()
    expect(await reopened.prune([packet(1)])).toBeFalse()
    await reopened.checkpoint(id(8), Uint8Array.of(8))
    expect(await reopened.checkpoints()).toEqual([])
    expect(await reopened.saved()).toEqual([packet(1)])
    const nonce = await reopened.hold()
    expect(await reopened.release(nonce, () => true)).toBeTrue()
    expect(await reopened.interrupted()).toBeFalse()
    expect(await reopened.prune([packet(1)])).toBeTrue()
})

test('receive verifies completeness atomically, handles gaps, and keeps signed receipts after pruning', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const first = packet(1, id(99), [id(1), id(2), id(3)])
    const second = packet(2, id(99))
    const third = packet(3, id(99))
    const resources = new Map([1, 2, 3].map(n => [id(n), Uint8Array.of(n)]))
    await expect(log.receive([first, third])).rejects.toThrow('Missing local object')
    expect(await log.saved()).toEqual([])
    await log.receive([third, first], resources)
    expect(await log.saved()).toEqual([first, third])
    const conflict = { ...first, commitment: id(888) }
    await expect(log.receive([second, conflict])).rejects.toThrow('Conflicting save ID')
    expect(await log.saved()).toEqual([first, third])
    await log.receive([second])
    await log.checkpoint(id(8), Uint8Array.of(8), new Map([[id(3), Uint8Array.of(3)]]))
    await log.checkpoint(id(9), Uint8Array.of(9))
    await expect(log.checkpoint(id(10), Uint8Array.of(10), new Map([[id(3), new Uint8Array()]])))
        .rejects.toThrow('Invalid checkpoint object')
    expect(await log.checkpoints()).toEqual([id(9), id(8)])
    const { save } = await log.append(at => {
        const next = commit(at)
        next.save.objects.push(id(2))
        return next
    })
    expect(await log.prune([conflict, save])).toBeFalse()
    const observed = await log.receipts()
    expect(observed).toHaveLength(4)
    expect(observed).toContainEqual({ writer: first.writer, seq: first.seq, signature: first.signature, commitment: first.commitment })
    expect(await log.prune([first, save])).toBeTrue()
    expect(await log.receipts()).toEqual(observed)
    expect(await log.object(id(1))).toBeNull()
    expect(await log.object(id(2))).toEqual(Uint8Array.of(2))
    expect(await log.object(id(3))).toBeNull()
    for (const n of [3, 8, 9]) expect(await log.checkpointObject(id(n))).toEqual(Uint8Array.of(n))
    expect(await log.pending()).toEqual([save])
    await expect(log.receive([conflict], resources)).rejects.toThrow('Conflicting save ID')
    await log.receive([first], resources)
    expect(await log.saved()).toHaveLength(4)
    await expect(log.receive([{ ...packet(4), objects: ['../writer'] }])).rejects.toThrow('Invalid sealed save')
})

test('an append during cache verification protects its objects from the stale prune', async () => {
    const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
    const view = packet(1, id(91), [id(1)])
    await log.receive([view], new Map([[id(1), Uint8Array.of(1)]]))
    const prior = log.saved.bind(log)
    log.saved = async () => {
        const snapshot = await prior()
        await log.append(at => {
            const result = commit(at)
            result.save.objects.push(id(1))
            return result
        })
        return snapshot
    }
    expect(await log.prune([view])).toBeFalse()
    expect(await log.object(id(1))).toEqual(Uint8Array.of(1))
})

const relay = 'https://example.org'
const url = relay + '/api/encrypted/' + stream
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

test('old single and multi-tab tips include their unsent ancestry, named draft and standalone stage once', async () => {
    for (const many of [false, true]) {
        const db = new MemoryStorage()
        const old = (key: string, value: unknown) => db.set(url + '/' + key, encode(value))
        await old('cursor', { count: 2, last: id(2) })
        await old('entry/0', { id: id(1), branch: stream, parent: 'new' })
        await old('entry/1', { id: id(2), branch: stream, parent: id(1) })
        // A cold cache retains the accepted receipt without its first bytes.
        for (const n of [2, 3, 4, 5, 6]) await db.set(url + '/' + id(n), Uint8Array.of(n))
        await old('editor', many ? [id(4), id(5)] : id(4))
        await db.set('outbox/' + url, encode(id(4)))
        await old('draft/' + draft, id(6))
        await db.set(url + '/pending/' + id(7), Uint8Array.of(7))
        await db.set(url + '/pending/' + id(2), Uint8Array.of(2))
        await old('unsaved-labels/' + page, 'retained')
        const original = await db.keys('')
        const rows = await readOldJournal(db, relay, stream, (name, bytes) => {
            const n = bytes[0]!
            expect(name).toBe(id(n))
            return [draft, id(n === 4 || n === 5 ? 3 : 2)]
        })
        expect(rows.map(row => row.id)).toEqual((many ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 6, 7]).map(id))
        expect(rows.map(row => row.pending)).toEqual([undefined, undefined, 'editor', 'editor', ...many ? ['editor' as const] : [], 'draft', 'stage'])
        expect(rows[0]!.sealed).toBeNull()
        expect(await db.keys('')).toEqual(original)
    }
})

test('old corrupt or missing pointers never turn unsent work into a successful empty import', async () => {
    const db = new MemoryStorage()
    const read = () => readOldJournal(db, relay, stream, () => [draft, id(6)])
    expect(await read()).toEqual([])
    await db.set(url + '/editor', encode(id(6)))
    await expect(read()).rejects.toThrow('Incomplete')
    await db.set(url + '/' + id(6), Uint8Array.of(6))
    await expect(read()).rejects.toThrow('Incomplete')
    await db.set(url + '/editor', encode([]))
    await expect(read()).rejects.toThrow('Incomplete')
    await db.set(url + '/cursor', encode({ count: Number.MAX_SAFE_INTEGER, last: id(8) }))
    await expect(read()).rejects.toThrow('Incomplete')
})

test('byte comparison checks only the requested views, including the first and last bytes', () => {
    const bytes = Uint8Array.of(8, 1, 2, 3, 1, 2, 3, 9)
    const a = bytes.subarray(1, 4), b = bytes.subarray(4, 7)
    expect(sameBytes(a, b)).toBe(true)
    expect(sameBytes(a, a)).toBe(true)
    expect(sameBytes(a, bytes.subarray(1, 3))).toBe(false)
    expect(sameBytes(null, null)).toBe(true)
    expect(sameBytes(null, a)).toBe(false)
    expect(sameBytes(a, null)).toBe(false)
    expect(sameBytes(a.subarray(0, 0), b.subarray(1, 1))).toBe(true)
    for (const i of [0, 1, 2]) {
        b[i] = 0
        expect(sameBytes(a, b)).toBe(false)
        b[i] = a[i]!
    }
})

test('a batch only removes the exact committed representations across writers and tabs', async () => {
    const db = new MemoryStorage()
    const log = new LocalLog(db, stream, undefined, wrap)
    const tab = new LocalLog(db, stream, undefined, wrap)
    const first = await log.append(commit), second = await log.append(commit)
    await log.retireWriter(first.save.writer)
    const third = await log.append(commit), fourth = await tab.append(commit)
    const retired = 'v3/' + stream + '/retired/' + first.save.writer
    const newer = { ...first.save, generation: 1, seal: '5'.repeat(128), body: 'AQ==' }
    await tab.retry(first.save, () => ({ save: newer, clock: first.clock }))
    expect(await tab.ack(third.save)).toBeTrue()
    const wrong = { ...fourth.save, signature: '9'.repeat(128) }
    expect(await log.ackMany([first.save, second.save, third.save, wrong])).toBe(1)
    expect(await db.get(retired)).not.toBeNull()
    const pending = await tab.pending()
    expect(pending).toHaveLength(2)
    expect(pending).toContainEqual(newer)
    expect(pending).toContainEqual(fourth.save)
    expect(await log.ackMany([newer, fourth.save])).toBe(2)
    expect(await db.get(retired)).toBeNull()
    expect(await tab.ackMany(pending)).toBe(0)
    expect(await tab.pending()).toEqual([])
    expect(await tab.receipts()).toHaveLength(4)
    expect(await tab.saved()).toHaveLength(4)
})

test('an interrupted local acknowledgement keeps the uncommitted suffix for restart', async () => {
    const db = new MemoryStorage()
    const log = new LocalLog(db, stream, undefined, wrap)
    for (let i = 0; i < 259; i++) await log.append(commit)
    const pending = await log.pending()
    const update = db.update.bind(db)
    let transactions = 0
    db.update = (keys, change) => {
        expect(keys.length).toBeLessThanOrEqual(257)
        if (++transactions === 2) throw Error('interrupted drain')
        return update(keys, change)
    }
    await expect(log.ackMany(pending)).rejects.toThrow('interrupted drain')
    const restarted = new LocalLog(db, stream, undefined, wrap)
    expect(await restarted.pending()).toEqual(pending.slice(128))
    expect(await restarted.ackMany(await restarted.pending())).toBe(131)
    expect(transactions).toBe(4)
    expect(await restarted.pending()).toEqual([])
    expect(await restarted.receipts()).toHaveLength(259)
    expect(await restarted.saved()).toHaveLength(259)
})

test('repeated acknowledgements skip absent and stale markers before inspecting their proofs', async () => {
    for (const reversed of [true, false]) {
        const db = new MemoryStorage(), log = new LocalLog(db, stream, undefined, wrap)
        const { save } = await log.append(commit)
        const other = await log.append(commit)
        const stale = { ...save, seal: '8'.repeat(128), signature: '' }
        const input = [stale, save, save, other.save]
        expect(await log.ackMany(reversed ? input.reverse() : input)).toBe(2)
        expect(await log.ack({ ...save, signature: '' })).toBeFalse()
        expect(await log.pending()).toEqual([])
        expect(await log.receipts()).toHaveLength(2)
    }
})
