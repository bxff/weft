import { beforeAll, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Pen, PenColor, RmDocument, crdtId } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { pageText } from '../../packages/sync-engine/src/page-text'
import { init, MemoryStorage, newNotebookKey } from './client'
import { collect, PreviewBudget, randomKey, Stream, unpack, withBlobs } from './stream'
import type { Save } from './browser'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

// The previous writer produced a signed 637-byte projection of these
// same two saves. The new reader recovers the native 604-byte page.
const previous = JSON.parse(readFileSync(new URL('./previous-format.fixture.json', import.meta.url), 'utf8')) as {
    saves: Save[]; checkpoint: string; parts: Record<string, string>
}
const page = '11111111-1111-1111-1111-111111111111', ink = page + '/ink'
const old = previous.checkpoint
const key = { library: '3d'.repeat(16), key: '3e'.repeat(32), relay: 'http://127.0.0.1:1' }
const token = async () => { throw Error('Unexpected network access') }

function fixture(source = previous.saves, store = new MemoryStorage(), scope = key, generation = 0) {
    const peer = new Stream(scope, { store: new MemoryStorage(), token, generation })
    const tabs = [peer], writer = randomKey()
    const rows: Save[] = []
    const objects = new Map<string, Uint8Array>(Object.entries(previous.parts).map(([id, data]) => [id, Buffer.from(data, 'base64')]))
    const append = (save: Save) => {
        withBlobs(objects, b => peer.log.receive(JSON.stringify(save), b))
        rows.push(save)
    }
    source.forEach(append)
    const checkpoints = [old], published: string[] = [], reads: string[] = []
    const control = { witness: true, onStage: async (_signal?: AbortSignal | null) => {}, onPublish: () => {}, guards: [] as (string | null)[] }
    const open = (budget?: PreviewBudget) => {
        const tab = new Stream(scope, { store, token, generation, budget })
        tabs.push(tab)
        tab.request = async (path, init) => {
            const op = path.slice(tab.path.length)
            if (op === 'inventory') return Response.json({ version: 3, generation,
                have: JSON.parse(peer.log.have()), tag: peer.log.tag(), checkpoints })
            if (op === 'agreement') return Response.json({ peers: control.witness ? [JSON.parse(peer.log.agreement(writer, generation))] : [] })
            if (op.startsWith('objects/')) {
                const id = op.slice('objects/'.length)
                if (init?.method === 'PUT') {
                    objects.set(id, new Uint8Array(init.body as Uint8Array))
                    await control.onStage(init.signal)
                    return new Response(null)
                }
                reads.push(id)
                const part = objects.get(id)
                if (!part) throw Error('Missing object')
                return new Response(new Uint8Array(part))
            }
            const data = JSON.parse(String(init?.body))
            if (op === 'read') return Response.json({ saves: rows.filter(s =>
                data.want.some((h: { writer: string; ranges: [number, number][] }) =>
                    h.writer === s.writer && h.ranges.some(([a, b]) => a <= s.seq && s.seq <= b))) })
            if (op === 'append') data.saves.forEach(append)
            else if (op === 'checkpoints') {
                expect(data.generation).toBe(generation)
                const guard = new Headers(init?.headers).get('if-match')
                control.guards.push(guard)
                control.onPublish()
                if (guard && guard !== peer.log.tag() + ':' + checkpoints[0])
                    throw Object.assign(Error('History changed'), { status: 412 })
                published.push(data.id)
                checkpoints.unshift(data.id)
            } else throw Error('Unexpected request ' + op)
            return Response.json({ ok: true })
        }
        return tab
    }
    const cacheOld = (tab: Stream) => tab.cache.checkpoint(old, objects.get(old)!)
    const currentIndex = () => {
        const cp = peer.log.checkpoint(randomKey(), generation)
        const { id } = JSON.parse(cp.info()) as { id: string }
        for (const [id, data] of collect(cp.blobs())) objects.set(id, data)
        return id
    }
    return { open, peer, objects, rows, checkpoints, published, reads, cacheOld, append, currentIndex, control, store,
        [Symbol.dispose]() { for (const tab of tabs) tab.close() } }
}

test('a refused relay checkpoint is replaced once from both signed saves, even below the usual threshold', async () => {
    using f = fixture()
    const tab = f.open()
    await tab.pull()
    expect(tab.log.reduced()).toBe(false)
    expect(await tab.read('', ink)).toHaveLength(604)
    expect(await tab.verifyPeers()).toBe('checked')
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
    expect(f.published[0]).not.toBe(old)
    expect(f.control.guards).toEqual([f.peer.log.tag() + ':' + old])
    const reopened = f.open()
    await reopened.local()
    expect(reopened.log.reduced()).toBe(true)
    expect(await reopened.read('', ink)).toEqual(await f.peer.read('', ink))
    expect(reopened.log.versions()).toEqual(previous.saves.map(s => s.commitment))
    expect(f.rows).toEqual(previous.saves)
})

test('restoring the first formatting selection after replacement preserves both historical pins across a new stroke', async () => {
    using f = fixture()
    const initial = f.open()
    await initial.pull()
    const entries = previous.saves.map(save => initial.pin(save.commitment))
    const before = await Promise.all(previous.saves.map(s => initial.read(s.commitment, ink)))
    await initial.verifyPeers()
    await initial.checkpoint()
    initial.close()
    const tab = f.open()
    await tab.local()
    expect(tab.log.reduced()).toBe(true)
    const pins = entries.map(pin => tab.log.remember(pin))
    await tab.originals(undefined, false)
    await tab.append(() => ({ batch: withBlobs(new Map(), b => tab.log.restore(pins[0]!, page, b)) }), 'restore')
    await tab.sync()
    expect(tab.log.already_restored('', pins[0]!, page)).toBe(true)
    expect(pageText(RmDocument.parse((await tab.read('', ink))!))).toBe('AB')
    const restored = tab.pin()
    const atRestore = await tab.read('', ink)
    await draw(tab)
    await tab.sync()
    expect(await marks(tab)).toContain(77)
    const reopened = f.open()
    await reopened.local()
    expect(await reopened.read('', ink)).toEqual(await f.peer.read('', ink))
    expect(await reopened.read(reopened.log.remember(restored), ink)).toEqual(atRestore)
    for (const [i, pin] of entries.entries()) {
        expect(await tab.read(pins[i]!, ink)).toEqual(before[i])
        expect(await reopened.read(reopened.log.remember(pin), ink)).toEqual(before[i])
    }
    expect(f.rows.slice(0, 2)).toEqual(previous.saves)
})

async function draw(tab: Stream) {
    const doc = RmDocument.parse((await tab.read('', ink))!)
    doc.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: crdtId(0, 1), moveId: null,
        points: polylineToPoints([{ x: 77, y: 0 }, { x: 87, y: 10 }], { width: 40 }),
    }, { authorUuid: crypto.randomUUID() })
    const make = await tab.edits(new Map([[ink, doc.serialize()]]))
    return tab.append(() => ({ batch: make() }))
}
const marks = async (s: Stream) => RmDocument.parse((await s.read('', ink))!).blocks.flatMap(b =>
    b.type === 'sceneLineItem' && b.line ? [b.line.points[0]!.x] : [])

test('a pending pen survives restart, checkpoint replacement, historical reads and undoing the pen', async () => {
    using f = fixture()
    const initial = f.open()
    await f.cacheOld(initial)
    await initial.pull()
    const pen = await draw(initial)
    const pending = await initial.cache.pending()
    initial.close()
    const tab = f.open()
    await tab.pull()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(0)
    expect(await tab.cache.pending()).toEqual(pending)
    expect(await marks(tab)).toContain(77)
    await tab.sync()
    expect(await tab.cache.pending()).toBeEmpty()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
    expect(await tab.cache.checkpoints()).toEqual(f.published)
    expect(await tab.cache.checkpointObject(old)).toBeNull()
    const reopened = f.open()
    await reopened.local()
    expect(reopened.log.reduced()).toBe(true)
    expect(await marks(reopened)).toContain(77)
    const [first, second] = previous.saves.map(s => s.commitment)
    expect(await reopened.read(first!, ink)).toHaveLength(442)
    expect(await reopened.read(first!, ink)).toEqual(await f.peer.read(first!, ink))
    expect(await reopened.read(second!, ink)).toHaveLength(604)
    expect(await reopened.read(pen, ink)).toEqual(await f.peer.read(pen, ink))
    await reopened.originals(undefined, false)
    await reopened.append(() => ({ batch: withBlobs(new Map(), b => reopened.log.restore(second!, page, b)) }), 'restore')
    await reopened.sync()
    expect(await marks(reopened)).not.toContain(77)
    expect(await reopened.read('', ink)).toEqual(await f.peer.read('', ink))
    expect(await reopened.read(pen, ink)).toEqual(await f.peer.read(pen, ink))
    expect(f.rows.slice(0, 2)).toEqual(previous.saves)
})

test('a local-only stale checkpoint retires after replay without overwriting a newer index or sibling data', async () => {
    using f = fixture()
    const tab = f.open()
    const next = f.currentIndex()
    f.checkpoints.unshift(next)
    await f.cacheOld(tab)
    await tab.local()
    expect(tab.log.count()).toBe(0)
    expect(await tab.cache.checkpoints()).toEqual([old])
    await tab.pull()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    expect(await tab.cache.checkpoints()).toBeEmpty()
    expect(await tab.cache.checkpointObject(old)).toBeNull()
    expect(await tab.read('', ink)).toEqual(await f.peer.read('', ink))
    expect(await tab.cache.saved()).toHaveLength(2)
})

test('an already open tab inspects a newly advertised obsolete index once, including without a second peer', async () => {
    using f = fixture()
    f.control.witness = false
    f.checkpoints.length = 0
    const tab = f.open()
    await tab.pull()
    f.checkpoints.unshift(old)
    await tab.pull()
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    expect(await tab.verifyPeers()).toBe('waiting')
    await tab.checkpoint()
    await tab.checkpoint()
    expect(f.reads).toEqual([old])
    expect(f.published).toHaveLength(1)
})

test('a second tab appending during staging cancels replacement until the exact new inventory is confirmed', async () => {
    using f = fixture()
    const first = f.open(), second = f.open()
    await first.pull()
    await second.pull()
    await first.verifyPeers()
    f.control.onStage = async () => {
        f.control.onStage = async () => {}
        await draw(second)
    }
    await first.checkpoint()
    expect(f.published).toBeEmpty()
    expect(await first.cache.pending()).toHaveLength(1)
    await first.sync()
    await first.verifyPeers()
    await first.checkpoint()
    expect(f.published).toHaveLength(1)
    expect(await marks(f.peer)).toContain(77)
    expect(await first.read('', ink)).toEqual(await second.read('', ink))
})

test('a missing original cannot borrow a valid fallback prefix or block another notebook', async () => {
    using f = fixture()
    const tab = f.open()
    f.checkpoints.push(f.currentIndex())
    const missing = f.rows.pop()!
    await expect(tab.pull()).rejects.toThrow('Incomplete save batch')
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.reads).toEqual([old])
    expect(f.published).toBeEmpty()
    expect(await tab.cache.saved()).toHaveLength(1)
    using unrelated = fixture([], f.store, newNotebookKey(key.relay))
    unrelated.checkpoints.length = 0
    const healthy = unrelated.open()
    await healthy.commit(new Map([['title', Uint8Array.of(1)]]))
    expect(await unrelated.peer.read('', 'title')).toEqual(Uint8Array.of(1))
    expect(await healthy.cache.pending()).toBeEmpty()
    unrelated.checkpoints.push(unrelated.currentIndex())
    await healthy.pull()
    await healthy.verifyPeers()
    await healthy.checkpoint()
    expect(unrelated.reads).toBeEmpty()
    f.rows.push(missing)
    await tab.pull()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
    expect(await tab.read('', ink)).toEqual(await f.peer.read('', ink))
})

test('a missing object of a signed original stops publication until the exact attachment arrives', async () => {
    using f = fixture()
    const source = new Uint8Array(128 << 10).fill(42)
    const make = await f.peer.edits(new Map([['pdf', source]]))
    const sealed = f.peer.prepare(make(), 'edit')
    const [id] = sealed.save.objects
    expect(id).toBeDefined()
    for (const [k, v] of sealed.objects!) f.objects.set(k, v)
    f.append(sealed.save)
    f.objects.delete(id!)
    const tab = f.open()
    await expect(tab.pull()).rejects.toThrow('Missing object')
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    expect(await tab.cache.saved()).toHaveLength(2)
    f.objects.set(id!, sealed.objects!.get(id!)!)
    await tab.pull()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
    expect(await tab.read('', 'pdf')).toEqual(source)
})

test('a cached selection with one confirmed origin missing waits for the complete relay inventory', async () => {
    using f = fixture(previous.saves.slice(0, 1))
    const tab = f.open()
    await f.cacheOld(tab)
    await expect(tab.pull()).rejects.toThrow('missing previously confirmed saves')
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    expect(await tab.cache.checkpoints()).toEqual([old])
    f.append(previous.saves[1]!)
    await tab.pull()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
})

test('the same writer positions with different signed edits cannot prove the refused snapshot', async () => {
    using f = fixture([])
    for (const actor of [1, 2]) {
        const make = await f.peer.edits(new Map([['title', Uint8Array.of(actor)]]))
        const { save } = unpack(f.peer.log.prepare(JSON.stringify({
            seed: ('0' + actor).repeat(32), seq: 1, now: actor, previous: [0, 0], generation: 0, kind: 'edit',
        }), make(), f.peer.version()))
        expect(save.writer).toBe(previous.saves[actor - 1]!.writer)
        expect(save.commitment).not.toBe(previous.saves[actor - 1]!.commitment)
        f.append(save)
    }
    const tab = f.open()
    await tab.pull()
    expect(await tab.verifyPeers()).toBe('checked')
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    expect(await tab.read('', ink)).toBeUndefined()
    expect(await tab.read('', 'title')).toEqual(Uint8Array.of(2))
})

test('a previously opened fallback cannot stand in for originals, even when both inventories agree', async () => {
    using f = fixture()
    f.checkpoints.unshift(f.currentIndex())
    const tab = f.open()
    await tab.pull()
    expect(tab.log.reduced()).toBe(true)
    expect(await tab.cache.saved()).toBeEmpty()
    f.checkpoints.shift()
    await tab.pull()
    expect(await tab.verifyPeers()).toBe('checked')
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    await tab.cache.receive(f.rows)
    await tab.originals(undefined, false)
    await tab.pull()
    expect(await tab.cache.saved()).toHaveLength(2)
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
    expect((await tab.cache.checkpoints())[0]).toBe(f.published[0])
})

test('a bounded grid preview can still open a valid fallback without downloading original saves', async () => {
    using f = fixture()
    f.checkpoints.push(f.currentIndex())
    const preview = f.open(new PreviewBudget(true, undefined, true))
    await preview.pull()
    expect(preview.log.reduced()).toBe(true)
    expect(await preview.read('', ink)).toEqual(await f.peer.read('', ink))
    expect(await preview.cache.saved()).toBeEmpty()
    expect(f.published).toBeEmpty()
})

test('an unreadable same-selection peer result is not the same as a successful check with no other peer', async () => {
    using f = fixture()
    const tab = f.open()
    await tab.pull()
    const request = tab.request
    tab.request = async (path, init) => path.endsWith('/agreement')
        ? Response.json({ peers: [{ generation: 0, tag: tab.tag, writer: 'a'.repeat(64), sealed: '00' }] })
        : request(path, init)
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toBeEmpty()
    tab.request = request
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
})

test('a matching peer mixed with an unreadable report cannot clear a persisted hold', async () => {
    using f = fixture()
    const first = f.open()
    await first.pull()
    const held = await first.cache.hold()
    first.close()
    const tab = f.open()
    await tab.pull()
    const match = JSON.parse(f.peer.log.agreement(randomKey(), 0))
    const invalid = { generation: 0, tag: tab.tag, writer: 'a'.repeat(64), sealed: '00' }
    // Repairs read original saves through a new Stream on the same relay.
    const request = tab.request
    const replay = spyOn(Stream.prototype, 'request').mockImplementation(request)
    try {
        for (const peers of [[match, invalid], [invalid, match]]) {
            tab.request = async (path, init) => path.endsWith('/agreement')
                ? Response.json({ peers }) : request(path, init)
            expect(await tab.verifyPeers()).toBe('waiting')
            expect(tab.disagreement).toBe(true)
            expect(await f.store.get(tab.cache.holdKey)).toEqual(held)
            await tab.checkpoint()
            expect(f.published).toBeEmpty()
        }
        tab.request = request
        expect(await tab.verifyPeers()).toBe('checked')
        expect(tab.disagreement).toBe(false)
        expect(await f.store.get(tab.cache.holdKey)).toBeNull()
        expect(await tab.read('', ink)).toEqual(await f.peer.read('', ink))
    } finally { replay.mockRestore() }
})

test('a held comparison or a newer checkpoint appearing during upload prevents replacement', async () => {
    for (const race of ['hold', 'publish']) {
        using f = fixture()
        const tab = f.open()
        await tab.pull()
        await tab.verifyPeers()
        f.control.onStage = async () => {
            f.control.onStage = async () => {}
            if (race === 'hold') await tab.cache.hold()
            else f.checkpoints.unshift(f.currentIndex())
        }
        await tab.checkpoint()
        expect(f.published).toBeEmpty()
        expect(await tab.cache.saved()).toHaveLength(2)
    }
})

test('a competing refresh at final commit leaves the signed saves intact and stops immediately', async () => {
    using f = fixture()
    const tab = f.open()
    await tab.pull()
    await tab.verifyPeers()
    const winner = f.currentIndex()
    f.control.onPublish = () => { f.checkpoints.unshift(winner) }
    await tab.checkpoint()
    await tab.checkpoint()
    expect(f.control.guards).toEqual([f.peer.log.tag() + ':' + old])
    expect(f.published).toBeEmpty()
    expect(await tab.cache.saved()).toHaveLength(2)
    await tab.pull()
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.control.guards).toHaveLength(1)
    expect(f.checkpoints[0]).toBe(winner)
    expect(await tab.read('', ink)).toEqual(await f.peer.read('', ink))
    expect(f.rows).toEqual(previous.saves)
})

test('idle inspection of a missing index runs once and does not block ordinary checkpoint work', async () => {
    using f = fixture()
    f.checkpoints.length = 0
    const tab = f.open()
    await tab.pull()
    f.checkpoints.unshift('2'.repeat(64))
    for (let i = 0; i < 2; i++) {
        await tab.pull()
        await tab.verifyPeers()
        await tab.checkpoint()
    }
    expect(f.reads).toEqual(f.checkpoints)
    expect(f.published).toBeEmpty()
    await tab.commit(new Map([['pdf', new Uint8Array(1 << 20)]]))
    await tab.verifyPeers()
    await tab.checkpoint()
    expect(f.published).toHaveLength(1)
})

test('idle maintenance can replace the same signed selection sealed with a prior key', async () => {
    using prior = fixture(previous.saves, new MemoryStorage(), key, 4)
    const id = prior.currentIndex()
    const rotated = { ...key, key: key.key + '.' + prior.peer.log.tag() + randomKey() }
    using f = fixture(prior.rows, new MemoryStorage(), rotated, 5)
    f.checkpoints[0] = id
    f.objects.set(id, prior.objects.get(id)!)
    const tab = f.open()
    await tab.pull()
    expect(tab.log.reduced()).toBe(false)
    expect(await tab.read('', ink)).toEqual(await prior.peer.read('', ink))
    tab.maintain()
    for (let i = 0; i < 80 && !(await tab.cache.checkpoints()).length; i++) await Bun.sleep(25)
    expect(f.published).toHaveLength(1)
    const reopened = f.open()
    await reopened.local()
    expect(reopened.log.reduced()).toBe(true)
    expect(reopened.log.state_hash()).toBe(f.peer.log.state_hash())
    expect(reopened.log.state_hash()).not.toBe(prior.peer.log.state_hash())
    expect(f.rows).toEqual(prior.rows)
})

test('a pen interrupts an obsolete index upload and the next idle pass publishes only its verified replacement', async () => {
    using f = fixture()
    const tab = f.open()
    tab.connection.editor = true
    await tab.pull()
    const started = Promise.withResolvers<AbortSignal>()
    f.control.onStage = async signal => {
        if (!signal) throw Error('Missing upload signal')
        started.resolve(signal)
        if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
        signal.throwIfAborted()
    }
    tab.maintain()
    const active = await started.promise
    await draw(tab)
    expect(active.aborted).toBe(true)
    expect(f.published).toBeEmpty()
    expect(await tab.cache.pending()).toHaveLength(1)
    f.control.onStage = async () => {}
    await tab.sync()
    tab.maintain()
    for (let i = 0; i < 150 && !f.published.length; i++) await Bun.sleep(20)
    expect(f.published).toHaveLength(1)
    expect(f.control.guards).toEqual([f.peer.log.tag() + ':' + old])
    expect(await marks(f.peer)).toContain(77)
    expect(f.rows.slice(0, 2)).toEqual(previous.saves)
}, 8000)
