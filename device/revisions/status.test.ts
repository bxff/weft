import { beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { startCloud } from '../../apps/cloud/src/server'
import { RmDocument } from '../../packages/rm-format/src/index'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { init, Library, MemoryStorage, type TabletSyncStatus } from './client'
import { Vault, Kind } from '../target/revisions/weft_revisions.js'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

async function selfHosted(db: string) {
    const password = process.env.WEFT_PASSWORD
    const clerk = process.env.CLERK_SECRET_KEY
    process.env.WEFT_PASSWORD = 'tablet-report'
    delete process.env.CLERK_SECRET_KEY
    try {
        return await startCloud({ db, port: 0, testLocal: true })
    } finally {
        if (password === undefined) delete process.env.WEFT_PASSWORD
        else process.env.WEFT_PASSWORD = password
        if (clerk !== undefined) process.env.CLERK_SECRET_KEY = clerk
    }
}

async function fixture(db: string) {
    const cloud = await selfHosted(db)
    let directory = ''
    const fault = { stale: false, missing: false, misses: 0, refuse: false, refusals: 0, staged: 0 }
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        // Bun fetch does not supply the browser's same-origin owner header.
        const { origin, pathname: path } = new URL(req.url)
        if (req.headers.has('authorization')) req.headers.set('origin', origin)
        if (path.endsWith('/status')) {
            if (fault.missing) {
                if (req.method === 'PUT') fault.misses++
                return new Response(null, { status: 404 })
            }
            if (fault.stale && req.method === 'GET') {
                const reports = await (await cloud.fetch(req)).json()
                for (const report of reports) report.ageMs = 151_000
                return Response.json(reports)
            }
        }
        const append = req.method === 'POST' && path.endsWith('/append') && req.headers.has('x-device-token')
        if (fault.refuse && append && path === directory) {
            fault.refusals++
            return new Response(null, { status: 503 })
        }
        const response = await cloud.fetch(req)
        if (response.ok && append && path !== directory) fault.staged++
        return response
    } })
    const close = async () => {
        await proxy.stop(true)
        await cloud.stop()
    }
    try {
        const url = 'http://127.0.0.1:' + proxy.port
        const login = await fetch('http://127.0.0.1:' + cloud.port + '/api/login', { method: 'POST', body: JSON.stringify({ password: 'tablet-report' }) })
        expect(login.status).toBe(200)
        const { token } = await login.json()
        const tablet = await cloud.store.mintDeviceToken('self', 'tablet')
        const library = await Library.create(url, async () => token, new MemoryStorage())
        directory = '/api/encrypted/v3/' + library.id + '/append'
        const profile = library.tabletProfile(tablet)
        return { cloud, library, profile, token, url, fault, async [Symbol.asyncDispose]() {
            library.close()
            await close()
        } }
    } catch (error) {
        await close()
        throw error
    }
}

test('only current tablet grants can publish encrypted, library-specific status', async () => {
    await using db = await testDatabase()
    await using relay = await fixture(db.url)
    const { cloud, library, profile, token, url, fault } = relay
    const path = url + '/api/encrypted/v3/' + library.id + '/status'
    const vault = Vault.from_hex(library.id, profile.directory.key)
    const tablet = profile.sync.token, owner = { authorization: 'Bearer ' + token }
    const publish = async (grant: string, body: Uint8Array, generation = library.generation) =>
        (await fetch(path, { method: 'PUT', headers: { 'x-device-token': grant, 'x-weft-generation': String(generation) }, body: new Uint8Array(body) })).status
    const body = new Uint8Array([1, 0, 0, 0, 3, 0, 0, 0, 1])
    const packet = vault.seal(Kind.TabletStatus, body)
    try {
        const usage = await cloud.store.usageTotal('self')
        const device = (await cloud.store.lookup('device', tablet))!.grant
        expect(await library.tabletStatus()).toEqual([{ device, phase: 'waiting' }])
        expect((await fetch(path, { method: 'PUT', headers: owner, body: new Uint8Array(packet) })).status).toBe(403)
        expect((await fetch(path, { headers: { 'x-device-token': tablet } })).status).toBe(403)
        expect(await publish(await cloud.store.mintDeviceToken('other', 'tablet'), packet)).toBe(404)
        expect(await publish(tablet, packet, library.generation + 1)).toBe(409)
        expect(await publish(tablet, body)).toBe(400)
        expect(await publish(tablet, new Uint8Array(67))).toBe(413)
        expect(await publish(tablet, packet)).toBe(204)
        const raw = await fetch(path, { headers: owner })
        expect(raw.headers.get('cache-control')).toContain('no-store')
        const [row] = await raw.json()
        expect(row).toEqual({ device, ageMs: expect.any(Number), sealed: Buffer.from(packet).toString('hex') })
        expect(await library.tabletStatus()).toEqual([{ device, ageMs: expect.any(Number), phase: 'syncing',
            scanned: 3, pending: 1, confirmed: 2 }])
        // Neither an old packet purpose nor impossible counts can signal completion.
        const second = await cloud.store.mintDeviceToken('self', 'second')
        expect((await library.tabletStatus()).map(s => s.phase).sort()).toEqual(['syncing', 'waiting'])
        expect(await publish(second, vault.seal(Kind.Cover, body))).toBe(204)
        expect((await library.tabletStatus()).map(s => s.phase).sort()).toEqual(['syncing', 'waiting'])
        expect(await publish(second, vault.seal(Kind.TabletStatus, Uint8Array.of(1, 0, 0, 0, 1, 0, 0, 0, 2)))).toBe(204)
        expect(await library.tabletStatus()).toHaveLength(1)
        expect(await publish(second, vault.seal(Kind.TabletStatus, new Uint8Array(9)))).toBe(204)
        expect((await library.tabletStatus()).map(s => s.phase).sort()).toEqual(['checking', 'syncing'])
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0, 0)))).toBe(204)
        const blocked = (await library.tabletStatus()).find(s => s.device === device)
        expect(blocked?.phase).toBe('oversized')
        expect(blocked?.scanned).toBeUndefined()
        // The paired scan can have confirmed files before the total is known.
        body[0] = 0
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect((await library.tabletStatus()).find(s => s.device === device)).toMatchObject({
            phase: 'checking', scanned: 3, pending: 1, confirmed: 2,
        })
        body[8] = 0
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect((await library.tabletStatus()).find(s => s.device === device)).toMatchObject({
            phase: 'checking', scanned: 3, pending: 0, confirmed: 3,
        })
        body[8] = 1
        body[0] = 2
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect((await library.tabletStatus()).find(s => s.device === device)).toMatchObject({
            phase: 'oversized', scanned: 3, pending: 1, confirmed: 2,
        })
        body[8] = 0
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect((await library.tabletStatus()).find(s => s.device === device)).toBeUndefined()
        body[0] = 1
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        const latest = () => library.tabletStatus().then(rows => rows.find(s => s.device === device))
        expect(await latest()).toMatchObject({ phase: 'synced', syncConfirmed: true })
        fault.stale = true
        expect(await latest()).toMatchObject({ phase: 'disconnected', syncConfirmed: true })
        fault.stale = false
        body[0] = 0x13
        body[8] = 2
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect(await latest()).toMatchObject({ phase: 'paired', display: 'awake', confirmed: 3, pending: 0, pairedPending: 2 })
        fault.stale = true
        expect((await latest())?.phase).toBe('disconnected')
        expect((await latest())?.display).toBeUndefined()
        expect((await latest())?.syncConfirmed).toBeUndefined()
        fault.stale = false
        body[0] = 0x24
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect(await latest()).toMatchObject({ phase: 'stalled', display: 'asleep', confirmed: 1, pending: 2 })
        body.set([0x15, 0, 3, 0, 2, 0, 1, 0, 4])
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect(await latest()).toMatchObject({ phase: 'syncing', confirmed: 1, pending: 2, transferring: 1, pairedPending: 4 })
        body[6] = 3
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect(await latest()).toBeUndefined()
        body[0] = 0x34
        expect(await publish(tablet, vault.seal(Kind.TabletStatus, body))).toBe(204)
        expect(await latest()).toBeUndefined()
        expect(await cloud.store.revoke('self', 'device', device)).toBe(true)
        expect(await latest()).toBeUndefined()
        expect(await publish(tablet, packet)).toBe(401)
        expect(await cloud.store.usageTotal('self')).toBe(usage)
        fault.missing = true
        await expect(library.tabletStatus()).rejects.toThrow('Tablet status unavailable')
        await library.refresh()
    } finally {
        vault.free()
    }
}, 30_000)

test('tablet reports pending discovery until both the file and its upload are confirmed', async () => {
    await using db = await testDatabase()
    await using relay = await fixture(db.url)
    const { library, profile, fault } = relay
    const root = mkdtempSync(join(tmpdir(), 'weft-status-')), live = join(root, 'tablet')
    const config = join(root, 'profile')
    const waiting = crypto.randomUUID(), page = crypto.randomUUID()
    const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    const doc = RmDocument.empty(page)
    applyOps(doc, { shapes: [] }, [{ type: 'insert-image', assetUuid, filename,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], { authorUuid: page })
    const add = (id: string, doc: RmDocument) => {
        mkdirSync(join(live, id, page), { recursive: true })
        writeFileSync(join(live, id, page + '.rm'), doc.serialize())
        writeFileSync(join(live, id + '.content'), JSON.stringify({ fileType: 'notebook', formatVersion: 2,
            cPages: { uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }] } }))
        writeFileSync(join(live, id + '.metadata'), JSON.stringify({ type: 'DocumentType', visibleName: id, parent: '' }))
    }
    mkdirSync(live)
    writeFileSync(config, JSON.stringify(profile), { mode: 0o600 })
    const child = Bun.spawn([process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd',
        '--no-dbus', '--port', '0', '--xochitl-dir', live, '--cloud-config', config], { stderr: 'pipe', stdout: 'ignore' })
    const until = async (predicate: (s: TabletSyncStatus) => boolean) => {
        for (let i = 0; i < 250 && child.exitCode === null; i++) {
            const [s] = await library.tabletStatus()
            if (s && predicate(s)) return s
            await Bun.sleep(100)
        }
        throw Error('Tablet status stalled')
    }
    try {
        expect((await until(s => s.phase === 'empty')).scanned).toBe(0)
        add(waiting, doc)
        add(crypto.randomUUID(), RmDocument.empty(page))
        const partial = await until(s => s.phase === 'syncing' && s.confirmed === 1)
        expect(partial.scanned).toBe(2)
        expect(partial.pending).toBe(1)
        const staged = fault.staged
        fault.refuse = true
        writeFileSync(join(live, waiting, page, filename), await Bun.file('fixtures/test-photo.png').bytes())
        await until(s => {
            expect(s.phase).not.toBe('synced')
            return fault.refusals > 0 && s.phase === 'checking'
        })
        // The notebook save was accepted while its directory registration failed.
        expect(fault.staged).toBeGreaterThan(staged)
        await library.refresh()
        expect(library.list()).toHaveLength(1)
        fault.refuse = false
        const done = await until(s => s.phase === 'synced')
        expect(done.confirmed).toBe(2)
        expect(done.pending).toBe(0)
        await library.refresh()
        expect(library.list()).toHaveLength(2)
        await library.setSync(waiting, false)
        const eligible = await until(s => s.phase === 'synced' && s.scanned === 1)
        expect(eligible.confirmed).toBe(1)
        fault.missing = true
        // An old relay can lack this route. Writes must still complete.
        add(crypto.randomUUID(), RmDocument.empty(page))
        for (let i = 0; i < 150 && (!fault.misses || library.list().length < 3); i++) {
            await library.refresh()
            await Bun.sleep(100)
        }
        expect(fault.misses).toBeGreaterThan(0)
        expect(library.list()).toHaveLength(3)
    } finally {
        child.kill()
        await child.exited
        rmSync(root, { recursive: true, force: true })
    }
}, 90_000)
