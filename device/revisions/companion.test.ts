// Exercise the shipped companion against a disposable relay and simulated
// xochitl directories. A separate WASM peer verifies actual signed saves.
import { beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crdtId, Pen, PenColor, RmDocument } from '../../packages/rm-format/src/index'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { Library, MemoryStorage } from './client'
import { sendConverted } from './convert'
import { startCloud } from '../../apps/cloud/src/server'
import { CloudStore } from '../../apps/cloud/src/store'
import { verifiedFixture } from '../../apps/cloud/test/relay-fixture'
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
        intercept(async req => {
            if (blocked) return new Response(null, { status: 503 })
            const res = await cloud.fetch(req)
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
        expect(marks(book.read(first + '/ink', peerSave))).toEqual([])
        expect(marks(book.read(first + '/ink'))).toEqual([20])
        expect(marks(book.read(second + '/ink'))).toEqual([30])
        expect((await book.pull()).length).toBe(5)
    }), 60_000)

test('registration continues for another notebook while a first page waits for its photo', () =>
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
        const other = tablet.document([[page, blank(page)]])
        const listed = async (doc: string) => {
            await root.pull()
            return root.entries().some(e => e.document === doc)
        }
        await tablet.until('independent listing', () => listed(other))
        expect(await listed(waiting)).toBe(false)
        expect(await peer({ library: waitingScope, key: secret() }).pull()).toHaveLength(0)
        writeFileSync(join(tablet.live, waiting, page, filename), photo)
        await tablet.until('completed listing', () => listed(waiting))
        const book = peer(root.entries().find(e => e.document === waiting)!.book!)
        const versions = await book.pull()
        expect(versions).toHaveLength(2)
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
        let attempts = 0, refuse = true
        intercept(async request => {
            if (request.method === 'PUT' && request.url.includes('/' + book.key.library + '/objects/') && ++attempts >= 2 && refuse) {
                return Response.json({ reason: 'quota' }, { status: 507 })
            }
            return cloud.fetch(request)
        })
        tablet.start()
        await tablet.until('second object refusal', () => attempts >= 2)
        await tablet.stop()
        expect(await book.pull()).toEqual(baseline)
        expect(book.log.tag()).toBe(before)
        refuse = false
        tablet.start()
        await tablet.until('retried page and photo', async () => (await book.pull()).length > baseline.length)
        await tablet.stop()
        expect(bytes(book.read(page + '/ink'))).toEqual(bytes(ink))
        expect(bytes(book.read(page + '/' + filename))).toEqual(bytes(photo))
        expect(book.read(page + '/' + filename, baseline.at(-1))).toBeUndefined()
    }), 60_000)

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
        const old = join(tablet.root, 'v1'), prior = join(old, 'cloud.json'), token = 'chd_' + id()
        mkdirSync(old)
        writeFileSync(prior, encode({ url: sync.relay, token }))
        const migrate = (pin = from) => Bun.spawn([daemon, '--check-encrypted-profile',
            tablet.config, '--cloud-config', prior, '--from-v1', pin, '--xochitl-dir', tablet.live], { stderr: 'pipe' }).exited
        expect(await migrate()).toBe(78)
        const identity = new Bun.CryptoHasher('sha256').update(sync.relay + '|' + token).digest('hex')
        writeFileSync(join(old, 'cloud-state.json'), encode({ cloud_identity: identity }))
        expect(await migrate('0'.repeat(64))).toBe(78)
        expect(await migrate()).toBe(0)
        const extra = join(tablet.live, crypto.randomUUID() + '.metadata')
        writeFileSync(extra, readFileSync(published))
        expect(await migrate()).toBe(78)
        expect(bytes(await Bun.file(pageFile).bytes())).toEqual(bytes(ink))
    }), 60_000)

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

test('idle tablets compare the same saves and publish a reusable checkpoint only once', () =>
    trial(async ({ cloud, tablet, peer, sync, intercept }) => {
        const root = peer(), book = peer()
        const document = crypto.randomUUID(), page = crypto.randomUUID()
        const ink = pen(blank(page), 45, page).ink
        const metadata = { type: 'DocumentType', visibleName: 'Checkpoint', parent: '' }
        const content = { formatVersion: 2, fileType: 'notebook', cPages: {
            uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }],
        } }
        const revision = await book.publish([
            ['document', Buffer.from(document)], ['metadata', encode(metadata)], ['content', encode(content)], [page + '/ink', ink],
        ])
        // Each value stays inline. Four batches exceed the 1 MiB edit
        // threshold without hitting the independent 256-save threshold.
        for (let i = 0; i < 4; i++) {
            await book.publish(Array.from({ length: 10 }, (_, n) =>
                ['api/field-' + n, crypto.getRandomValues(new Uint8Array(30 << 10))]))
        }
        const before = await book.inventory()
        const report = JSON.parse(book.log.agreement(secret(), before.generation))
        await book.call('agreement', report)
        const from = await root.publish([['directory', encode([{
            document, metadata: JSON.stringify(metadata), book: { ...book.key, revision, kind: 'notebook' },
        }])]])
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
        const manifest = await (await fresh.call('objects/' + published)).bytes()
        fresh.objects.add(published, manifest)
        for (const id of fresh.log.checkpoint_objects(published, manifest))
            fresh.objects.add(id, await (await fresh.call('objects/' + id)).bytes())
        fresh.log.resume(published, fresh.objects)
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
    }), 105_000)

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

// Old Free kept this tablet's only copy, an empty local editor fork, and
// a directory listing pinned to the original ciphertext hash (cfc14857).
const previousDirectory = [
    'AZv4nVTQGMPH6w8+Fkq7ka3Lq3McOQR0Ym5XDFFLhyo1oclqaPyMT7fY4lcmjGiop8JVHBXRmyjHFQYfmaNnMtpsYdfzibjAUJo2nNEkAk/5wBoQgnUNkZIxcrCjHa6UONNhC6dOhpqYxJa5XcdjGOA1ft8iW9YnJFvHF1CXs/sCjUmzFOewmQNO6LJCVzF29OkFWQ/5eRBWxL7zlBog4dzJ8rTuHabd58NqP4M/nKKS1EmBxTrmp0SCeI5j5tIBb9xIoPyO6Cp6MRAZLZ4NN1Bz1OYj4Y5M9yAtJqzM9X/kjjFjILU4OQey4AvzndQN2+/S1pYPll/eQujUz9TFdktnjA2/ITpq5YflA1aXrVkqv01Y7JpWbtTpkqBKttHAzTJw0RSWnNB1YfZcPkwRQLmIDC58nKTPenNpfweT6qi7hRU/rJodCarhPeOem68QzDIjFnOgqGGh0/z/qrCa8nME5zcK8T3la2coz42Uzr2yYM53/BHuBzXZlQEQu4pEZBtSPnzwIJ7JLPx9/a+Mty7HPznsyxoso9RC0RawOcC6IaTwQ5lvRDezt890ZFLxdnOmUwICywaSMhf1/gjIR6EquHvzst36mDCH5wkF3fB+XvrJuNKHrYgxzk85SrVuLIOSbU1+usVx0OTfs+Lde7TFzamC9sQnxtfUy91VjpSO+DxgUaNjneSsL+hNQy5edjs349ViS0yV4NctbJjdWaccb3hoR0tVE8WP1w3EnDjaMWAuJniDHQz9aXwCtdaFjNe2CeOkWGig8IkNcOIT0a/5zrhqFGof1CdTHePM6CecnW+ygz9i07yM1tJUv0ml5+R6iyMlWhj51iOtBxmwRm/3smlYJB2b9t3RTybBhL+pljRbbc5sRDFLxROH9Gbi8NXunVLbN4wlOfw8f5ENoljnOXaaIBDURFMtj6UM',
    'AckF40l5schAQ+T/YLJRglSftU6668l6HqXbAjWDNAHV9A7cXxLaf+havvtS/2D0bWuJOUIJgubxU+cDqJ8AP1yhVWhQIRdp5jZraQi6V9oBa2wDbappyHZTPEAACsD/UfJt4rTWI9oflZA1/Qh1smo45wgrDX7nxV0i0Zv2sc3iM6OZUDsWkHlWVfx+3Q==',
    'AZHOdDs2pyqY3MpfJlVWr7dxRHVWovJurv76TKzxBbDv8g11qv+Uzc0r3g7wd++7fi40MM6eHuqFd/w/fOeXHrsBZ9PDW81DF0dT2ROHDeC04G7FoWnUiem/PXnhcRWXnndhsW5Q3d3NG8I1vft0zm6gJbPLycNXjdiBooj24MmvteAay4gHKaky/fA3PmYgWnRMX4Bj4M3xePMiJJMUTfJYLFikJH+qE/lTr3gXyUE3id3+J3s9KMrFAyrwiMgCe1Ny4bh3VEx70mIV/a7As06AlmQJJetXDZIrcCX8z6pGuGLGR5OWGAXvqX2p6z3ZZXtjpWaEkl2LHKFjGr9gmA7oXVmy5QbNTXmyQDkUyp0f8E3updxyHVtCdIvQvv5EUkaURtGSbBE6SolaOH3KRZaFsEk8eWDq+FhORA8lAbPw2BGF4vZAihbJ70tJcVjIHF3180Z1Dj/jrBD5G0iKTNaWfPG+uWpvxDmAkf3Fe9k7Ac5osFt68SEeP1YH3ZO5GxmlCz69Om9nrDHURB3DifWCdXSHJ8IjWnhlqXcAemKRoGANYfkuKeO8LJbUEFTMeRzpmDYRnAuSuSuuu11Nk4uQYorknDj3pKR2QbeGaNSpWTviKboKnEMXmLVA7Gj6xHlw2WEchcf8a8a3vOhkNmEy0Zo1sJTrrucNmGra3qb9VzT6Bob7CAvacA==',
    'AYFJmHmkCSmDk3PR6OoWW2oS63LQk73KPX+8goSD4D5mu0sdTf0/pZsEg1Qxq/sExD82XyCjjXQ8WEC3ONaduYRLdlPSmfcjdKIieiyZIJmJ0h5RZtLTUyhi2XKyvf2uwM2cd8rxtrQ='
].map(s => Buffer.from(s, 'base64')) as [Buffer, Buffer, Buffer, Buffer]

test('a late edit from an older browser tab is published once after conversion', () =>
    trial(async ({ db, cloud, sync }) => {
        const [initial, fork, listing] = previousDirectory
        const library = '01'.repeat(16), directory = '03'.repeat(16), key = '04'.repeat(32)
        const id = Vault.id(initial), revision = Vault.id(listing), late = Vault.id(fork)
        const token = (await cloud.store.mintApiKey(user, 'conversion')).key
        await db.sql`INSERT INTO legacy_ciphertext VALUES
            (${user},${directory},1,${directory},'new',${revision},${listing}),
            (${user},${library},1,${library},'new',${id},${initial})`
        const local = new MemoryStorage()
        const profile = JSON.stringify({ version: 2, library: directory, key, relay: sync.relay, revision })
        const reopen = () => Library.recover(profile, sync.relay, async () => token, local, undefined, 'online',
            { generation: 0, convert: true })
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
        await inspect(false)
        await local.set(url + '/cursor', encode({ count: 1, last: id }))
        await local.set(url + '/entry/0', encode({ id, branch: library, parent: 'new' }))
        await local.set(url + '/' + id, initial)
        await local.set(url + '/' + late, fork)
        await local.set(url + '/editor', encode(late))
        await local.set('outbox/' + url, encode(late))
        await inspect(true)
        await inspect(true)
        expect(Vault.id((await local.get(url + '/' + late))!)).toBe(late)
    }), 60_000)

for (const [mode, title] of [
    ['cold', 'Free leaves a migrated cold notebook on the tablet until requested and tracks its next open'],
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
        let surveyed = false, resumed = '', blocked = mode !== 'cold', requests = 0
        intercept(async req => {
            const url = new URL(req.url)
            if (blocked && url.pathname.endsWith('/import') && url.searchParams.get('library') === (rotation ? library : directory)) {
                requests++
                return new Response(null, { status: 503 })
            }
            if (!req.url.endsWith('/window')) return cloud.fetch(req)
            const query = await req.clone().json() as { scopes?: string[]; items?: string[][] }
            const response = await cloud.fetch(req)
            if (response.ok && query.scopes?.includes(library) && records(local) >= 2) surveyed = true
            const resume = query.items?.find(item => item[0] === library && item[4] === 'resume' && item[5] === anchor)
            if (response.ok && resume) resumed = resume[1]!
            return response
        })
        const book = peer({ library, key: childKey })
        const status = async () => (await db.sql`SELECT state,anchor,opened::float8 FROM sync_window
            WHERE user_id=${user} AND library=${library}`)[0]!
        tablet.start({ directory: { library: directory, key, from }, sync: { ...sync, replica } })
        if (mode !== 'cold') {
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
        await root.call('window', { head: root.log.tag(), request: library })
        await tablet.until('verified return of the requested notebook', async () => (await status()).state === 'online', 40_000)
        expect(resumed).toHaveLength(64)
        expect(resumed).not.toBe(anchor)
        expect((await status()).anchor).toBe(resumed)
        expect(await book.pull()).toContain(resumed)
        expect(bytes(book.read(page + '/ink'))).toEqual(Buffer.from(blank(page)))
        writeFileSync(doc + '.metadata', encode({ ...metadata, lastOpened: String(Date.now()) }))
        await tablet.until('an open against the converted anchor', async () => (await status()).opened > opened, 35_000)
    }, mode !== 'rotation'), 115_000)
