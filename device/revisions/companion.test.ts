// Exercise the shipped companion against a disposable relay and simulated
// xochitl directories. A separate WASM peer verifies actual signed saves.
import { beforeAll, expect, spyOn, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crdtId, Pen, PenColor, RmDocument } from '../../packages/rm-format/src/index'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { OfflineSession } from '../../packages/sync-engine/src/offline-session'
import { RefResolver } from '../../packages/sync-engine/src/refs'
import type { OverlayDocument } from '../../packages/sync-engine/src/types'
import { auditOverlay } from '../../packages/sync-engine/test/audit-overlay'
import { shapeEdit } from '../../apps/cli/src/shapes'
import { Library, MemoryStorage, Notebook } from './client'
import { openLibraryWithDeadline } from '../../apps/web/src/lib/open-deadline'
import { checkpoint, convert, sendConverted } from './convert'
import { previousDirectory } from './previous-directory.fixture'
import { json, Stream } from './stream'
import { startCloud } from '../../apps/cloud/src/server'
import { APPEND_TYPE } from '../../apps/cloud/src/pack-codec'
import { CloudStore } from '../../apps/cloud/src/store'
import { verifiedFixture } from '../../apps/cloud/test/relay-fixture'
import { identity, manifest } from '../../apps/cloud/test/pack-fixture'
import { testDatabase } from '../../apps/cloud/test/postgres'
import init, { Blobs, ClientLog, EditSet, missing_ranges, PreviousLog, Vault } from '../target/revisions/weft_revisions.js'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

test('a verified import publishes bounded prefixes and reuses committed objects', async () => {
    const objects = new Map(Array.from({ length: 17001 }, (_, i) => [String(i), new Uint8Array(1)] as const))
    const saves = Array.from({ length: 1700 }, (_, i) => ({
        writer: 'test', seq: i + 1, signature: '', commitment: '', generation: 0, sealer: '', seal: '', header: '', body: '',
        objects: ['0', ...Array.from({ length: 10 }, (_, j) => String(i * 10 + j + 1))],
    }))
    const stored = new Set<string>()
    let through = 0
    await sendConverted({
        async stage(batch) {
            expect(batch.objects!.size).toBeLessThanOrEqual(1024)
            for (const id of batch.objects!.keys()) {
                if (stored.has(id)) throw Error('Duplicate upload')
                stored.add(id)
            }
        },
        async send(batch) {
            for (const row of batch) {
                if (row.seq !== ++through || row.objects.some(id => !stored.has(id))) throw Error('Incomplete prefix')
            }
        },
    }, saves, objects)
    expect(through).toBe(saves.length)
    expect(stored.size).toBe(17001)
})

type Cloud = Awaited<ReturnType<typeof startCloud>>
type Credential = { library: string; key: string }
type Book = Credential & { kind: string; revision: string }
type Entry = { document: string; metadata: string; book?: Book }
const daemon = process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd'
const user = 'companion'
const id = () => crypto.randomUUID().replaceAll('-', '')
const secret = () => Buffer.from(Vault.generate_key()).toString('hex')
const credential = () => ({ library: id(), key: secret() })
const encode = (value: unknown) => Buffer.from(JSON.stringify(value))
const bytes = (value: Uint8Array | undefined) => Buffer.from(value!)
const blank = (page: string) => RmDocument.empty(page).serialize()

function pen(before: Uint8Array, x: number, authorUuid: string) {
    const doc = RmDocument.parse(before)
    const line = doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0),
        moveId: null, thicknessScale: 2, startingLength: 0,
        points: [{ x, y: 0, speed: 0, width: 20, direction: 0, pressure: 128 }],
    }, { authorUuid })
    const ink = doc.serialize()
    doc.tombstone(line.itemId)
    return { ink, undone: doc.serialize() }
}

function marks(data: Uint8Array | undefined) {
    return [...RmDocument.parse(data!).tree().walk()].flatMap(([, item]) =>
        item.kind === 'line' ? [item.points[0]!.x] : [])
}

class Peer {
    readonly log: ClientLog
    readonly objects = new Blobs()
    private readonly known = new Set<string>()
    private generation = 0

    constructor(readonly cloud: Cloud, readonly api: string, readonly key: Credential) {
        const vault = Vault.from_hex(key.library, key.key)
        try { this.log = new ClientLog(vault) } finally { vault.free() }
    }

    async call(op: string, body?: unknown) {
        const url = 'http://127.0.0.1:' + this.cloud.port + '/api/encrypted/v3/' + this.key.library + '/' + op
        const response = await fetch(url, {
            ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
            headers: { Authorization: 'Bearer ' + this.api, 'Content-Type': 'application/json' },
        })
        if (!response.ok) throw Error(op + ' failed with status ' + response.status)
        return response
    }

    async inventory() {
        return await (await this.call('inventory')).json() as {
            have: unknown[]; tag: string; generation: number; checkpoints: string[]
        }
    }

    async pull() {
        const current = await this.inventory()
        this.generation = current.generation
        for (;;) {
            const want = JSON.parse(missing_ranges(JSON.stringify(current.have), this.log.have()))
            if (!want.length) break
            const { saves } = await (await this.call('read', { want })).json() as { saves: { objects: string[] }[] }
            if (!saves.length) throw Error('Missing signed saves')
            for (const save of saves) {
                for (const id of save.objects) {
                    if (this.known.has(id)) continue
                    this.objects.add(id, await (await this.call('objects/' + id)).bytes())
                    this.known.add(id)
                }
                this.log.receive(JSON.stringify(save), this.objects)
            }
        }
        expect(this.log.tag()).toBe(current.tag)
        return this.log.versions()
    }

    read(key: string, at = '') { return this.log.read(at, key, this.objects) }

    entries(): Entry[] { return JSON.parse(bytes(this.read('directory')).toString()) }

    async publish(files: [string, Uint8Array][]) {
        const changes = new EditSet()
        for (const [name, data] of files) changes.put(name, this.read(name), data)
        const reservation = { seed: secret(), seq: 1, previous: [0, 0], now: Date.now(), generation: this.generation, kind: 'edit' }
        const outgoing = this.log.prepare(JSON.stringify(reservation), changes, '')
        const raw = outgoing.save()
        const blobs = outgoing.blobs()
        try { expect(blobs.ids()).toEqual([]) } finally { blobs.free() }
        await this.call('append', { saves: [JSON.parse(raw)] })
        this.log.receive(raw, this.objects)
        return JSON.parse(raw).commitment as string
    }

    close() {
        this.objects.free()
        this.log.free()
    }
}

const launch = (folder: string, profile: string) => Bun.spawn([daemon, '--no-dbus', '--port', '0',
    '--xochitl-dir', folder, '--cloud-config', profile], { stderr: 'pipe', stdout: 'ignore' })

class Tablet {
    readonly root = mkdtempSync(join(tmpdir(), 'weft-companion-'))
    readonly live = join(this.root, 'tablet')
    readonly config = join(this.root, 'profile')
    child?: ReturnType<typeof launch>

    constructor() { mkdirSync(this.live) }

    start(profile?: unknown) {
        if (profile) writeFileSync(this.config, JSON.stringify(profile), { mode: 0o600 })
        this.child = launch(this.live, this.config)
        return this.child
    }

    async stop() {
        this.child?.kill()
        await this.child?.exited
        delete this.child
    }

    async until(label: string, check: () => boolean | Promise<boolean>, timeout = 20_000) {
        const end = Date.now() + timeout
        do {
            if (this.child?.exitCode != null) throw Error('Companion stopped before ' + label + ': ' + await new Response(this.child.stderr).text())
            if (await check()) return
            await Bun.sleep(75)
        } while (Date.now() < end)
        throw Error('Timed out waiting for ' + label)
    }

    document(pages: [string, Uint8Array][], extra = {}) {
        const doc = crypto.randomUUID()
        const path = join(this.live, doc)
        for (const [page, data] of pages) {
            mkdirSync(join(path, page), { recursive: true })
            writeFileSync(join(path, page + '.rm'), data)
        }
        writeFileSync(path + '.content', encode({ formatVersion: 2, fileType: 'notebook', cPages: {
            uuids: [], pages: pages.map(([id], i) => ({ id, idx: { value: 'a' + String.fromCharCode(97 + i), timestamp: '0:' + (i + 1) } })),
        } }))
        writeFileSync(path + '.metadata', encode({ type: 'DocumentType', visibleName: doc, parent: '', ...extra }))
        return doc
    }

    async close() {
        await this.stop()
        rmSync(this.root, { recursive: true, force: true })
    }
}

function freeFixture() {
    const backup = mkdtempSync(join(tmpdir(), 'weft-companion-pg-'))
    const names = ['WEFT_BACKUP_DIR', 'WEFT_PASSWORD', 'WEFT_FREE_SYNC_WINDOW_ACCOUNTS', 'CLERK_SECRET_KEY']
    const previous = names.map(name => [name, process.env[name]] as const)
    process.env.WEFT_BACKUP_DIR = backup
    delete process.env.WEFT_PASSWORD
    process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = user
    process.env.CLERK_SECRET_KEY = 'sk_test_fixture'
    return {
        backup,
        [Symbol.dispose]() {
            for (const [k, v] of previous) {
                if (v === undefined) delete process.env[k]
                else process.env[k] = v
            }
            rmSync(backup, { recursive: true, force: true })
        },
    }
}

async function trial(run: (ctx: {
    db: Awaited<ReturnType<typeof testDatabase>>; cloud: Cloud; tablet: Tablet; sync: { relay: string; token: string; replica: string }
    peer: (key?: Credential) => Peer
    snapshot: () => Promise<void>
    intercept: (hook: (req: Request) => Promise<Response>) => void
}) => Promise<void>, free = false) {
    await using db = await testDatabase()
    using hosted = free ? freeFixture() : undefined
    if (hosted) {
        const store = await CloudStore.open(db.url)
        try { await verifiedFixture(store, db.url, hosted.backup) } finally { await store.close() }
    }
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const tablet = new Tablet()
    const peers = new Set<Peer>()
    let handle = (request: Request) => cloud.fetch(request)
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle(request) })
    try {
        const api = (await cloud.store.mintApiKey(user, 'test')).key
        const token = await cloud.store.mintDeviceToken(user, 'test')
        const sync = { relay: 'http://127.0.0.1:' + proxy.port, token, replica: id() }
        const peer = (key = credential()) => {
            const value = new Peer(cloud, api, key)
            peers.add(value)
            return value
        }
        const snapshot = async () => {
            if (!hosted) throw Error('Expected a Free account')
            await verifiedFixture(cloud.store, db.url, hosted.backup)
        }
        await run({ db, cloud, tablet, sync, peer, snapshot, intercept: h => { handle = h } })
    } finally {
        await tablet.close()
        for (const peer of peers) peer.close()
        proxy.stop(true)
        await cloud.stop()
    }
}

// Observe only the count of complete, encrypted frames. Historic values
// below are independently verified after publication through the wire API.
function records(dir: string) {
    const path = join(dir, 'saves.v3')
    if (!Bun.file(path).size) return 0
    const data = readFileSync(path)
    // The data frame is visible before the journal commits its boundary.
    // Stopping in that gap correctly discards the uncommitted suffix.
    const state = statSync(join(dir, 'journal.v3'), { bigint: true, throwIfNoEntry: false })
    if (!state || state.mtimeNs < statSync(path, { bigint: true }).mtimeNs) return 0
    let count = 0, offset = 0
    while (offset + 4 <= data.length) {
        offset += 4 + data.readUInt32BE(offset)
        if (offset <= data.length) count++
    }
    return count
}

function withImage(page: string, ext = 'png') {
    const assetUuid = crypto.randomUUID(), filename = assetUuid + '.' + ext
    const sheet = RmDocument.empty(page)
    applyOps(sheet, { shapes: [] }, [{ type: 'insert-image', assetUuid, filename,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], { authorUuid: page })
    return { filename, ink: sheet.serialize() }
}

test('the companion retains offline undo and distinct peer edits across a lost reply and restart', () =>
    trial(async ({ tablet, cloud, peer, sync, intercept }) => {
        const book = peer(), first = crypto.randomUUID(), second = crypto.randomUUID()
        const original = blank(first), other = blank(second)
        const { ink: drawn, undone } = pen(original, 10, first)
        const next = pen(undone, 20, first).ink
        const separate = pen(other, 30, second).ink
        const document = tablet.document([[first, original], [second, other]])
        const path = join(tablet.live, document)
        const local = join(path, first + '.rm'), remote = join(path, second + '.rm')
        const encrypted = [{ ...book.key, document }]
        const journal = join(tablet.root, 'history-' + book.key.library)
        for (const invalid of [
            { url: sync.relay, token: sync.token },
            { encrypted, sync: { ...sync, token: 'chs_' + secret() } },
            { encrypted: [...encrypted, { ...credential(), document }] },
            { encrypted: [...encrypted, { ...book.key, document: crypto.randomUUID() }] },
        ]) expect(await tablet.start(invalid).exited).toBe(78)
        expect(readdirSync(tablet.root)).not.toContain('history-' + book.key.library)
        tablet.start({ encrypted })
        await tablet.until('first durable save', () => records(journal) === 1)
        writeFileSync(local, drawn)
        await tablet.until('local pen', () => records(journal) === 2)
        writeFileSync(local, undone)
        await tablet.until('local undo', () => records(journal) === 3)
        await tablet.stop()
        let dropped = false, blocked = false
        const formats: (string | null)[] = []
        intercept(async req => {
            if (blocked) return new Response(null, { status: 503 })
            if (req.url.endsWith('/append')) formats.push(req.headers.get('content-type'))
            const res = await cloud.fetch(req)
            // The restarted device sees a relay that no longer advertises
            // packed appends. It must reconcile the lost receipt before
            // sending its next stroke in the older format.
            if (dropped && req.url.endsWith('/inventory')) res.headers.delete('x-weft-append')
            if (!dropped && req.url.endsWith('/append') && res.ok) {
                dropped = blocked = true
                return new Response(null, { status: 502 })
            }
            return res
        })
        tablet.start({ encrypted, sync })
        await tablet.until('server commit', () => dropped)
        await tablet.stop()
        const versions = await book.pull()
        expect(versions).toHaveLength(3)
        expect(marks(book.read(first + '/ink', versions[1]))).toEqual([10])
        expect(marks(book.read(first + '/ink', versions[2]))).toEqual([])
        const peerSave = await book.publish([[second + '/ink', separate]])
        writeFileSync(local, next)
        blocked = false
        tablet.start()
        await tablet.until('peer page installed', async () => marks(await Bun.file(remote).bytes()).includes(30))
        await tablet.until('offline page published', async () => (await book.pull()).length === 5)
        await tablet.stop()
        expect(formats).toEqual([APPEND_TYPE, 'application/json'])
        expect(marks(book.read(first + '/ink', peerSave))).toEqual([])
        expect(marks(book.read(first + '/ink'))).toEqual([20])
        expect(marks(book.read(second + '/ink'))).toEqual([30])
        expect((await book.pull()).length).toBe(5)
    }), 60_000)

test('a waiting tablet receives a pen save while a neighbouring pull cannot finish', () =>
    trial(async ({ tablet, peer, sync, intercept, cloud }) => {
        const first = peer(), second = peer()
        const a = crypto.randomUUID(), b = crypto.randomUUID()
        const one = tablet.document([[a, blank(a)]])
        const two = tablet.document([[b, blank(b)]])
        const file = (document: string, page: string) => join(tablet.live, document, page + '.rm')
        const encrypted = [{ ...first.key, document: one }, { ...second.key, document: two }]
        tablet.start({ encrypted, sync })
        await tablet.until('both signed originals', async () =>
            (await first.pull()).length === 1 && (await second.pull()).length === 1)
        await tablet.stop()

        // Start from durable receipts. Intercept only the tablet side of
        // the connection. The other client uses the real append endpoint.
        let blocked = true, refusals = 0, ready = false, watching = false, witnessed = false
        let query = 0
        const transaction = cloud.store.transaction.bind(cloud.store)
        cloud.store.transaction = async (auth, write, work) => {
            const result = await transaction(auth, write, work)
            // Observe the empty result after the read transaction commits.
            // An immediate mismatch on arrival must not satisfy the test.
            if (!write && auth.via === 'device' && Array.isArray(result) && !result.length) {
                if (query === 2) ready = true
                if (query === 1 && refusals > 0) watching = true
            }
            return result
        }
        intercept(async req => {
            if (blocked && req.url.endsWith('/' + first.key.library + '/inventory') && ready) {
                refusals++
                return new Response(null, { status: 503 })
            }
            if (!req.url.endsWith('/changes')) return cloud.fetch(req)
            const batch = await req.clone().json() as [string, string | null][]
            const same = batch.some(([id, tag]) => id === second.key.library && tag === second.log.tag())
            const healthyOnly = same && !batch.some(([id]) => id === first.key.library)
            query = same ? batch.length : 0
            const response = await cloud.fetch(req)
            if (watching && healthyOnly && response.headers.get('preference-applied') === 'wait=9') {
                const ids = await response.clone().json() as string[]
                if (ids.includes(second.key.library)) witnessed = true
            }
            return response
        })
        tablet.start()
        await tablet.until('waiting with both receipts', () => ready)
        await first.publish([[a + '/ink', pen(blank(a), 10, a).ink]])
        await tablet.until('healthy notebook still watched during backoff', () => watching, 8000)
        await second.publish([[b + '/ink', pen(blank(b), 20, b).ink]])
        await tablet.until('new stroke on disk', () => marks(readFileSync(file(two, b))).includes(20), 5000)
        expect(witnessed).toBe(true)
        expect(marks(readFileSync(file(one, a)))).toEqual([])
        blocked = false
        await tablet.until('original transfer recovers', () => marks(readFileSync(file(one, a))).includes(10), 25000)
        expect(marks(readFileSync(file(two, b)))).toEqual([20])
        // A has just recovered while B is quiet. Its next save must not
        // sit behind an outstanding wait that only includes B.
        await first.publish([[a + '/ink', pen(first.read(a + '/ink')!, 11, a).ink]])
        await tablet.until('next edit on the recovered book', () => marks(readFileSync(file(one, a))).includes(11), 4000)
        expect(marks(readFileSync(file(one, a)))).toEqual([10, 11])
        expect(await first.pull()).toHaveLength(3)
        expect(await second.pull()).toHaveLength(2)
    }), 60_000)

test('a tablet append waking its own change check does not restart the exchange', () =>
    trial(async ({ tablet, peer, sync, intercept, cloud }) => {
        const book = peer(), page = crypto.randomUUID()
        const document = tablet.document([[page, blank(page)]])
        const file = join(tablet.live, document, page + '.rm')
        // The relay can already serve a save before its author receives
        // the reply. Force that crash boundary instead of racing the reply.
        const firstReply = Promise.withResolvers<void>()
        let accepted = false
        intercept(async req => {
            const reply = await cloud.fetch(req)
            if (req.url.endsWith('/append') && reply.ok) {
                accepted = true
                await firstReply.promise
            }
            return reply
        })
        tablet.start({ encrypted: [{ ...book.key, document }], sync })
        try {
            await tablet.until('initial signed page', async () => accepted && (await book.pull()).length === 1)
        } finally {
            await tablet.stop()
            firstReply.resolve()
        }
        const release = Promise.withResolvers<void>()
        const original = book.log.tag()
        const lock = join(tablet.live, document + '.lock')
        let atOriginal = false, ready = false, echo = false, polls = 0, inventories = 0, holding = false, updated = false
        const transaction = cloud.store.transaction.bind(cloud.store)
        cloud.store.transaction = async (auth, write, work) => {
            const result = await transaction(auth, write, work)
            if (atOriginal && !write && auth.via === 'device' && Array.isArray(result) && !result.length) ready = true
            return result
        }
        intercept(async req => {
            if (req.url.endsWith('/changes')) {
                const batch = await req.clone().json() as [string, string | null][]
                // The first change query can legitimately report the
                // missing receipt. Count only checks for this pen edit.
                const tag = batch.find(([id]) => id === book.key.library)?.[1]
                if (tag === original) atOriginal = true
                if (ready && tag && tag !== original) updated = true
            }
            const reply = await cloud.fetch(req)
            if (ready && req.url.endsWith('/changes')) {
                polls++
                if ((await reply.clone().json() as string[]).includes(book.key.library)) echo = true
            }
            if (ready && req.url.endsWith('/inventory') && ++inventories === 2) {
                holding = true
                await release.promise
            }
            return reply
        })
        tablet.start()
        try {
            await tablet.until('up-to-date tablet waiting', () => ready)
            writeFileSync(file, pen(blank(page), 71, page).ink)
            await tablet.until('append notification during post-push pull', () => echo && holding, 6000)
            // Span a complete retry interval. A self-echo must not make
            // the tablet repeat its old receipt while the pull is held.
            await Bun.sleep(1450)
            expect(polls).toBe(1)
            // A completed physical install legitimately wakes the worker for
            // checkpoint and agreement checks. Hold only that install so any
            // extra inventory here would come from the upload echo.
            writeFileSync(lock, '', { flag: 'wx' })
            try {
                release.resolve()
                await tablet.until('change check reflects the confirmed append', () => updated, 4500)
                expect(inventories).toBe(2)
            } finally { rmSync(lock) }
        } finally { release.resolve() }
        await tablet.until('peer reads the pen save', async () => (await book.pull()).length === 2)
        await book.publish([[page + '/ink', pen(book.read(page + '/ink')!, 72, page).ink]])
        await tablet.until('later peer save still arrives', () => marks(readFileSync(file)).includes(72), 5000)
        expect(marks(readFileSync(file))).toEqual([71, 72])
    }), 45_000)

test('a browser batch stays one save across a lost reply, tablet echo and restart', () =>
    trial(async ({ tablet, peer, sync, intercept, cloud }) => {
        const witness = peer(), page = crypto.randomUUID(), other = crypto.randomUUID()
        const document = tablet.document([[page, blank(page)], [other, blank(other)]])
        const path = join(tablet.live, document, page + '.rm')
        tablet.start({ encrypted: [{ ...witness.key, document }], sync })
        await tablet.until('initial tablet save', async () => (await witness.pull()).length === 1)
        await tablet.stop()
        const initial = witness.log.versions()[0]!
        const browser = await Notebook.open({ ...witness.key, relay: sync.relay },
            async () => witness.api, new MemoryStorage(), undefined, 'online')
        try {
            const saved: string[] = []
            const session = new OfflineSession(await browser.editorPage(page), () => {}, id => saved.push(id))
            // A single editor flush can project over a thousand native pens.
            const edits = Array.from({ length: 96 }, (_, i) => {
                const text = i % 2 === 0 ? 'BATCH' : 'ECHO'
                const op = shapeEdit({ type: 'create_shape', kind: 'text', layer: 'Layer 1',
                    x: 50 + (i % 8) * 150, y: 50 + Math.floor(i / 8) * 100, text, font: 'sans' }, undefined, { points: 10000 })
                if (op.type !== 'upsert-shape') throw Error('Expected a projected label')
                return op
            })
            const strokes = edits.flatMap(op => op.parts.flatMap(part => part.strokes)).length
            expect(strokes).toBeGreaterThan(1000)
            await session.apply(edits)
            const revision = session.localRevision
            expect(browser.main.log.changed(revision)).toEqual([page + '/ink', page + '/overlay'])
            expect(marks(session.document.serialize())).toHaveLength(strokes)
            expect(auditOverlay(session.document, session.currentOverlay)).toEqual([])
            await session.apply(edits)
            await session.savePending()
            await session.disposeAndDrainLocalWrites()
            expect(saved).toEqual([revision])
            expect(await browser.pending()).toEqual([revision])

            let appends = 0
            intercept(async req => {
                const res = await cloud.fetch(req)
                if (req.url.endsWith('/append') && res.ok && ++appends === 1) return new Response(null, { status: 502 })
                return res
            })
            await expect(browser.syncEditor()).rejects.toMatchObject({ status: 502 })
            expect(await browser.pending()).toEqual([revision])
            expect(await witness.pull()).toEqual([initial, revision])
            await browser.syncEditor()
            await browser.syncEditor()
            expect(appends).toBe(1)
            expect(await browser.pending()).toEqual([])
            expect(browser.trace().map(row => row.revision)).toEqual([initial, revision])
            expect(browser.pageVersions(browser.editorTip(), page)).toHaveLength(2)

            intercept(async req => cloud.fetch(req))
            const drawn = bytes(witness.read(page + '/ink', revision))
            tablet.start()
            await tablet.until('browser batch installed', () => readFileSync(path).equals(drawn))
            await tablet.stop()
            // Observe the unchanged projection and a JSON formatting change
            // alongside a real tablet edit, which must be the only new delta.
            writeFileSync(path, drawn)
            for (const suffix of ['.content', '.metadata']) {
                const file = join(tablet.live, document + suffix)
                writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8')), null, 2))
            }
            let added = blank(other)
            for (const x of [10, 20, 30]) added = pen(added, x, other).ink
            writeFileSync(join(tablet.live, document, other + '.rm'), added)
            tablet.start()
            await tablet.until('tablet strokes committed', async () => {
                await witness.pull()
                return marks(witness.read(other + '/ink')).length === 3
            })
            await tablet.stop()
            const versions = await witness.pull()
            expect(versions).toHaveLength(3)
            expect(witness.log.changed(versions[2]!)).toEqual([other + '/ink'])
            expect(bytes(witness.read(page + '/ink'))).toEqual(drawn)
            expect(bytes(witness.read(page + '/overlay'))).toEqual(bytes(witness.read(page + '/overlay', revision)))
            expect(marks(witness.read(other + '/ink'))).toEqual([10, 20, 30])
            await browser.syncEditor()
            const nav = await browser.navigation(browser.editorTip())
            await nav.remember(other)
            await nav.camera(other).save({ x: 0, y: 0, z: 2 })
            const reopened = await browser.navigation(browser.editorTip())
            expect(reopened.index).toBe(1)
            expect(reopened.camera(other).initial?.z).toBe(2)
            expect(await browser.pending()).toEqual([])
            expect(browser.pageVersions(browser.editorTip(), page)).toHaveLength(2)

            // Separate draw commits each add a single signed version.
            const draws = new OfflineSession(await browser.editorPage(page), () => {})
            for (const x of [20, 40]) {
                const op = shapeEdit({ type: 'create_shape', kind: 'draw', layer: 'Layer 1',
                    x, y: 400, points: [[0, 0], [4, 6], [8, 0]] }, undefined, { points: 10000 })
                await draws.apply([op])
            }
            await draws.disposeAndDrainLocalWrites()
            const pending = await browser.pending()
            expect(pending).toHaveLength(2)
            await browser.syncEditor()
            const fresh = peer(witness.key)
            expect(await fresh.pull()).toEqual([...versions, ...pending])
            expect(marks(fresh.read(page + '/ink', pending[0]!))).toHaveLength(strokes + 1)
            expect(marks(fresh.read(page + '/ink', pending[1]!))).toHaveLength(strokes + 2)
            expect(marks(fresh.read(other + '/ink'))).toEqual([10, 20, 30])
        } finally { browser.close() }
    }), 60_000)

test('the companion preserves signed RM bytes through a native label erase and explicit reattachment', () =>
    trial(async ({ tablet, peer, sync }) => {
        const book = peer(), page = crypto.randomUUID(), authorUuid = crypto.randomUUID()
        const original = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        const document = tablet.document([[page, original]])
        const ink = page + '/ink', binding = page + '/overlay', path = join(tablet.live, document, page + '.rm')
        const digest = (data: Uint8Array) => Bun.SHA256.hash(data, 'hex')
        const installed = () => digest(readFileSync(path))
        const overlayAt = (pin: string) => JSON.parse(bytes(book.read(binding, pin)).toString()) as OverlayDocument
        tablet.start({ encrypted: [{ ...book.key, document }], sync })
        await tablet.until('native page captured', async () => (await book.pull()).length === 1)
        const initial = book.log.versions()[0]!
        expect(digest(book.read(ink, initial)!)).toBe(digest(original))

        const label = shapeEdit({ type: 'create_shape', kind: 'text', layer: 'Layer 1',
            x: 120, y: 200, text: 'PLAN', font: 'sans' }, undefined, { points: 10000 })
        if (label.type !== 'upsert-shape') throw Error('Expected a projected label')
        const doc = RmDocument.parse(original), overlay: OverlayDocument = { shapes: [] }
        applyOps(doc, overlay, [label], { authorUuid })
        const full = await book.publish([[ink, doc.serialize()], [binding, encode(overlay)]])
        const drawn = digest(book.read(ink, full)!)
        await tablet.until('projected label installed', () => installed() === drawn)
        await tablet.stop()

        // The tablet changes only the native file while offline. Resolve
        // strokes by author UUID since materialization can reorder slots.
        const samples = (doc: RmDocument) => [...doc.tree().walk()].flatMap(([, mark]) =>
            mark.kind === 'line' ? [mark.points] : [])
        const native = RmDocument.parse(readFileSync(path)), refs = new RefResolver(native)
        const projected = samples(native), rendered = overlayAt(full).shapes[0]!.rendered
        for (const key of ['glyph:1', 'glyph:2']) {
            const part = rendered.find(p => p.partKey === key)!
            expect(part.items.length).toBeGreaterThan(0)
            for (const item of part.items) expect(native.tombstone(refs.toId(item)!)).toBe(true)
        }
        writeFileSync(path, native.serialize())
        tablet.start()
        await tablet.until('native erase published', async () => (await book.pull()).length === 3)
        const erased = book.log.versions().at(-1)!
        const damaged = overlayAt(erased), detached = damaged.shapes[0]!
        expect(detached.state).toBe('detached')
        const partial = digest(book.read(ink, erased)!)
        expect(partial).not.toBe(drawn)
        await tablet.until('erased revision installed', () => installed() === partial)

        const next = RmDocument.parse(book.read(ink, erased)!)
        expect(samples(next)).toEqual(samples(native))
        const version = { ...label.shape.version, ts: detached.version.ts + 1 }
        applyOps(next, damaged, [{ ...label, expectedDetached: detached, shape: { ...label.shape, version } }], { authorUuid })
        const rebuilt = await book.publish([[ink, next.serialize()], [binding, encode(damaged)]])
        const repaired = digest(book.read(ink, rebuilt)!)
        await tablet.until('reattached label installed', () => installed() === repaired)
        await tablet.stop()
        const actual = RmDocument.parse(readFileSync(path))
        expect(overlayAt(rebuilt).shapes.map(shape => shape.state)).toEqual(['live'])
        expect(auditOverlay(actual, overlayAt(rebuilt))).toEqual([])
        expect(samples(actual)).toEqual(projected)

        const fresh = peer(book.key)
        expect(await fresh.pull()).toEqual([initial, full, erased, rebuilt])
        const { generation } = await book.inventory()
        expect(fresh.log.compare(book.log.agreement(secret(), generation))).toBe('equal')
        expect(fresh.log.versions().map(pin => digest(fresh.read(ink, pin)!)))
            .toEqual([digest(original), drawn, partial, repaired])
    }), 90_000)

test('confirmed tablet opens reach the browser once across page turns and a restart', () =>
    trial(async ({ tablet, peer, sync }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        const page = crypto.randomUUID(), next = crypto.randomUUID()
        const doc = tablet.document([[page, blank(page)], [next, blank(next)]], { lastOpened: '10', lastOpenedPage: 0 })
        const other = tablet.document([[page, blank(page)]], { lastOpened: '20' })
        const path = join(tablet.live, doc + '.metadata')
        const update = (fields: object) => writeFileSync(path, encode({ ...JSON.parse(readFileSync(path, 'utf8')), ...fields }))
        tablet.start({ directory: { ...root.key, from }, sync })
        await tablet.until('both listings', async () => {
            await root.pull()
            return root.entries().length === 2
        })
        const count = root.log.versions().length
        const book = peer(root.entries().find(entry => entry.document === doc)!.book!)
        const key = JSON.stringify({ version: 2, ...root.key, revision: from, relay: sync.relay })
        const browser = await Library.recover(key, sync.relay, async () => root.api, new MemoryStorage())
        try {
            const recent = () => browser.list(true).sort((a, b) => Number(b.metadata.lastOpened) - Number(a.metadata.lastOpened))[0]!
            expect(recent().document).toBe(other)
            const opened = String(Date.now())
            update({ lastOpened: opened })
            await tablet.until('timestamp-only directory update', async () => {
                await browser.refresh()
                return recent().document === doc && recent().metadata.lastOpened === opened
            })
            expect(await root.pull()).toHaveLength(count + 1)
            expect((await book.pull()).at(-1)).toBe(recent().listingRevision)
            update({ lastOpenedPage: 1 })
            await tablet.until('page position in the notebook', async () => {
                await book.pull()
                return JSON.parse(bytes(book.read('metadata')).toString()).lastOpenedPage === 1
            })
            await tablet.stop()
            const later = String(Date.now())
            update({ lastOpened: later })
            tablet.start()
            await tablet.until('open after restart', async () => {
                await browser.refresh()
                return recent().metadata.lastOpened === later
            })
            expect(await root.pull()).toHaveLength(count + 2)
            expect(await browser.refresh()).toBe(false)
        } finally { browser.close() }
    }), 90_000)

test('renaming a notebook keeps the newer open stored only in its directory', () =>
    trial(async ({ peer, sync }) => {
        const root = peer(), child = peer()
        const document = crypto.randomUUID(), page = crypto.randomUUID()
        const metadata = { type: 'DocumentType', parent: '', visibleName: 'Original' }
        const revision = await child.publish([
            ['document', Buffer.from(document)], ['metadata', encode(metadata)],
            ['content', encode({ fileType: 'notebook', pages: [page] })], [page + '/ink', blank(page)],
        ])
        const from = await root.publish([['directory', encode([{
            document, metadata: JSON.stringify({ ...metadata, lastOpened: '12345', lastOpenedPage: 0, nativeOnly: 'keep' }),
            book: { ...child.key, revision, kind: 'notebook' },
        }])]])
        const key = JSON.stringify({ version: 2, ...root.key, revision: from, relay: sync.relay })
        const browser = await Library.recover(key, sync.relay, async () => root.api, new MemoryStorage())
        try {
            await child.publish([['metadata', encode({ ...metadata, lastOpenedPage: 1 })]])
            await browser.updateItem(document, revision, { name: 'Original' })
            expect(await root.pull()).toHaveLength(1)
            expect(browser.list()[0]!.metadata).toMatchObject({ lastOpenedPage: 0, nativeOnly: 'keep' })
            await browser.updateItem(document, revision, { name: 'Renamed', pinned: true })
            expect(browser.list()[0]!.metadata).toMatchObject({ visibleName: 'Renamed', pinned: true, lastOpened: '12345' })
            await child.pull()
            const renamed = JSON.parse(bytes(child.read('metadata')).toString())
            expect(renamed.lastOpened).toBeUndefined()
            await child.publish([['metadata', encode({ ...renamed, lastOpened: '9007199254740992' })]])
            await browser.updateItem(document, browser.list()[0]!.listingRevision, { pinned: false })
            expect(browser.list()[0]!.metadata).toMatchObject({ pinned: false, lastOpened: '12345' })
        } finally { browser.close() }
    }), 60_000)

for (const listed of [true, false]) test('an offline tablet open preserves a concurrent rename ' +
    (listed ? 'already published in the directory' : 'awaiting directory publication'), () =>
    trial(async ({ tablet, peer, sync }) => {
        const root = peer(), child = peer()
        const document = crypto.randomUUID(), page = crypto.randomUUID()
        const before = { type: 'DocumentType', parent: '', visibleName: 'Before', lastOpened: '10' }
        const revision = await child.publish([
            ['document', Buffer.from(document)], ['metadata', encode(before)],
            ['content', encode({ fileType: 'notebook', pages: [page] })], [page + '/ink', blank(page)],
        ])
        const offline = peer(child.key)
        await offline.pull()
        const after = { ...before, visibleName: 'After', pinned: true }
        const indexed = await child.publish([['metadata', encode(after)]])
        const from = await root.publish([['directory', encode([{
            document, metadata: JSON.stringify(listed ? after : before), ...(listed && { indexed }),
            book: { ...child.key, revision, kind: 'notebook' },
        }])]])
        await offline.publish([['metadata', encode({ ...before, lastOpened: '100' })]])
        tablet.start({ directory: { ...root.key, from }, sync })
        await tablet.until('merged open', async () => {
            await root.pull()
            return JSON.parse(root.entries()[0]!.metadata).lastOpened === '100'
        })
        const latest = root.entries()[0]!
        expect(JSON.parse(latest.metadata)).toMatchObject({ ...after, lastOpened: '100' })
        expect(latest).toHaveProperty('indexed', indexed)
        await tablet.stop()
        const key = JSON.stringify({ version: 2, ...root.key, revision: from, relay: sync.relay })
        const browser = await Library.recover(key, sync.relay, async () => root.api, new MemoryStorage())
        try {
            await browser.updateItem(document, indexed, { name: 'Browser' })
            expect(browser.list()[0]!.metadata).toMatchObject({ visibleName: 'Browser', pinned: true, lastOpened: '100' })
            // Two intervening renames still invalidate an older dialog.
            await browser.updateItem(document, browser.list()[0]!.listingRevision, { name: 'After' })
            await expect(browser.updateItem(document, indexed, { name: 'Stale' })).rejects.toMatchObject({ status: 409 })
        } finally { browser.close() }
    }), 60_000)

for (const wait of ['inventory', 'append', 'rate-limited append']) test('a slow first ' + wait +
    ' cannot block a later notebook and folder or strand a pen save' +
    (wait === 'append' ? ' across a lost reply and restart' : ''), () =>
    trial(async ({ tablet, cloud, peer, sync, intercept }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        const page = crypto.randomUUID(), folder = crypto.randomUUID()
        const first = pen(blank(page), 10, page).ink
        const second = pen(first, 20, page).ink
        const slow = tablet.document([[page, first]])
        const listed = (doc: string) => root.entries().find(e => e.document === doc)
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        let scope = '', waiting = true, attempts = 0
        let latest = ''
        const writes: (string | null)[] = []
        intercept(async request => {
            const [, child, action] = new URL(request.url).pathname.match(/\/v3\/([0-9a-f]{32})\/(inventory|append)$/) ?? []
            if (waiting && action === (wait === 'inventory' ? 'inventory' : 'append')
                && child && child !== root.key.library && (!scope || child === scope)) {
                const response = wait === 'append' ? await cloud.fetch(request) : undefined
                if (response && !response.ok) return response
                scope = child
                attempts++
                await held
                if (wait === 'rate-limited append') return new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
                return response ?? cloud.fetch(request)
            }
            if (!waiting && request.url.endsWith('/' + scope + '/append'))
                writes.push(request.headers.get('x-weft-directory'))
            return cloud.fetch(request)
        })
        tablet.start({ directory: { ...root.key, from }, sync })
        try {
            await tablet.until('first child ' + wait, () => !!scope)
            const healthy = tablet.document([[page, first]])
            writeFileSync(join(tablet.live, folder + '.metadata'), encode({
                type: 'CollectionType', parent: '', visibleName: 'Arrived later',
            }))
            writeFileSync(join(tablet.live, slow, page + '.rm'), second)
            await tablet.until('later notebook and folder during the first ' + wait, async () => {
                await root.pull()
                return !!listed(healthy) && !!listed(folder)
            }, 8000)
            expect(listed(slow)).toBeUndefined()
            expect(attempts).toBe(1)
            const ready = peer(listed(healthy)!.book!)
            expect(await ready.pull()).toEqual([listed(healthy)!.book!.revision])
            expect(bytes(ready.read(page + '/ink'))).toEqual(bytes(first))
            latest = root.key.library + '/' + root.log.tag()
            if (wait === 'append') {
                const history = join(tablet.root, 'history-' + root.key.library + '-' + sync.replica, scope)
                await tablet.until('second pen committed before interruption', () => records(history) >= 2)
                await tablet.stop()
            }
        } finally {
            waiting = false
            release()
        }
        if (wait === 'append') tablet.start()
        await tablet.until('slow registration resumes', async () => {
            await root.pull()
            return !!listed(slow)
        })
        const key = listed(slow)!.book!
        expect(key.library).toBe(scope)
        const book = peer(key)
        await tablet.until('retained later pen', async () => (await book.pull()).length === 2)
        expect(writes[0]).toBe(latest)
        expect(bytes(book.read(page + '/ink', key.revision))).toEqual(bytes(first))
        expect(bytes(book.read(page + '/ink'))).toEqual(bytes(second))
        expect(readFileSync(join(tablet.live, slow, page + '.rm'))).toEqual(bytes(second))
        expect(root.entries()).toHaveLength(3)
    }), 60_000)

test('a slow first image upload keeps its staged bytes and needs a fresh listing after a rename', () =>
    trial(async ({ tablet, cloud, peer, sync, intercept }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        const page = crypto.randomUUID()
        const { filename, ink } = withImage(page, 'jpg')
        const slow = tablet.document([[page, ink]])
        const photo = new Uint8Array(1 << 20)
        for (let i = 0; i < photo.length; i += 65536) crypto.getRandomValues(photo.subarray(i, i + 65536))
        photo.set([0xff, 0xd8, 0xff])
        photo.set([0xff, 0xd9], photo.length - 2)
        writeFileSync(join(tablet.live, slow, page, filename), photo)
        const listed = (doc: string) => root.entries().find(e => e.document === doc)
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        let scope = '', object = '', attempts = 0
        intercept(async request => {
            const response = await cloud.fetch(request)
            const upload = request.url.match(/\/v3\/([0-9a-f]{32})\/objects\/([0-9a-f]{64})$/)
            if (request.method === 'PUT' && upload && response.ok && (!object || upload[2] === object)) {
                scope = upload[1]!
                object = upload[2]!
                attempts++
                await held
            }
            return response
        })
        tablet.start({ directory: { ...root.key, from }, sync })
        try {
            await tablet.until('first object stored with acknowledgement outstanding', () => !!scope)
            const healthy = tablet.document([[page, blank(page)]])
            const metadata = join(tablet.live, slow + '.metadata')
            writeFileSync(metadata, encode({ ...JSON.parse(readFileSync(metadata, 'utf8')), visibleName: 'Renamed' }))
            const history = join(tablet.root, 'history-' + root.key.library + '-' + sync.replica, scope)
            await tablet.until('fresh local save and unrelated listing during object upload', async () => {
                await root.pull()
                return !!listed(healthy) && records(history) >= 2
            }, 8000)
            expect(listed(slow)).toBeUndefined()
            expect(attempts).toBe(1)
        } finally { release() }

        await tablet.until('renamed listing after object acknowledgement', async () => {
            await root.pull()
            return !!listed(slow)
        })
        const key = listed(slow)!.book!
        expect(key.library).toBe(scope)
        const book = peer(key)
        const versions = await book.pull()
        expect(versions).toHaveLength(2)
        expect(versions[0]).toBe(key.revision)
        expect(listed(slow)).toHaveProperty('indexed', versions[1])
        expect(JSON.parse(listed(slow)!.metadata).visibleName).toBe('Renamed')
        expect(book.log.changed(versions[1]!)).toEqual(['metadata'])
        expect(bytes(book.read(page + '/ink'))).toEqual(bytes(ink))
        expect(bytes(book.read(page + '/' + filename))).toEqual(bytes(photo))
        expect(attempts).toBe(1)
    }), 60_000)

test('a move to Trash cancels an in-flight initial registration before any child writes', () =>
    trial(async ({ tablet, cloud, peer, sync, intercept }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        const page = crypto.randomUUID(), first = pen(blank(page), 10, page).ink
        const doc = tablet.document([[page, first]])
        const metadata = join(tablet.live, doc + '.metadata')
        const original = readFileSync(metadata)
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        let scope = '', writes = 0
        intercept(async request => {
            const child = new URL(request.url).pathname.match(/\/v3\/([0-9a-f]{32})\/inventory$/)?.[1]
            if (scope && request.url.includes('/' + scope + '/') && request.method !== 'GET') writes++
            const response = await cloud.fetch(request)
            if (!scope && child && child !== root.key.library) {
                scope = child
                await held
            }
            return response
        })
        const folder = () => {
            const id = crypto.randomUUID()
            writeFileSync(join(tablet.live, id + '.metadata'), encode({
                type: 'CollectionType', parent: '', visibleName: id,
            }))
            return tablet.until('independent folder', async () => {
                await root.pull()
                return root.entries().some(e => e.document === id)
            }, 8000)
        }
        tablet.start({ directory: { ...root.key, from }, sync })
        try {
            await tablet.until('first child inventory', () => !!scope)
            writeFileSync(metadata, encode({ ...JSON.parse(original.toString()), parent: 'trash' }))
            await folder()
        } finally { release() }
        await folder()
        expect(writes).toBe(0)
        expect(root.entries().some(e => e.document === doc)).toBe(false)
        writeFileSync(metadata, original)
        await tablet.until('original notebook visible again', async () => {
            await root.pull()
            return root.entries().some(e => e.document === doc)
        })
        const key = root.entries().find(e => e.document === doc)!.book!
        expect(key.library).toBe(scope)
        const book = peer(key)
        expect(await book.pull()).toEqual([key.revision])
        expect(bytes(book.read(page + '/ink'))).toEqual(bytes(first))
    }), 60_000)

test('registration continues for formatted text and an offline pen across restart while a photo is missing', () =>
    trial(async ({ tablet, peer, sync }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        const page = crypto.randomUUID()
        const { filename, ink } = withImage(page)
        const photo = await Bun.file('fixtures/test-photo.png').bytes()
        const waiting = tablet.document([[page, ink]])
        const path = join(tablet.root, 'history-' + root.key.library + '-' + sync.replica)
        tablet.start({ directory: { ...root.key, from }, sync })
        let waitingScope = ''
        await tablet.until('offline notebook awaiting its image', () => {
            if (!readdirSync(tablet.root).includes(path.split('/').at(-1)!)) return false
            waitingScope = readdirSync(path).find(s => /^[a-f0-9]{32}$/.test(s) && records(join(path, s)) > 0) ?? ''
            return !!waitingScope
        })
        const formatted = await Bun.file('fixtures/format-origin.rm').bytes()
        const text = tablet.document([[page, formatted]])
        const first = blank(page), second = pen(first, 20, page).ink
        const other = tablet.document([[page, first]])
        const listed = (doc: string) => root.entries().find(e => e.document === doc)
        await tablet.until('independent listings', async () => {
            await root.pull()
            return !!listed(text) && !!listed(other)
        })
        expect(listed(waiting)).toBeUndefined()
        const textKey = listed(text)!.book!, penKey = listed(other)!.book!
        const textBook = peer(textKey), penBook = peer(penKey)
        expect(await textBook.pull()).toEqual([textKey.revision])
        expect(textBook.log.pending()).toEqual([])
        expect(bytes(textBook.read(page + '/ink'))).toEqual(bytes(formatted))
        expect(await penBook.pull()).toEqual([penKey.revision])

        // Reopen the incomplete registration alongside an unrelated offline pen.
        await tablet.stop()
        writeFileSync(join(tablet.live, other, page + '.rm'), second)
        tablet.start()
        await tablet.until('independent pen after restart', async () => (await penBook.pull()).length === 2)
        await root.pull()
        expect(listed(waiting)).toBeUndefined()
        const edits = penBook.log.versions()
        expect(penBook.log.changed(edits[1]!)).toEqual([page + '/ink'])
        expect(bytes(penBook.read(page + '/ink', penKey.revision))).toEqual(bytes(first))
        expect(bytes(penBook.read(page + '/ink'))).toEqual(bytes(second))
        expect(readFileSync(join(tablet.live, text, page + '.rm'))).toEqual(bytes(formatted))
        expect(await peer({ library: waitingScope, key: secret() }).pull()).toHaveLength(0)
        writeFileSync(join(tablet.live, waiting, page, filename), photo)
        await tablet.until('completed listing', async () => {
            await root.pull()
            return !!listed(waiting)
        })
        expect(listed(text)!.book).toEqual(textKey)
        expect(listed(other)!.book).toEqual(penKey)
        expect(await textBook.pull()).toEqual([textKey.revision])
        expect(await penBook.pull()).toEqual(edits)
        const key = listed(waiting)!.book!
        expect(key.library).toBe(waitingScope)
        const book = peer(key)
        const versions = await book.pull()
        expect(versions).toHaveLength(2)
        expect(versions[0]).toBe(key.revision)
        expect(book.log.changed(versions[1]!)).toEqual([page + '/' + filename])
        expect(book.read(page + '/' + filename, versions[0])).toBeUndefined()
        expect(bytes(book.read(page + '/ink', versions[0]))).toEqual(bytes(ink))
        expect(bytes(book.read(page + '/ink'))).toEqual(bytes(ink))
        expect(bytes(book.read(page + '/' + filename))).toEqual(bytes(photo))
    }), 60_000)

test('a rejected object upload leaves the old revision live and resumes after a tablet restart', () =>
    trial(async ({ tablet, cloud, peer, sync, intercept }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        const document = crypto.randomUUID(), page = crypto.randomUUID()
        const path = join(tablet.live, document)
        mkdirSync(join(path, page), { recursive: true })
        writeFileSync(path + '.metadata', encode({ type: 'DocumentType', parent: '', visibleName: 'Study' }))
        writeFileSync(path + '.content', encode({ fileType: 'pdf', pages: [page] }))
        writeFileSync(path + '.pdf', '%PDF-1.7\n%%EOF')
        tablet.start({ directory: { ...root.key, from }, sync })
        await tablet.until('PDF listing', async () => {
            await root.pull()
            return root.entries().some(e => e.document === document)
        })
        await tablet.stop()
        const book = peer(root.entries()[0]!.book!)
        const baseline = await book.pull()
        const before = book.log.tag()
        const { filename, ink } = withImage(page, 'jpg')
        const photo = new Uint8Array(5 << 20)
        for (let i = 0; i < photo.length; i += 65536) crypto.getRandomValues(photo.subarray(i, i + 65536))
        photo.set([0xff, 0xd8, 0xff])
        photo.set([0xff, 0xd9], photo.length - 2)
        writeFileSync(join(path, page, filename), photo)
        writeFileSync(join(path, page + '.rm'), ink)
        const history = join(tablet.root, 'history-' + root.key.library + '-' + sync.replica, book.key.library)
        let staged = '', refused = '', resumed = false, refuse = true
        intercept(async request => {
            if (request.method !== 'PUT' || !request.url.includes('/' + book.key.library + '/objects/'))
                return cloud.fetch(request)
            if (refuse && staged && request.url !== staged) {
                refused = request.url
                return Response.json({ reason: 'quota' }, { status: 507 })
            }
            const reply = await cloud.fetch(request)
            if (reply.ok && !staged) staged = request.url
            if (reply.ok && request.url === refused) resumed = true
            return reply
        })
        tablet.start()
        // Check the durable local save separately from staging this split
        // photo. A second attempt at the same piece is not a partial upload.
        await tablet.until('signed local photo', () => records(history) === baseline.length + 1)
        await tablet.until('second object refusal', () => !!refused)
        await tablet.stop()
        expect(await book.pull()).toEqual(baseline)
        expect(book.log.tag()).toBe(before)
        refuse = false
        tablet.start()
        await tablet.until('retried page and photo', async () => (await book.pull()).length > baseline.length)
        await tablet.stop()
        expect(resumed).toBe(true)
        expect(book.log.versions()).toHaveLength(baseline.length + 1)
        expect(bytes(book.read(page + '/ink'))).toEqual(bytes(ink))
        expect(bytes(book.read(page + '/' + filename))).toEqual(bytes(photo))
        expect(book.read(page + '/' + filename, baseline.at(-1))).toBeUndefined()
    }), 60_000)

test('a tablet move keeps editable shapes and a new tablet ID needs explicit recovery', () =>
    trial(async ({ tablet, peer, sync }) => {
        const api = peer().api
        const library = await Library.create(sync.relay, async () => api, new MemoryStorage())
        try {
            const folder = await library.createItem('folder', 'Projects')
            const source = await library.createItem('notebook', 'Design')
            const { book, tip, library: scope } = await library.open(source)
            const [page] = await book.pages(tip) as [string]
            try {
                await book.saveOps(tip, page, [{
                    type: 'upsert-shape', parts: [{ partKey: 'glyph:0', strokes: [{ color: 'black',
                        points: [{ x: 3, y: 10, speed: 0, width: 20, direction: 0, pressure: 128 }] }] }],
                    shape: { shapeId: 'label', kind: 'text', props: { text: 'I' }, x: 3, y: 10, rotation: 0,
                        renderRevision: 'a', version: { ts: 1, actor: 'browser' } },
                }])
                expect(await book.syncEditor()).toEqual([])
            } finally { book.close() }
            const listing = library.list().find(item => item.document === source)!
            const browser = await library.duplicateItem(source, listing.listingRevision, 'Browser copy')
            tablet.start(library.tabletProfile(sync.token))
            const metadata = join(tablet.live, source + '.metadata')
            await tablet.until('both documents and folder to install', async () =>
                await Bun.file(metadata).exists() && await Bun.file(join(tablet.live, browser + '.metadata')).exists() &&
                await Bun.file(join(tablet.live, folder + '.metadata')).exists())
            await tablet.stop()
            const native = readFileSync(join(tablet.live, source, page + '.rm'))
            const copy = await library.open(browser)
            try {
                const [sheet] = await copy.book.pages(copy.tip)
                expect(readFileSync(join(tablet.live, browser, sheet + '.rm'))).toEqual(native)
                expect(readdirSync(join(tablet.live, browser))).not.toContain('origin')
            } finally { copy.book.close() }

            // Only the metadata changes for a move. A separate notebook
            // carries new file and sheet IDs but the same projected ink.
            writeFileSync(metadata, encode({ ...await Bun.file(metadata).json(), parent: folder, lastModified: String(Date.now()) }))
            const sheet = crypto.randomUUID()
            const target = tablet.document([[sheet, native]], { visibleName: 'Design', parent: folder })
            const content = readFileSync(join(tablet.live, source + '.content'), 'utf8').replaceAll(page, sheet)
            writeFileSync(join(tablet.live, target + '.content'), content)
            tablet.start()
            await tablet.until('move and independent copy to sync', async () => {
                await library.refresh()
                return library.list().filter(i => [target, source].includes(i.document) && i.metadata.parent === folder).length === 2
            })
            await tablet.stop()
            const moved = await library.open(source)
            try {
                expect(moved.library).toBe(scope)
                expect((await moved.book.page(moved.tip, page)).overlay.shapes[0]?.state).toBe('live')
                expect(moved.book.pageVersions(moved.tip, page).length).toBeGreaterThanOrEqual(2)
            } finally { moved.book.close() }
            const before = await library.open(target)
            try {
                expect(before.library).not.toBe(scope)
                expect((await before.book.page(before.tip, sheet)).overlay.shapes).toHaveLength(0)
                expect(await library.originalHistory(target, before.book, before.tip, sheet)).toBeUndefined()
            } finally { before.book.close() }
            const checked = await library.recoverShapes(source, target)
            await library.recoverShapes(source, target, checked)
            const recovered = await library.open(target)
            try {
                expect((await recovered.book.page(recovered.tip, sheet)).overlay.shapes[0]?.state).toBe('live')
                expect((await library.originalHistory(target, recovered.book, recovered.tip, sheet))?.document).toBe(source)
                expect(bytes(await recovered.book.read(recovered.tip, sheet + '/ink'))).toEqual(native)
            } finally { recovered.book.close() }
        } finally { library.close() }
    }), 60_000)

for (const mode of ['native only', 'stock timestamp', 'stock pen', 'unsent edit'] as const) {
    test('reinstall keeps editable history with ' + mode, () =>
        trial(async ({ tablet, cloud, peer, sync, intercept }) => {
            const api = peer().api
            const library = await Library.create(sync.relay, async () => api, new MemoryStorage())
            const fresh = new Tablet()
            try {
                const doc = await library.createItem('notebook', 'Design')
                const { book, tip, library: scope } = await library.open(doc)
                const [page] = await book.pages(tip) as [string]
                const add = async (shapeId: string, x: number) => {
                    await book.saveOps(book.editorTip(), page, [{
                        type: 'upsert-shape', parts: [{ partKey: 'glyph:0', strokes: [{ color: 'black',
                            points: [{ x, y: 10, speed: 0, width: 20, direction: 0, pressure: 128 }] }] }],
                        shape: { shapeId, kind: 'text', props: { text: 'I' }, x, y: 10, rotation: 0,
                            renderRevision: 'a', version: { ts: x, actor: 'browser' } },
                    }])
                    expect(await book.syncEditor()).toEqual([])
                }
                const hasPen = mode === 'unsent edit' || mode === 'stock pen'
                const sheet = (device: Tablet) => join(device.live, doc, page + '.rm')
                try {
                    const second = crypto.randomUUID()
                    const reordered = mode === 'stock timestamp' || mode === 'stock pen'
                    if (reordered) {
                        await book.saveOrder(book.editorTip(), [page, second], { add: second })
                        expect(await book.syncEditor()).toEqual([])
                    }
                    await add('earlier', 12)
                    const earlier = bytes(await book.read(book.editorTip(), page + '/ink'))
                    const profile = library.tabletProfile(sync.token)
                    tablet.start(profile)
                    await tablet.until('initial install', () => Bun.file(join(tablet.live, doc + '.metadata')).exists())
                    await tablet.stop()
                    expect(readFileSync(sheet(tablet))).toEqual(earlier)
                    let device = fresh
                    if (mode === 'unsent edit') {
                        device = tablet
                        let blocked = false
                        intercept(async request => {
                            if (request.url.endsWith('/' + scope + '/append')) {
                                blocked = true
                                return new Response(null, { status: 503 })
                            }
                            return cloud.fetch(request)
                        })
                        tablet.start()
                        writeFileSync(sheet(tablet), pen(earlier, 87, crypto.randomUUID()).ink)
                        await tablet.until('durable offline edit', () => blocked)
                        await tablet.stop()
                        intercept(async request => cloud.fetch(request))
                    } else {
                        // A stock download includes the native document, not the Weft journal.
                        cpSync(tablet.live, fresh.live, { recursive: true })
                        expect(readdirSync(fresh.root)).toEqual(['tablet'])
                        if (mode === 'stock pen') {
                            writeFileSync(sheet(fresh), pen(earlier, 87, crypto.randomUUID()).ink)
                        }
                        if (mode === 'stock timestamp' || mode === 'stock pen') {
                            const catalog = join(fresh.live, doc + '.content')
                            writeFileSync(catalog, encode({ ...await Bun.file(catalog).json(), lastOpenedPage: 1 }))
                            const path = join(fresh.live, doc + '.metadata')
                            writeFileSync(path, encode({ ...await Bun.file(path).json(), lastOpened: String(Date.now()) }))
                        }
                    }
                    if (reordered) {
                        // The newer order has identical native sheets but was
                        // never observed by this stock copy.
                        await book.saveOrder(book.editorTip(), [second, page])
                        expect(await book.syncEditor()).toEqual([])
                    }
                    await add('later', 39)
                    const latest = bytes(await book.read(book.editorTip(), page + '/ink'))
                    const replacement = await cloud.store.mintDeviceToken(user, 'reconnected')
                    if (device === fresh) fresh.start(library.tabletProfile(replacement))
                    else tablet.start({ ...profile, sync: { ...profile.sync, token: replacement } })
                    await device.until('signed history to reconcile', () => {
                        const current = readFileSync(sheet(device))
                        return hasPen ? [12, 39, 87].every(x => marks(current).includes(x)) : current.equals(latest)
                    })
                    await device.until('native save to reach the relay', async () => {
                        await book.syncEditor()
                        return !hasPen || marks(await book.read(book.editorTip(), page + '/ink')).includes(87)
                    })
                    await device.stop()
                    const installed = readFileSync(sheet(device))
                    if (hasPen) expect(marks(installed).sort((a, b) => a - b)).toEqual([12, 39, 87])
                    else expect(installed.equals(latest)).toBe(true)
                    if (reordered) expect(await book.pages(book.editorTip())).toEqual([second, page])
                    const restored = await book.page(book.editorTip(), page)
                    expect(restored.overlay.shapes.map(shape => [shape.shapeId, shape.state]).sort()).toEqual([
                        ['earlier', 'live'], ['later', 'live'],
                    ])
                    const history = book.pageVersions(book.editorTip(), page)
                    expect(history.length).toBeGreaterThanOrEqual(3)
                    const versions = await Promise.all(history.map(async ({ id }) => {
                        const raw = await book.read(id, page + '/ink')
                        return raw && bytes(raw).equals(earlier)
                    }))
                    expect(versions).toContain(true)
                    if (hasPen) expect(marks(await book.read(book.editorTip(), page + '/ink')).sort()).toEqual([12, 39, 87])
                    expect(library.list().filter(d => d.document === doc)).toHaveLength(1)
                } finally { book.close() }
            } finally { await fresh.close(); library.close() }
        }), 60_000)
}

test('a fresh profile restores native pages inside the original folder and validates its replacement', () =>
    trial(async ({ tablet, cloud, peer, sync }) => {
        const root = peer(), book = peer()
        const document = crypto.randomUUID(), folder = crypto.randomUUID(), page = crypto.randomUUID()
        const ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        const metadata = { type: 'DocumentType', visibleName: 'Plans', parent: folder }
        const content = { formatVersion: 2, fileType: 'notebook', cPages: {
            uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }],
        } }
        const revision = await book.publish([
            ['document', Buffer.from(document)], ['metadata', encode(metadata)], ['content', encode(content)], [page + '/ink', ink],
        ])
        const entries = [
            { document: folder, metadata: JSON.stringify({ type: 'CollectionType', parent: '', visibleName: 'Design' }) },
            { document, metadata: JSON.stringify(metadata), book: { ...book.key, revision, kind: 'notebook' } },
        ].sort((a, b) => a.document.localeCompare(b.document))
        const from = await root.publish([['directory', encode(entries)]])
        const profile = { directory: { ...root.key, from }, sync }
        writeFileSync(tablet.config, encode(profile), { mode: 0o600 })
        const check = (candidate: typeof profile) => {
            const next = join(tablet.root, 'new')
            writeFileSync(next, encode(candidate), { mode: 0o600 })
            return Bun.spawnSync([daemon, '--check-encrypted-profile', next, '--cloud-config', tablet.config])
        }
        const replacement = await cloud.store.mintDeviceToken(user, 'reconnect')
        expect(check({ ...profile, sync: { ...sync, token: replacement } }).stdout.toString().trim()).toBe('weft-encrypted-profile=v1')
        expect(check({ ...profile, sync: { ...sync, replica: id() } }).exitCode).toBe(78)
        expect(readdirSync(tablet.root).some(f => f.startsWith('history-'))).toBe(false)
        tablet.start()
        const published = join(tablet.live, document + '.metadata')
        await tablet.until('initial installation', () => Bun.file(published).exists())
        expect((await Bun.file(published).json()).parent).toBe(folder)
        expect((await Bun.file(join(tablet.live, folder + '.metadata')).json()).visibleName).toBe('Design')
        const pageFile = join(tablet.live, document, page + '.rm')
        expect(bytes(await Bun.file(pageFile).bytes())).toEqual(bytes(ink))
        await tablet.stop()
        const prior = join(tablet.root, 'old-cloud.json')
        const oldConfig = encode({ url: sync.relay, token: 'chd_' + id() })
        writeFileSync(prior, oldConfig, { mode: 0o600 })
        expect(Bun.spawnSync([daemon, '--check-encrypted-profile', tablet.config, '--cloud-config', prior]).exitCode).toBe(78)
        expect(bytes(await Bun.file(prior).bytes())).toEqual(bytes(oldConfig))
        expect(bytes(await Bun.file(pageFile).bytes())).toEqual(bytes(ink))
    }), 60_000)

test('Free checks a new registration before sending its next pen save without waiting for idle', () =>
    trial(async ({ tablet, cloud, peer, sync, intercept }) => {
        const root = peer()
        const from = await root.publish([['directory', encode([])]])
        // Keep the author table stable for the exact-byte assertion.
        const page = crypto.randomUUID(), author = page
        const first = pen(blank(page), 10, author).ink
        const doc = tablet.document([[page, first]])
        const path = join(tablet.live, doc, page + '.rm')
        const waiting = crypto.randomUUID()
        tablet.document([[waiting, withImage(waiting).ink]])
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        let checks = 0, uploads = 0
        intercept(async request => {
            if (request.url.endsWith('/append') && !request.url.endsWith('/' + root.key.library + '/append')) uploads++
            const response = await cloud.fetch(request)
            if (request.url.endsWith('/window')) {
                checks++
                await held
            }
            return response
        })
        tablet.start({ directory: { ...root.key, from }, sync })
        const second = pen(first, 20, author).ink
        try {
            await tablet.until('healthy registration', async () => {
                await root.pull()
                return root.entries().some(entry => entry.document === doc)
            })
            writeFileSync(path, second)
            await tablet.until('fresh policy for registered book', () => checks > 0, 3500)
            await Bun.sleep(400)
            expect(uploads).toBe(1) // No writer may use the missing or in-flight grant.
        } finally { release() }
        const book = peer(root.entries().find(entry => entry.document === doc)!.book!)
        await tablet.until('first pen after registration', async () => (await book.pull()).length === 2, 4000)
        const third = pen(second, 30, author).ink
        writeFileSync(path, third)
        await tablet.until('second pen without another survey', async () => (await book.pull()).length === 3, 4000)
        expect(marks(book.read(page + '/ink')).sort((a, b) => a - b)).toEqual([10, 20, 30])
        expect(readFileSync(path)).toEqual(bytes(third))
        expect(checks).toBe(1)
        expect(uploads).toBe(3)
    }, true), 30_000)

test('Free keeps a deferred notebook on the tablet and returns it alongside verified history', () =>
    trial(async ({ tablet, peer, sync, snapshot }) => {
        const root = peer(), prior = peer()
        const page = crypto.randomUUID(), document = crypto.randomUUID()
        const ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        const old = { lastOpened: String(Date.now() - 60 * 86_400_000) }
        const metadata = { type: 'DocumentType', visibleName: 'Prior', parent: '', ...old }
        const content = { formatVersion: 2, fileType: 'notebook', cPages: {
            uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }],
        } }
        const revision = await prior.publish([
            ['document', Buffer.from(document)], ['metadata', encode(metadata)], ['content', encode(content)], [page + '/ink', ink],
        ])
        const from = await root.publish([['directory', encode([{
            document, metadata: JSON.stringify(metadata), book: { ...prior.key, revision, kind: 'notebook' },
        }])]])
        await snapshot()
        const deferred = tablet.document([[page, ink]], old)
        const current = tablet.document([[page, ink]], { lastOpened: String(Date.now()) })
        const listing = (doc: string) => root.entries().find(e => e.document === doc)?.book
        const query = async (request?: string) => {
            await root.pull()
            const result = await (await root.call('window', { head: root.log.tag(), request })).json()
            return new Map<string, string>(result.status)
        }
        tablet.start({ directory: { ...root.key, from }, sync })
        await tablet.until('recent notebook registration', async () => {
            await root.pull()
            return !!listing(current) && !!listing(deferred)
        })
        const cold = peer(listing(deferred)!)
        const active = peer(listing(current)!)
        await tablet.until('verified offload', async () => {
            const state = await query()
            return state.get(prior.key.library) === 'tablet' && state.get(cold.key.library) === 'tablet'
        })
        await tablet.stop()
        await active.pull()
        expect(bytes(active.read(page + '/ink'))).toEqual(bytes(ink))
        expect(bytes(await Bun.file(join(tablet.live, deferred, page + '.rm')).bytes())).toEqual(bytes(ink))
        for (const book of [prior, cold]) {
            const scope = book.key.library
            expect((await query(scope)).get(scope)).toBe('requested')
        }
        tablet.start()
        // The first survey accepts the requests. The next one checks the
        // proof, which can still be busy during repair. Allow a missed
        // ten-second survey without restarting the tablet or requesting again.
        await tablet.until('all requested histories restored', async () => !(await query()).size, 40_000)
        for (const book of [prior, cold]) {
            const versions = await book.pull()
            expect(versions).toContain(listing(book === prior ? document : deferred)!.revision)
            expect(bytes(book.read(page + '/ink'))).toEqual(bytes(ink))
        }
    }, true), 90_000)

test('a restored writer counter cannot conceal a second signed save or stop another notebook', () =>
    trial(async ({ tablet, peer, sync, cloud, intercept }) => {
        const first = peer(), second = peer()
        const page = crypto.randomUUID(), original = blank(page)
        const document = tablet.document([[page, original]])
        const local = join(tablet.live, document, page + '.rm')
        const dir = join(tablet.root, 'history-' + first.key.library)
        const encrypted = [{ document, ...first.key }]
        tablet.start({ encrypted })
        await tablet.until('initial journal', () => records(dir) === 1)
        await tablet.stop()
        const backup = ['journal.v3', 'saves.v3'].map(file => [join(dir, file), readFileSync(join(dir, file))] as const)
        writeFileSync(local, pen(original, 15, page).ink)
        tablet.start({ encrypted, sync })
        await tablet.until('first publication', async () => (await first.pull()).length === 2)
        await tablet.stop()
        const remote = first.log.versions()[1]!

        // An in-place rewind evades ordinary directory identity detection.
        for (const [path, data] of backup) writeFileSync(path, data)
        writeFileSync(local, pen(original, 25, page).ink)
        tablet.start({ encrypted })
        await tablet.until('restored local edit', () => records(dir) === 2)
        await tablet.stop()
        let inspected = false
        intercept(async req => {
            if (req.url.endsWith('/' + first.key.library + '/read') && (await req.clone().json()).headers) inspected = true
            return cloud.fetch(req)
        })
        const independent = tablet.document([[page, pen(original, 35, page).ink]])
        tablet.start({ encrypted: [...encrypted, { document: independent, ...second.key }], sync })
        await tablet.until('signed conflict evidence', () => Bun.file(join(dir, '.pending-conflict-' + remote)).exists())
        await tablet.until('independent upload', async () => !!(await second.pull()).length)
        expect(inspected).toBe(true)
        expect(marks(second.read(page + '/ink'))).toEqual([35])
        expect((await first.pull()).length).toBe(2)
        expect(marks(first.read(page + '/ink'))).toEqual([15])
        expect(marks(await Bun.file(local).bytes())).toEqual([25])
    }), 60_000)

async function checkpointBook(root: Peer, book: Peer, document: string, page: string, ink?: Uint8Array, edits = 4) {
    const metadata = { type: 'DocumentType', visibleName: 'Checkpoint', parent: '' }
    const content = { formatVersion: 2, fileType: 'notebook', cPages: {
        uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }],
    } }
    const files: [string, Uint8Array][] = [
        ['document', Buffer.from(document)], ['metadata', encode(metadata)], ['content', encode(content)],
    ]
    if (ink) files.push([page + '/ink', ink])
    const revision = await book.publish(files)
    // These inline content edits exceed the 1 MiB threshold before 256
    // saves. Generic api/* test keys have no native file destination.
    for (let i = 0; i < edits; i++) {
        const extraMetadata = Object.fromEntries(Array.from({ length: 12 }, (_, n) =>
            ['field-' + n, Buffer.from(crypto.getRandomValues(new Uint8Array(24 << 10))).toString('base64')]))
        await book.publish([['content', encode({ ...content, extraMetadata })]])
    }
    const before = await book.inventory()
    const from = await root.publish([['directory', encode([{
        document, metadata: JSON.stringify(metadata), book: { ...book.key, revision, kind: 'notebook' },
    }])]])
    return { before, from }
}

async function openCheckpoint(fresh: Peer, id: string) {
    const manifest = await (await fresh.call('objects/' + id)).bytes()
    fresh.objects.add(id, manifest)
    const pieces = fresh.log.checkpoint_objects(id, manifest)
    for (const piece of pieces) fresh.objects.add(piece, await (await fresh.call('objects/' + piece)).bytes())
    fresh.log.resume(id, fresh.objects)
    return pieces
}

test('idle tablets compare the same saves and publish a reusable checkpoint only once', () =>
    trial(async ({ cloud, tablet, peer, sync, intercept }) => {
        const root = peer(), book = peer()
        const document = crypto.randomUUID(), page = crypto.randomUUID()
        const ink = pen(blank(page), 45, page).ink
        const { before, from } = await checkpointBook(root, book, document, page, ink)
        await book.call('agreement', JSON.parse(book.log.agreement(secret(), before.generation)))
        let reports = '', checkpoints = 0, published = '', reopened = false, expired = false
        const retired = 'ee'.repeat(32)
        intercept(async req => {
            const op = req.url.split('/' + book.key.library + '/')[1]
            if (op === 'agreement') reports = await req.clone().text()
            if (op === 'objects/' + published && req.method === 'GET') reopened = true
            if (op === 'objects/' + retired && req.method === 'GET') {
                expired = true
                return new Response('', { status: 404 })
            }
            const output = await cloud.fetch(req)
            // Retention can remove the first listed manifest before the
            // tablet fetches it. The remaining snapshot is still current.
            if (published && op === 'inventory' && output.ok) {
                const inventory = await output.json() as { checkpoints: string[] }
                inventory.checkpoints.unshift(retired)
                return Response.json(inventory)
            }
            if (op === 'checkpoints' && output.ok) checkpoints++
            return output
        })
        tablet.start({ directory: { ...root.key, from }, sync })
        await tablet.until('idle checkpoint', () => checkpoints > 0, 45_000)
        await tablet.stop()
        expect(checkpoints).toBe(1)
        const after = await book.inventory()
        expect(after.tag).toBe(before.tag)
        expect(after.checkpoints).toHaveLength(1)
        published = after.checkpoints[0]!
        const fresh = peer(book.key)
        await openCheckpoint(fresh, published)
        expect(fresh.log.tag()).toBe(before.tag)
        expect(fresh.log.state_hash()).toBe(book.log.state_hash())
        expect(marks(fresh.read(page + '/ink'))).toEqual([45])
        expect(['equal', 'normalized']).toContain(fresh.log.compare(reports))
        expect((await peer(book.key).pull()).length).toBe(5)
        tablet.start()
        await tablet.until('existing checkpoint checked after restart', () => reopened, 40_000)
        expect(expired).toBe(true)
        await Bun.sleep(350)
        expect(checkpoints).toBe(1)
        expect(marks(readFileSync(join(tablet.live, document, page + '.rm')))).toEqual([45])
    }), 105_000)

// Frozen prior-reader saves of format-origin.rm (right origin 1:301)
// followed by format-origin-reopened.rm. The old signed checkpoint
// projects 637 bytes. Replaying those same two saves yields 604.
for (const scenario of ['small', 'large', 'concurrent'] as const)
test(`idle tablets replace an obsolete formatting checkpoint once with ${scenario} history`, () =>
    trial(async ({ cloud, tablet, peer, sync, intercept }) => {
        // One inline content edit keeps the competing writer below both
        // checkpoint thresholds but gives the directory time to load before
        // local replay. That path can restart without an initial exchange.
        const edits = { small: 0, large: 4, concurrent: 1 }[scenario]
        const old = JSON.parse(readFileSync(new URL('./previous-format.fixture.json', import.meta.url), 'utf8')) as {
            saves: unknown[]; checkpoint: string; parts: Record<string, string>
        }
        const root = peer(), book = peer({ library: '3d'.repeat(16), key: '3e'.repeat(32) })
        const document = crypto.randomUUID(), page = '11111111-1111-1111-1111-111111111111'
        const ink = page + '/ink'
        const rejected = peer(book.key)
        for (const [id, data] of Object.entries(old.parts)) rejected.objects.add(id, Buffer.from(data, 'base64'))
        expect(() => rejected.log.resume(old.checkpoint, rejected.objects)).toThrow('Read the original saves for this version')
        expect(rejected.log.versions()).toHaveLength(0)
        await book.call('append', { saves: old.saves })
        expect(await book.pull()).toHaveLength(2)
        const want = JSON.parse(book.log.have())
        const originals = async () => (await (await book.call('read', { want })).json() as { saves: unknown[] }).saves
        const rows = await originals()
        expect(rows).toHaveLength(2)
        expect(rows).toEqual(expect.arrayContaining(old.saves))
        const projected = bytes(book.read(ink))
        expect(projected).toHaveLength(604)

        const { before, from } = await checkpointBook(root, book, document, page, undefined, edits)
        expect(book.log.count()).toBe(3 + edits)
        // A lone tablet also needs to recover. The small book has no
        // comparison from a second device even after a successful retry.
        if (scenario !== 'small') await book.call('agreement', JSON.parse(book.log.agreement(secret(), before.generation)))
        // Stage the historical ciphertext on the real relay. A new transport
        // signature leaves its original encrypted summary and receipts intact.
        const stage = async (id: string, parts: Map<string, Uint8Array>) => {
            const url = 'http://127.0.0.1:' + cloud.port + '/api/encrypted/v3/' + book.key.library + '/'
            const headers = { 'x-device-token': sync.token }
            for (const [name, body] of parts) {
                const result = await fetch(url + 'objects/' + name, { method: 'PUT', headers, body: bytes(body) })
                if (!result.ok) throw Error('Object staging failed with status ' + result.status)
            }
            const refs = [...parts.keys()].filter(key => key !== id).sort()
            const result = await fetch(url + 'checkpoints', {
                method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
                body: JSON.stringify(manifest(identity(), book.key.library, id, refs)),
            })
            if (!result.ok) throw Error('Checkpoint publication failed with status ' + result.status)
        }
        await stage(old.checkpoint, new Map(Object.entries(old.parts).map(([key, data]) => [key, Buffer.from(data, 'base64')])))
        expect((await book.inventory()).checkpoints).toEqual([old.checkpoint])
        // A usable second candidate would otherwise suppress replacement
        // until the next threshold. Only the stale candidate should be read.
        const fallback = book.log.checkpoint(secret(), 0), other = JSON.parse(fallback.info()).id
        const blobs = fallback.blobs()
        const parts = new Map(blobs.ids().map(id => [id, blobs.take(id)]))
        blobs.free()
        let obsolete = 0, reused = 0, uploads = 0, published = '', reopened = false
        let blocked = scenario !== 'concurrent', fault = false
        const expired = 'ee'.repeat(32)
        const attempts: [string | null, number][] = []
        const outstanding = new Set<string>()
        intercept(async req => {
            const op = req.url.split('/' + book.key.library + '/')[1]
            if (op === 'agreement' && scenario === 'small' && blocked) {
                fault = true
                return new Response('', { status: 409 })
            }
            if (op?.startsWith('objects/') && req.method === 'PUT') uploads++
            if (op?.startsWith('objects/') && req.method === 'GET') {
                const id = op.slice('objects/'.length)
                if (id === old.checkpoint) obsolete++
                if (id === expired) {
                    fault = true
                    return new Response('', { status: 404 })
                }
                if (id === other && scenario !== 'concurrent') {
                    reused++
                    return new Response(bytes(parts.get(id)))
                }
            }
            if (op === 'checkpoints' && scenario === 'concurrent' && !attempts.length) {
                // A different client finished its upload first. The save tag
                // alone cannot distinguish the two publications.
                await stage(other, parts)
            }
            const output = await cloud.fetch(req)
            if (op === 'checkpoints') attempts.push([req.headers.get('if-match'), output.status])
            if (op === 'inventory' && output.ok) {
                const inventory = await output.json() as { checkpoints: string[] }
                if (blocked && scenario === 'large') inventory.checkpoints.unshift(expired)
                if (inventory.checkpoints[0] === old.checkpoint && scenario !== 'concurrent') inventory.checkpoints.push(other)
                return Response.json(inventory)
            }
            if (op?.startsWith('objects/') && req.method === 'GET' && output.ok) {
                const id = op.slice('objects/'.length)
                if (id === published) reopened = true
                outstanding.delete(id)
            }
            return output
        })
        tablet.start({ directory: { ...root.key, from }, sync })
        if (blocked) {
            await tablet.until('failed agreement or vanished latest manifest', () => fault, 45_000)
            await Bun.sleep(1000)
            await tablet.stop()
            expect(uploads).toBe(0)
            expect(attempts).toEqual([])
            expect((await book.inventory()).checkpoints).toEqual([old.checkpoint])
            blocked = false
            obsolete = 0
            tablet.start()
        }
        await tablet.until('replacement published from original saves', () => attempts.length > 0, 45_000)
        expect(attempts).toEqual([[before.tag + ':' + old.checkpoint, scenario === 'concurrent' ? 412 : 200]])
        await tablet.stop()
        const after = await book.inventory()
        expect(after.tag).toBe(before.tag)
        expect(after.have).toEqual(before.have)
        published = after.checkpoints[0]!
        if (scenario === 'concurrent') expect(published).toBe(other)
        else expect([old.checkpoint, other]).not.toContain(published)
        expect(after.checkpoints).toEqual([published, old.checkpoint])
        const fresh = peer(book.key)
        for (const id of await openCheckpoint(fresh, published)) outstanding.add(id)
        const replay = peer(book.key)
        expect(await replay.pull()).toEqual(book.log.versions())
        expect(fresh.log.versions()).toEqual(book.log.versions())
        expect(fresh.log.state_hash()).toBe(replay.log.state_hash())
        expect(bytes(fresh.read(ink))).toEqual(projected)
        expect(bytes(replay.read(ink))).toEqual(projected)
        tablet.start()
        await tablet.until('replacement checked after restart', () => reopened && !outstanding.size, 40_000)
        const path = join(tablet.live, document, page + '.rm')
        expect(readFileSync(path)).toEqual(projected)
        const next = pen(projected, 77, page).ink
        await book.publish([[ink, next]])
        await tablet.until('new stroke installed after restart', () => marks(readFileSync(path)).includes(77))
        expect(readFileSync(path)).toEqual(bytes(book.read(ink)))
        expect(obsolete).toBe(1)
        expect(reused).toBe(0)
        expect(attempts).toHaveLength(1)
        expect(await originals()).toEqual(rows)
        expect((await book.inventory()).checkpoints).toEqual([published, old.checkpoint])
    }), 140_000)

// Captured by cfc14857's Journal. Saves 0 and 1 are the original blank
// notebook and tablet attachment. Save 2 changes the template remotely, 3
// rotates the key. The tablet's disconnected rename is a separate save.
const previous = [
    'ASkGK5Fd33+Kx2uCWJX7SUt3FVkkLrfL9tBeOERjZ4Dw3AXs6IExd2Nl7v3KAmi5kuDeAF/MSTLPBJnvp3na3viTPj9tf2ZtWTDGjr6wEFE4C1I6zXhDo3R5VeJmyhSwwOJBGb6BzUMY10kbCSpr5n2FvQTDwvnU5UivQsU4TgKEfUiW+Cfc3YygziJU84e2Wqp3wkI6g1hiRjubrviy7p/QVFbqRMt1BiCc0mNm7BWNb+3fBIQpaPB3w/9OtOmkOhKw4preWmWa21IVLUzu0cyAXL9ytAs1W+z0jVI2lrpb4zNMT68EF8fRTHQ24UvUB4CA8P60m0EgLDvkwhs08hpJ+mYqEdofXyNLE0qRFI+R8YHNLxQMG2NZJOf45n1naFJ91LR0RAXY5s0Oien0ge/CVHw+CQNSAL1L9WtK4IUnjiJYdJ5mL4T1DMF5IgHPbybbk+ZBZzpqEBIa9sJWDJTaQW1uDv+bVVXcWBbWmvbrMKyaHYT9bjuf4qFplVF/R4y49RyYHlMG+YZCOuy/RieeleUmcMV7GHGk90t22Uic19Zxyfl0EExxDCUCzQzXtq1lOrLWo+prJI0QYultxPCVqnAjwGQigv60k5PL2bBF/n58a3Z4bIJGWeHSIWSPbxohHvE1NfZCYRu1Zk7Wx5P82Au+1p19bq+LtqOLMtrZ7zGCqgoNObdubxzMhDVJSi4VsVtEuzyYevUtPVNpWq4qwbbSBmLCHj6xOtYzrQGQGeY8q9BOhBQ28bE032jHxTN+KJM2uZLy0q9K',
    'AeBonC6vLHprorb0wMq/EppeyQ2rQJdy1uKtEzBZtkhzz2AALx31o43aDSWePxDkEEXb5/3qSYiiWzCLVlTY3MvIqjx/faaziVr38pKRfBfQNfJojcsOHk/k7fwfoaqPOcniee+xCweN80ZScBevDPQso5IBwVyzRDIhlc7/33V8JRQGGQsRWMgKaA5+Cg==',
    'AT/wWqQXzIjsSSSMf+kPgyRDd0pDmjpXeqUNdkZeEHNUqghp6VdYFMrPqqNPVuivqJrj4e6yMOWEmHQq2RDheVcwp6c0SRL2mtDKX9SiXZ10X9Mpm79KxkxFtkDEgP4P+oZRwZRZjlBo7LwY453C8ktODzr04bjVVF/cUiNt3FZKInfr37oZ0anVwT8ZW3PqBws+m7qyYg//2gQ4J/GLEBxwAHVMQAKPIltfP33zn8wBif/oNqEMq9bMOnQp2MDZlSk=',
    'AqpYBfokFAYAZ0KaFiM0UbZYobUbnUwEBABsoepRKnEvF8r7lnqYLAt6rQJVdHU4iQI8pTlP7YetOC6s0CPaStM8i0/bUTQTeC+Mk8+zdgVX2TcVcxLIWVrx6WMAAjRptvALpX++kC+U1qpZJOV9D/Jb4gBcS/PxOyh+I50/Txc6QgnBA8Al4OnauVVjYYLtS74jbwR7skOb0AE1coU=',
    'ARPvS7csMF4MviyI+rspsyHGx4EB2EE1H5bMtNOeFtBtPCgXl4Hoam/K0gEiyTSShyG8hO/9yZgDsWbkSiAWDq9DxN6QpX2a+kwcXH0wxyES2o2qru0RL1U9x5LCLaLL11roP9wI8+pYKWCo704uf51DwuPoV9+/nNcP0qm6I5W4oJ64DPUyvHh4b/fHAYHj2a+qCxnCWAw3vrAV7xqXWoMVsGorbsO/OveKk0oEMpfOdPPki3pyi8smA92VRbAYHU55tHxGy6X+TGHY3uHmzcPqEDYZLna4fYRP2V9i3MbHZDo='
].map(s => Buffer.from(s, 'base64'))
const upgradedKey = '0202020202020202020202020202020202020202020202020202020202020202.2f8c64de4fad8e331a5057ddd780abbbc3a24d3efa81f8eac66ffc3cec925e718246793e62023cf0f45be5d4ca1494f83c9d843d27121d776012c58fab1d815f'

for (const condition of ['no pin', 'a refreshed profile', 'an older key', 'an incorrect replacement key']) {
    test('an attached v2 journal checks the old relay suffix after restart with ' + condition, () =>
        trial(async ({ cloud, tablet, sync, peer, intercept, db }) => {
            const document = '00000000-1111-2222-3333-444444444444'
            const page = '00000000-1111-2222-3333-444444444445'
            const library = '01'.repeat(16), replica = '02'.repeat(16), oldKey = '02'.repeat(32)
            const ids = previous.map(packet => Bun.SHA256.hash(packet, 'hex'))
            const rotated = condition !== 'no pin'
            const key = rotated ? upgradedKey : oldKey
            const profile = {
                encrypted: [{ document, library, key }],
                sync: { ...sync, replica, ...(rotated && { from: ids[0] }) },
            }
            const history = join(tablet.root, 'history-' + library + (rotated ? '-' + replica : ''))
            mkdirSync(history, { mode: 0o700 })
            for (const [slot, i] of [0, 1, 4].entries()) {
                writeFileSync(join(history, String(slot).padStart(16, '0') + '.' + ids[i]), previous[i]!)
            }
            const doc = join(tablet.live, document)
            mkdirSync(doc)
            writeFileSync(doc + '.content', encode({ fileType: 'notebook', pages: [page] }))
            writeFileSync(doc + '.metadata', encode({ type: 'DocumentType', visibleName: 'Later', parent: '' }))
            writeFileSync(join(doc, page + '.rm'), blank(page))

            for (let i = 0; i < (rotated ? 4 : 3); i++) {
                const parent = i === 0 ? 'new' : ids[i === 3 ? 2 : 0]!
                await db.sql`INSERT INTO legacy_ciphertext VALUES
                    (${user},${library},${i + 1},${i === 1 ? replica : library},${parent},${ids[i]!},${previous[i]!})`
            }
            // A parallel conversion may already have put a matching prefix
            // into v3. That receipt alone must not retire the import check.
            const remote = peer({ library, key })
            if (!rotated) {
                using vault = Vault.from_hex(library, key)
                using old = new PreviousLog(vault)
                for (const i of [0, 1]) {
                    old.ingest(ids[i]!, previous[i]!, i ? replica : library, i ? ids[0]! : 'new', true)
                }
                old.convert(0)
                const saves = []
                for (;;) {
                    using out = old.take()
                    if (!out) break
                    saves.push(JSON.parse(out.save()))
                }
                await remote.call('append', { saves })
            }

            let blocked = true, requests = 0, uploads = 0
            intercept(async req => {
                const url = new URL(req.url)
                if (url.pathname.endsWith('/append')) uploads++
                if (!url.pathname.endsWith('/import')) return cloud.fetch(req)
                expect(url.searchParams.get('library')).toBe(library)
                requests++
                if (blocked && !rotated) return new Response('', { status: 503 })
                const response = await cloud.fetch(req)
                if (blocked && condition === 'a refreshed profile') {
                    const body = await response.json() as { rows: unknown[] }
                    body.rows.pop() // Missing proof of the new key.
                    return Response.json(body)
                }
                return response
            })
            let candidate = key
            if (condition === 'an older key') candidate = oldKey
            if (condition === 'an incorrect replacement key') candidate = key.slice(0, -64) + 'ab'.repeat(32)
            tablet.start({ ...profile, encrypted: [{ document, library, key: candidate }] })
            await tablet.until('the old archive request', () => requests > 0)
            await Bun.sleep(500)
            await tablet.stop()
            expect(uploads).toBe(0)
            expect(await Bun.file(doc + '.pagedata').exists()).toBe(false)
            blocked = false
            tablet.start(profile)
            await tablet.until('the missed peer template', async () =>
                await Bun.file(doc + '.pagedata').exists() && await Bun.file(doc + '.pagedata').text() === 'Grid\n')
            await tablet.until('the original offline rename', async () => (await remote.pull()).length === (rotated ? 5 : 4))
            expect(JSON.parse(bytes(remote.read('metadata')).toString()).visibleName).toBe('Later')
            expect(bytes(remote.read('pagedata')).toString()).toBe('Grid\n')
            expect(readFileSync(join(doc, page + '.rm'))).toEqual(Buffer.from(blank(page)))
            expect(requests).toBeGreaterThanOrEqual(2)
        }), 60_000)
}

test('browser import resumes signed receipts on either side of a failed notebook', () =>
    trial(async ({ cloud, sync, intercept }) => {
        const token = (await cloud.store.mintApiKey(user, 'import')).key
        const auth = async () => token
        const source = await Library.create(sync.relay, auth, new MemoryStorage())
        try {
            for (const name of ['First', 'Second', 'Third']) await source.createItem('notebook', name)
            const profile = source.keyFile, pinned = await source.verifiedKeyFile()
            const local = new MemoryStorage()
            const checked: number[] = [], opened: string[] = []
            let reject = true
            intercept(async req => {
                const url = new URL(req.url)
                const scope = url.pathname.split('/')[4]!
                if (url.pathname.endsWith('/inventory') && scope !== source.id) opened.push(scope)
                if (reject && url.pathname.endsWith('/import') && opened.length === 2 &&
                    url.searchParams.get('library') === opened[1]) {
                    const library = opened[1]!
                    // An incompatible archive packet must fail local verification.
                    return Response.json({ rows: [{ id: 'a'.repeat(64), branch: library, parent: 'new', library, bytes: 'AQID' }], next: null })
                }
                return cloud.fetch(req)
            })
            const recover = async (file = profile, convert?: boolean) => {
                opened.length = checked.length = 0
                const library = await Library.recover(file, sync.relay, auth, local, undefined, 'online', {
                    convert, progress: step => {
                        if (step.phase === 'sending') checked.push(step.checked)
                    },
                })
                library.close()
            }
            await expect(recover(profile, true)).rejects.toThrow('earlier history of 1 notebook')
            expect(new Set(opened).size).toBe(3)
            expect(checked).toEqual([0, 1, 2])
            const failed = opened[1]!
            await expect(Library.recover(profile, sync.relay, auth, local, undefined, 'local'))
                .rejects.toThrow('Reconnect to resume the import')
            const name = 'v3/' + source.id + '/importProgress'
            const receipt = (await local.get(name))!
            expect(receipt).toBeTruthy()
            for (const value of [...opened, JSON.parse(profile).key, 'First', 'verified'])
                expect(Buffer.from(receipt).includes(value)).toBe(false)

            reject = false
            // A server-confirmed handoff can open locally without authorizing
            // any additional child receipt on a subsequent online retry.
            await recover(profile, false)
            expect(opened).toEqual([])
            const offline = await Library.recover(profile, sync.relay, auth, local, undefined, 'local')
            offline.close()
            // A default API open has no server import flag to remind it.
            await recover()
            expect(opened).toEqual([failed])
            expect(checked).toEqual([2, 3])
            await recover(profile, true)
            expect(opened).toEqual([])
            expect(checked).toEqual([])

            // A different generation with the same cached signed history
            // cannot inherit the earlier proof, even for a local-only open.
            const next = new Stream(JSON.parse(profile), { token: auth, store: local, generation: 1 })
            try {
                await next.local()
                const tip = next.version(), bytes = (await next.read(tip, 'directory'))!
                const receipt = await checkpoint(next, profile, { tip, bytes })
                expect(receipt.ready(true)).toBe(false)
                expect(receipt.ready(false)).toBe(false)
            } finally { next.close() }

            // A newer proof must be checked even for a completed directory.
            const unknown = JSON.parse(pinned)
            unknown.pins[0][1] = ['e'.repeat(64)]
            await expect(recover(JSON.stringify(unknown), true)).rejects.toThrow('earlier history of 1 notebook')
            expect(checked).toEqual([0, 1, 2])
            await recover(pinned, true)
            expect(checked).toEqual([0, 1, 2, 3])
            const damaged = (await local.get(name))!
            damaged[damaged.length - 1] = damaged.at(-1)! ^ 1
            await local.set(name, damaged)
            await recover(pinned, true)
            expect(checked).toEqual([0, 1, 2, 3])
            await source.createItem('notebook', 'Fourth')
            await recover(pinned, true)
            expect(checked).toEqual([0, 1, 2, 3, 4])
        } finally { source.close() }
    }), 60_000)

test('browser import stops on access, transport, quota and cancellation without counting the interrupted child', () =>
    trial(async ({ cloud, sync, intercept }) => {
        const token = (await cloud.store.mintApiKey(user, 'import')).key
        const auth = async () => token
        const source = await Library.create(sync.relay, auth, new MemoryStorage())
        try {
            for (const name of ['Alpha', 'Beta', 'Gamma']) await source.createItem('notebook', name)
            for (const status of [401, 503, 507, 0, 'local', 'abort-write'] as const) {
                const local = new MemoryStorage()
                const stop = new AbortController()
                const checked: number[] = []
                const opened: string[] = []
                let interrupted = true
                const update = local.update.bind(local)
                local.update = (keys, change) => {
                    if (interrupted && opened.length === 2 && keys.some(key => key.endsWith('/importProgress'))) {
                        if (status === 'local') throw new DOMException('Storage full', 'QuotaExceededError')
                        if (status === 'abort-write') stop.abort()
                    }
                    return update(keys, change)
                }
                intercept(async req => {
                    const url = new URL(req.url)
                    if (url.pathname.endsWith('/import') && url.searchParams.get('library') !== source.id) {
                        opened.push(url.searchParams.get('library')!)
                        if (interrupted && opened.length === 2 && typeof status === 'number') {
                            if (status) return new Response(null, { status })
                            stop.abort()
                        }
                    }
                    return cloud.fetch(req)
                })
                const recover = (signal?: AbortSignal) => Library.recover(source.keyFile, sync.relay, auth, local,
                    signal, 'prefer-online', { convert: true, progress: step => {
                        if (step.phase === 'sending') checked.push(step.checked)
                    } })
                await expect(recover(stop.signal)).rejects.toMatchObject(status === 'local' ? { name: 'QuotaExceededError' }
                    : status === 0 || status === 'abort-write' ? { name: 'AbortError' } : { status })
                expect(opened).toHaveLength(2)
                expect(checked).toEqual([0, 1])
                interrupted = false
                checked.length = 0
                const resumed = await recover()
                resumed.close()
                expect(checked).toEqual([1, 2, 3])
                expect(opened).toHaveLength(4)
                expect(opened[2]).toBe(opened[1])
                expect(new Set(opened).size).toBe(3)
            }
        } finally { source.close() }
    }), 60_000)

test('a stale browser hold cannot block the first verified publication of an empty stream', () =>
    trial(async ({ db, cloud, sync, intercept }) => {
        const [initial, , listing] = previousDirectory
        const library = '01'.repeat(16), directory = '03'.repeat(16), key = '04'.repeat(32)
        const id = Vault.id(initial), revision = Vault.id(listing)
        const token = (await cloud.store.mintApiKey(user, 'conversion')).key
        await db.sql`INSERT INTO legacy_ciphertext VALUES
            (${user},${directory},1,${directory},'new',${revision},${listing}),
            (${user},${library},1,${library},'new',${id},${initial})`
        const local = new MemoryStorage()
        const window = 'availability/' + sync.relay
        const unrelated = '09'.repeat(16)
        await local.set(window, encode({ plans: {}, status: { [library]: 'tablet', [unrelated]: 'requested' },
            holders: { [library]: 'old' } }))
        const profile = JSON.stringify({ version: 2, library: directory, key, relay: sync.relay, revision })
        const progress: unknown[] = []
        let changed = false
        const newer = { plans: {}, status: { [library]: 'requested', [unrelated]: 'requested' }, holders: {} }
        intercept(async req => {
            if (!changed && req.url.endsWith('/import?library=' + library)) {
                await local.set(window, encode(newer))
                changed = true
            }
            return cloud.fetch(req)
        })
        const concurrent = await Library.recover(profile, sync.relay, async () => token, local, undefined, 'online',
            { generation: 0, convert: true, progress: step => progress.push(step) })
        concurrent.close()
        expect(changed).toBe(true)
        expect(progress.at(-1)).toMatchObject({ phase: 'complete', checked: 0, total: 1, deferred: 1 })
        expect(JSON.parse(bytes((await local.get(window))!).toString())).toEqual(newer)
        const opened = await Library.recover(profile, sync.relay, async () => token, local, undefined, 'online',
            { generation: 0, convert: true, progress: step => progress.push(step) })
        try {
            expect(progress.at(-1)).toMatchObject({ phase: 'complete', checked: 1, total: 1 })
            expect(JSON.parse(bytes((await local.get(window))!).toString())).toEqual({
                plans: {}, status: { [unrelated]: 'requested' }, holders: {},
            })
            const { book } = await opened.open('00000000-1111-2222-3333-444444444444')
            try { expect(book.main.confirmed(id)).toBe(true) } finally { book.close() }
        } finally { opened.close() }
    }), 60_000)

for (const pending of [false, true]) test('a hold during import keeps later receipts, pending draft=' + pending, () =>
    trial(async ({ db, cloud, sync, intercept }) => {
        const token = (await cloud.store.mintApiKey(user, 'import')).key
        const auth = async () => token
        const source = await Library.create(sync.relay, auth, new MemoryStorage())
        try {
            for (const name of ['One', 'Two', 'Three']) await source.createItem('notebook', name)
            const profile = await source.verifiedKeyFile()
            const local = new MemoryStorage()
            const opened: string[] = []
            let blocked = ''
            intercept(async req => {
                const url = new URL(req.url)
                const scope = url.pathname.split('/')[4]!
                if (scope !== source.id && url.pathname.endsWith('/inventory')) {
                    opened.push(scope)
                    if (opened.length === 2 && !blocked) {
                        blocked = scope
                        const anchor = JSON.parse(profile).pins.find(([id]: [string]) => id === scope)[1][0]
                        await db.sql`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state)
                            VALUES (${user},${scope},${source.id},${anchor},0,0,'tablet')`
                    }
                }
                return cloud.fetch(req)
            })
            const progress: unknown[] = []
            const recover = () => Library.recover(profile, sync.relay, auth, local, undefined, 'online',
                { convert: true, progress: step => progress.push(step) })
            if (pending) {
                const [library, [anchor]] = JSON.parse(profile).pins[1]
                blocked = library
                const pointer = sync.relay + '/api/encrypted/' + library + '/editor'
                const value = encode('e'.repeat(64))
                await local.set(pointer, value)
                await db.sql`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state)
                    VALUES (${user},${library},${source.id},${anchor},0,0,'tablet')`
                await expect(recover()).rejects.toMatchObject({ name: 'PreviousEdits' })
                expect(await local.get(pointer)).toEqual(value)
                expect(await local.get('v3/' + source.id + '/previousEdits')).toBeNull()
                expect(progress.at(-1)).toMatchObject({ phase: 'sending', checked: 2, total: 3, deferred: 1 })
                expect(opened).toHaveLength(3)
                await local.delete(pointer)
                opened.length = 0
            }
            const first = await recover()
            try {
                expect(opened).toHaveLength(pending ? 1 : 3)
                expect(first.list().filter(book => book.availability === 'tablet')).toHaveLength(1)
                expect(progress.at(-1)).toMatchObject({ phase: 'complete', total: 3, checked: 2, deferred: 1 })
            } finally { first.close() }
            opened.length = 0
            await db.sql`UPDATE sync_window SET state='online' WHERE user_id=${user} AND library=${blocked}`
            const resumed = await recover()
            try {
                expect(opened).toEqual([blocked])
                expect(resumed.list().every(book => !book.availability)).toBe(true)
                expect(progress.at(-1)).toMatchObject({ phase: 'complete', total: 3, checked: 3 })
            } finally { resumed.close() }
            opened.length = 0
            const done = await recover()
            done.close()
            expect(opened).toEqual([])
        } finally { source.close() }
    }), 60_000)

test('a deferred tablet book never receives a browser receipt and old pointers still block a retired reader', () =>
    trial(async ({ cloud, sync, intercept }) => {
        const token = (await cloud.store.mintApiKey(user, 'import')).key
        const auth = async () => token
        const source = await Library.create(sync.relay, auth, new MemoryStorage())
        const before = process.env.WEFT_LEGACY_IMPORT
        try {
            await source.createItem('notebook', 'Tablet')
            await source.createItem('notebook', 'Browser')
            const profile = await source.verifiedKeyFile()
            const [[library, [anchor]]] = JSON.parse(profile).pins
            const local = new MemoryStorage()
            let deferred = true, requests = 0
            intercept(async req => {
                const url = new URL(req.url)
                if (url.pathname.endsWith('/import')) {
                    requests++
                    if (deferred && url.searchParams.get('library') === source.id)
                        return Response.json({ rows: [], next: null, pending: [{ library, anchor, root: source.id }] })
                }
                return cloud.fetch(req)
            })
            const verified: number[] = []
            const open = async () => {
                verified.length = 0
                const loaded = await Library.recover(profile, sync.relay, auth, local, undefined, 'online',
                    { convert: true, progress: step => { if (step.phase === 'sending') verified.push(step.checked) } })
                loaded.close()
            }
            await open()
            expect(verified).toEqual([0, 1])
            expect(requests).toBe(2)
            const offline = async (convert?: boolean) => {
                const opened = await Library.recover(profile, sync.relay, auth, local, undefined, 'local', { convert })
                try { return opened.list().length } finally { opened.close() }
            }
            expect(await offline()).toBe(2)
            expect(await offline(true)).toBe(2)
            const pointer = sync.relay + '/api/encrypted/' + library + '/editor'
            await local.set(pointer, encode('f'.repeat(64)))
            await expect(open()).rejects.toMatchObject({ name: 'PreviousEdits' })
            expect(requests).toBe(3)
            process.env.WEFT_LEGACY_IMPORT = '0'
            await expect(open()).rejects.toThrow('older edits that need recovery')
            await local.delete(pointer)
            await open()
            expect(requests).toBe(3)
            delete process.env.WEFT_LEGACY_IMPORT
            deferred = false
            await open()
            expect(verified).toEqual([1, 2])
            expect(requests).toBe(5)
            const loaded = await Library.recover(profile, sync.relay, auth, local, undefined, 'online', { convert: true })
            try { await loaded.createItem('notebook', 'Added later') } finally { loaded.close() }
            expect(await offline()).toBe(3)
            expect(await offline(true)).toBe(3)
            await open()
            expect(verified).toEqual([0, 1, 2, 3])
        } finally {
            if (before === undefined) delete process.env.WEFT_LEGACY_IMPORT
            else process.env.WEFT_LEGACY_IMPORT = before
            source.close()
        }
    }), 60_000)

test('a long synchronous v2 conversion and signed browser replay keep their idle budget', async () => {
    const library = '01'.repeat(16), replica = '02'.repeat(16), key = '02'.repeat(32)
    const packets = previous.slice(0, 3)
    const ids = packets.map(packet => Vault.id(packet))
    const rows = packets.map((packet, i) => ({
        library, id: ids[i], bytes: packet.toString('base64'),
        branch: i === 1 ? replica : library, parent: i ? ids[0] : 'new',
    }))
    const store = new MemoryStorage()
    const token = async () => { throw Error('Unexpected network request') }
    using vault = Vault.from_hex(library, key)
    using remote = new ClientLog(vault)
    using blobs = new Blobs()
    const saves: unknown[] = []
    // Run the actual WASM calls. Advance only the monotonic clock, as if
    // the browser could not run a due timer until the call returned.
    let clock = 0
    const originalConvert = PreviousLog.prototype.convert
    const originalReceive = ClientLog.prototype.receive
    const now = spyOn(performance, 'now').mockImplementation(() => clock)
    const migration = spyOn(PreviousLog.prototype, 'convert').mockImplementation(function (this: PreviousLog, generation) {
        originalConvert.call(this, generation)
        clock += 62_000
    })
    const verified = spyOn(ClientLog.prototype, 'receive').mockImplementation(function (this: ClientLog, save, objects) {
        const result = originalReceive.call(this, save, objects)
        clock += 31_000
        return result
    })
    try {
        for (const reload of [false, true]) {
            const stop = new AbortController()
            const { signal } = stop
            await openLibraryWithDeadline(stop, signal, async (_, replayProgress) => {
                const stream = new Stream({ library, key, relay: 'https://offline.invalid' }, { store, token, signal, replayProgress })
                stream.request = async (path, init) => {
                    if (path.includes('/import?')) return Response.json({ rows, next: null })
                    if (path.endsWith('/append')) {
                        for (const save of JSON.parse(String(init?.body)).saves) {
                            expect(originalReceive.call(remote, JSON.stringify(save), blobs)).toBe(true)
                            saves.push(save)
                        }
                        return Response.json({ ok: true })
                    }
                    if (path.endsWith('/inventory')) return Response.json({
                        version: 3, generation: 0, have: JSON.parse(remote.have()), tag: remote.tag(), checkpoints: [],
                    })
                    if (!reload && path.endsWith('/read')) return Response.json({ saves })
                    throw Error('Unexpected request ' + path)
                }
                try {
                    if (reload) {
                        await stream.local()
                        expect(stream.log.count()).toBe(rows.length)
                        await stream.pull()
                    } else await convert(stream, ids[0]!)
                    expect(stream.log.count()).toBe(rows.length)
                    expect(stream.log.held()).toBe(false)
                    expect(ids.every(id => stream.confirmed(id) && stream.log.canonical(id) !== id)).toBe(true)
                } finally { stream.close() }
            })
            expect(signal.aborted).toBe(false)
        }
        expect(migration).toHaveBeenCalledTimes(1)
        expect(verified.mock.calls.length).toBeGreaterThanOrEqual(rows.length * 2)
    } finally {
        verified.mockRestore()
        migration.mockRestore()
        now.mockRestore()
    }
})

test('an import renews the open deadline on substantial streamed download progress', async () => {
    const packet = 'a'.repeat(64 << 10)
    const content = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(Buffer.from('"'))
            for (let n = 0; n < 128; n++) controller.enqueue(Buffer.from(packet.slice(n * 512, n * 512 + 512)))
            controller.enqueue(Buffer.from('"'))
            controller.close()
        },
    })
    let progress = 0
    expect(await json<string>(new Response(content), () => progress++)).toBe(packet)
    expect(progress).toBe(5)
})

for (const timing of ['during', 'after']) test('a late edit from an older browser tab is published once ' + timing + ' conversion', () =>
    trial(async ({ db, cloud, sync, intercept }) => {
        const [initial, fork, listing] = previousDirectory
        const library = '01'.repeat(16), directory = '03'.repeat(16), key = '04'.repeat(32)
        const id = Vault.id(initial), revision = Vault.id(listing), late = Vault.id(fork)
        const token = (await cloud.store.mintApiKey(user, 'conversion')).key
        await db.sql`INSERT INTO legacy_ciphertext VALUES
            (${user},${directory},1,${directory},'new',${revision},${listing}),
            (${user},${library},1,${library},'new',${id},${initial})`
        const local = new MemoryStorage()
        const profile = JSON.stringify({ version: 2, library: directory, key, relay: sync.relay, revision })
        let convert = true
        const reopen = () => Library.recover(profile, sync.relay, async () => token, local, undefined, 'online',
            { generation: 0, convert })
        const url = sync.relay + '/api/encrypted/' + library
        const inspect = async (expected: boolean) => {
            const account = await reopen()
            try {
                const { book } = await account.open('00000000-1111-2222-3333-444444444444')
                try {
                    expect(book.hasRevision(id)).toBe(true)
                    expect(book.hasRevision(late)).toBe(expected)
                    expect(book.main.log.count()).toBe(expected ? 2 : 1)
                } finally { book.close() }
            } finally { account.close() }
        }
        const edit = async () => {
            await local.set(url + '/cursor', encode({ count: 1, last: id }))
            await local.set(url + '/entry/0', encode({ id, branch: library, parent: 'new' }))
            await local.set(url + '/' + id, initial)
            await local.set(url + '/' + late, fork)
            await local.set(url + '/editor', encode(late))
            await local.set('outbox/' + url, encode(late))
        }
        if (timing === 'after') {
            await inspect(false)
            convert = false // A completed account still needs this browser's late edit.
            await edit()
        } else {
            let changed = false
            intercept(async req => {
                // Add the old editor pointer after the reader captured its
                // local snapshot and before it verifies the archived save.
                if (!changed && req.url.endsWith('/import?library=' + library)) {
                    changed = true
                    await edit()
                }
                return cloud.fetch(req)
            })
            await expect(reopen()).rejects.toMatchObject({ name: 'PreviousEdits' })
            expect(changed).toBe(true)
        }
        await inspect(true)
        await inspect(true)
        expect(Vault.id((await local.get(url + '/' + late))!)).toBe(late)
    }), 60_000)

for (const [mode, title] of [
    ['cold', 'Free leaves a migrated cold notebook on the tablet until requested and tracks its next open'],
    ['disputed', 'Free isolates a disputed migration pin while registering a new notebook'],
    ['offline', 'the first directory upgrade keeps recording pen and undo during a retained archive outage'],
    ['rotation', 'the migrated child keeps recording while awaiting its own retained key rotation'],
] as const) test(title, () =>
    trial(async ({ db, cloud, sync, tablet, peer, intercept }) => {
        const [initial, fork, listing, enrollment] = previousDirectory
        const hash = (data: Buffer) => Bun.SHA256.hash(data, 'hex')
        const anchor = hash(initial), rotation = mode === 'rotation'
        let from = hash(listing), childKey = '02'.repeat(32)
        const library = '01'.repeat(16), replica = '02'.repeat(16), directory = '03'.repeat(16), key = '04'.repeat(32)
        const device = (await cloud.store.lookup('device', sync.token))!.grant
        const document = '00000000-1111-2222-3333-444444444444', page = '00000000-1111-2222-3333-444444444445'
        const doc = join(tablet.live, document)
        const opened = 1636500000000
        const metadata = { type: 'DocumentType', visibleName: 'First', parent: '', lastOpened: String(opened) }
        mkdirSync(doc)
        writeFileSync(doc + '.metadata', encode(metadata))
        writeFileSync(doc + '.content', encode({ fileType: 'notebook', formatVersion: 2, cPages: {
            uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }],
        } }))
        writeFileSync(join(doc, page + '.rm'), blank(page))
        const history = join(tablet.root, 'history-' + directory + '-' + replica)
        const local = join(history, library)
        mkdirSync(local, { recursive: true, mode: 0o700 })
        mkdirSync(join(history, 'directory'), { mode: 0o700 })
        const root = peer({ library: directory, key })
        writeFileSync(join(local, '0000000000000000.' + anchor), initial)
        writeFileSync(join(local, '0000000000000001.' + hash(fork)), fork)
        if (rotation) {
            // This cfc14857 marker extends the same encrypted notebook.
            // The profile has the new key, the local journal only its prefix.
            const marker = Buffer.from('At2BfbXT7McX5wVNjiBWEjJ3NfVkX/ZrNvY2T/GZP5ZUHqbTqdH1dv5pfjrgKOF7+10E+vLEGYN+aGyGP5XGxxz0rrYniVBGiFREv0bUuuR+8BbG+flrWknb6v/iH3+2sBgpjYPPtU/Dt2CgWD8h/MGmdzFMvGXJ8O5VffmZKIQNUGZPm2Uc8u0nVw3qYN0UGG8EtDJFQiYGUmCzKBA=', 'base64')
            const writer = Bun.SHA256.hash('writer/1/' + replica + '/' + library, 'hex').slice(0, 32)
            childKey += '.214756e5ae5b6e332c3b8f93e6b6171dee98de4edd1eb6a045e52991ce028f2b9c1ba9c6454f24fce8eb652773cde709aae74d3b2727ce205686c472bf0fc732'
            await db.sql`INSERT INTO legacy_ciphertext VALUES
                (${user},${library},1,${library},'new',${anchor},${initial}),
                (${user},${library},2,${writer},${anchor},${hash(fork)},${fork}),
                (${user},${library},3,${library},${anchor},${hash(marker)},${marker})`
            from = await root.publish([['directory', encode([{
                document, metadata: JSON.stringify(metadata), book: { library, revision: anchor, kind: 'notebook', key: childKey },
            }])]])
        } else {
            writeFileSync(join(history, 'directory', '0000000000000000.' + from), listing)
            writeFileSync(join(history, 'directory', '.pending-books'), enrollment)
            await db.sql`INSERT INTO legacy_ciphertext VALUES (${user},${directory},1,${directory},'new',${from},${listing})`
            await db.sql`INSERT INTO legacy_activity(user_id,library,root,anchor,used,opened,returned,state,replica,device,prefix,pending)
                VALUES(${user},${library},${directory},${anchor},${opened},${opened},0,'tablet',${replica},${device},${JSON.stringify([anchor])},true)`
            await db.sql`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,returned,state,replica,device,initial)
                VALUES(${user},${library},${directory},${anchor},${opened},${opened},0,'tablet',${replica},${device},true)`
        }
        const disputed = mode === 'disputed'
        let surveyed = false, resumed = '', blocked = mode !== 'cold' && !disputed, requests = 0
        const active = disputed ? tablet.document([[page, blank(page)]], { lastOpened: String(Date.now()) }) : ''
        const folder = crypto.randomUUID()
        let stale = '', staleChecks = 0, conflicts = 0, mixed = false, activeSurveyed = false
        intercept(async req => {
            const url = new URL(req.url)
            if (blocked && url.pathname.endsWith('/import') && url.searchParams.get('library') === (rotation ? library : directory)) {
                requests++
                return new Response(null, { status: 503 })
            }
            if (!req.url.endsWith('/window')) return cloud.fetch(req)
            const query = await req.clone().json() as { head: string; scopes?: string[]; items?: string[][] }
            const resume = query.items?.find(item => item[0] === library && item[4] === 'resume' && item[5] === anchor)
            if (disputed && resume && !stale) {
                // Advance the real directory between observation and survey.
                // A stale root must reject even the fallback without this pin.
                stale = query.head
                const entries: Entry[] = [...root.entries(), { document: folder,
                    metadata: JSON.stringify({ type: 'CollectionType', parent: '', visibleName: 'Intervening folder' }) }]
                await root.publish([['directory', encode(entries.sort((a, b) => a.document.localeCompare(b.document)))]])
            }
            const response = await cloud.fetch(req)
            if (response.ok && query.scopes?.includes(library) && records(local) >= 2) surveyed = true
            if (response.ok && query.items?.some(item => item[0] !== library)) activeSurveyed = true
            if (response.ok && resume) resumed = resume[1]!
            if (response.status === 409 && query.head === stale) staleChecks++
            else if (response.status === 409 && resume) {
                conflicts++
                mixed ||= query.items!.length > 1
            }
            return response
        })
        const book = peer({ library, key: childKey })
        const status = async () => (await db.sql`SELECT state,anchor,opened::float8 FROM sync_window
            WHERE user_id=${user} AND library=${library}`)[0]!
        tablet.start({ directory: { library: directory, key, from }, sync: { ...sync, replica } })
        if (mode !== 'cold' && !disputed) {
            const path = join(doc, page + '.rm')
            const { ink, undone } = pen(blank(page), 21, page)
            await tablet.until('retained archive outage', () => requests > 0 && records(local) === 2)
            writeFileSync(path, ink)
            await tablet.until('offline stroke', () => records(local) === 3)
            writeFileSync(path, undone)
            await tablet.until('offline undo', () => records(local) === 4)
            expect(readFileSync(path)).toEqual(Buffer.from(undone))
            expect(resumed).toBe('')
            expect((await db.sql`SELECT 1 FROM pack_runs WHERE stream=${library}`).length).toBe(0)
            blocked = false
            if (rotation) {
                await tablet.until('repacked rotation and offline edits', async () =>
                    (await db.sql`SELECT sum(n)::int AS records FROM pack_runs WHERE stream=${library}`)[0]!.records === 5)
            } else {
                await tablet.until('return after the first offline edit', async () => (await status()).state === 'online', 65_000)
            }
            const versions = await book.pull()
            expect(versions).toHaveLength(rotation ? 5 : 4)
            expect(versions.some(id => marks(book.read(page + '/ink', id)).includes(21))).toBe(true)
            expect(marks(book.read(page + '/ink'))).toEqual([])
            return
        }
        await tablet.until('the cold notebook survey', () => surveyed || !!resumed)
        expect(resumed).toBe('')
        expect((await status()).state).toBe('tablet')
        expect((await db.sql`SELECT 1 FROM pack_runs WHERE stream=${library}`).length).toBe(0)
        await root.pull()
        if (disputed) {
            await tablet.until('active peer notebook', async () => {
                await root.pull()
                return activeSurveyed && root.entries().some(e => e.document === active)
            })
            // A different replica reserved this legacy pin. Keep the real
            // transaction, including its per-item 409 and all access checks.
            await db.sql`UPDATE legacy_activity SET replica=${id()} WHERE user_id=${user} AND library=${library}`
        }
        await root.call('window', { head: root.log.tag(), request: library })
        if (disputed) {
            await tablet.until('a refused migration pin after a fresh directory pull', () => conflicts > 0, 35_000)
            const fresh = crypto.randomUUID(), ink = pen(blank(fresh), 71, fresh).ink
            const added = tablet.document([[fresh, ink]], { lastOpened: String(Date.now()) })
            const listed = () => root.entries().find(e => e.document === added)?.book
            await tablet.until('independent registration during the conflict', async () => {
                await root.pull()
                return !!listed()
            })
            expect(staleChecks).toBe(2)
            expect(conflicts).toBe(1)
            expect(mixed).toBe(true)
            expect(root.entries().some(e => e.document === folder)).toBe(true)
            const other = peer(listed()!)
            await other.pull()
            expect(bytes(other.read(fresh + '/ink'))).toEqual(bytes(ink))
            const next = pen(ink, 72, fresh).ink
            writeFileSync(join(tablet.live, added, fresh + '.rm'), next)
            await tablet.until('pen save during disputed return', async () => (await other.pull()).length === 2)
            expect(bytes(other.read(fresh + '/ink'))).toEqual(bytes(next))
            expect(conflicts).toBe(1)
            expect(resumed).toBe('')
            expect((await status()).state).toBe('requested')
            expect((await status()).anchor).toBe(anchor)
            expect((await db.sql`SELECT 1 FROM pack_runs WHERE stream=${library}`).length).toBe(0)
            expect(readFileSync(join(doc, page + '.rm'))).toEqual(bytes(blank(page)))
            await tablet.stop()
            await db.sql`UPDATE legacy_activity SET replica=${replica} WHERE user_id=${user} AND library=${library}`
            tablet.start()
        }
        await tablet.until('verified return of the requested notebook', async () => (await status()).state === 'online', 40_000)
        expect(resumed).toHaveLength(64)
        expect(resumed).not.toBe(anchor)
        expect((await status()).anchor).toBe(resumed)
        expect(await book.pull()).toContain(resumed)
        expect(bytes(book.read(page + '/ink'))).toEqual(Buffer.from(blank(page)))
        writeFileSync(doc + '.metadata', encode({ ...metadata, lastOpened: String(Date.now()) }))
        await tablet.until('an open against the converted anchor', async () => (await status()).opened > opened, 35_000)
    }, mode !== 'rotation'), 115_000)
