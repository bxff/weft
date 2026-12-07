import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { Pen, PenColor, RmDocument, crdtId, linearizeRootText } from '../packages/rm-format/src'
import { encodeOp, lineBlockToAddOp, type Op } from '../packages/sync-engine/src/ops'
import { inkRm } from './device-blob'
import { startTestRelay } from './test-relay'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const auth = { authorization: 'Bearer dev:image-recovery' }
test.use({ serviceWorkers: 'block' })

async function notebook(context: BrowserContext, origin: string, useDevSession = true, initialInk: number | null = 0) {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const api = `${origin}/api/documents/${doc}/pages/${sheet}`
    const pair = await context.request.post(`${origin}/api/pair`, { headers: auth, data: { label: 'fixture' } })
    expect(pair.ok()).toBe(true)
    const headers = { 'x-device-token': (await pair.json()).token }
    expect((await context.request.put(`${origin}/api/documents`, { headers, data: { documents: [{
        id: doc, name: 'Competing placements', type: 'notebook', parent: '',
        pages: [{ id: sheet }], createdTime: 1, lastModified: 1,
    }] } })).ok()).toBe(true)
    const putNative = async (lines: number) => {
        expect((await context.request.put(`${api}/rm`, { headers, data: Buffer.from(await inkRm(lines)) })).ok()).toBe(true)
    }
    if (initialInk !== null) await putNative(initialInk)
    if (useDevSession) await context.addInitScript(() => {
        localStorage.setItem('weft-server-url', location.origin)
        localStorage.setItem('weft-dev-user', 'image-recovery')
        localStorage.setItem('weft-clerk-pk', '')
    })
    return { doc, sheet, api, here: `${origin}/app/${doc}/${sheet}`, putNative,
        read: async () => {
            const r = await context.request.get(`${api}/rm`, { headers: auth })
            expect(r.ok()).toBe(true)
            const native = RmDocument.parse(new Uint8Array(await r.body()))
            const items = [...native.tree().walk()].map(([, item]) => item)
            return { images: items.filter(i => i.kind === 'image').length, lines: items.filter(i => i.kind === 'line').length }
        } }
}

async function drop(page: Page) {
    const dataTransfer = await page.evaluateHandle(png => {
        const dt = new DataTransfer()
        dt.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'photo.png', { type: 'image/png' }))
        return dt
    }, png)
    const box = (await page.locator('.tl-canvas').boundingBox())!
    await page.dispatchEvent('.tl-canvas', 'drop', { dataTransfer, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 })
}

async function draw(page: Page) {
    const box = (await page.locator('.tl-canvas').boundingBox())!
    await page.keyboard.press('d')
    await page.mouse.move(box.x + 165, box.y + 165)
    await page.mouse.down()
    await page.mouse.move(box.x + 235, box.y + 190, { steps: 8 })
    await page.mouse.up()
}

const ready = async (page: Page, url: string) => {
    await page.goto(url)
    await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
}

test('a guarded general save fences photo publication on the same page', async ({ context, page }) => {
    test.skip(process.env.PUBLIC_GUARDED_SAVES !== '1', 'Requires the guarded build')
    const server = await startTestRelay({ WEFT_ENABLE_GUARDED_SAVES: '1' }, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, server.origin)
        let allowGeneral = false
        const groups: Array<{ kind: 'general' | 'photo'; id: string | undefined }> = []
        const requests: string[] = []
        await page.route(`${n.api}/snapshot-batch`, async route => {
            const id = route.request().headers()['x-snapshot-publication-id']
            groups.push({ kind: 'general', id })
            if (!allowGeneral) return route.fulfill({ status: 503 })
            return route.continue()
        })
        page.on('request', request => {
            if (!request.url().startsWith(n.api)) return
            if (request.method() === 'PUT') requests.push(request.url())
            if (request.url().endsWith('/snapshot-once')) {
                groups.push({ kind: 'photo', id: request.headers()['x-weft-publication-id'] })
            }
        })
        await ready(page, n.here)
        const line = 'General draft before photo'
        await page.evaluate(async text => {
            const c = (window as any).__weftController
            await c.editRootText({ create: {}, inserts: [{ afterKey: null, text }] })
        }, line)
        await expect.poll(() => groups.length).toBeGreaterThan(0)
        await drop(page)
        await expect.poll(() => page.evaluate(() => (window as any).__weftController.session.pendingCount)).toBe(2)
        expect(requests).toEqual([])
        expect(await n.read()).toEqual({ images: 0, lines: 0 })
        allowGeneral = true
        await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        expect(groups.at(0)?.id).toBeTruthy()
        expect(groups.at(-1)?.kind).toBe('photo')
        for (const request of groups.slice(0, -1)) expect(request).toEqual(groups[0])
        expect(groups.at(-1)?.id).toBeTruthy()
        expect(groups.at(-1)?.id).not.toBe(groups[0]?.id)
        const written = await context.request.get(`${n.api}/rm`, { headers: auth })
        const native = RmDocument.parse(new Uint8Array(await written.body()))
        const root = native.tree().rootText
        expect(root && linearizeRootText(root).flatMap(p => p.spans.map(s => s.text)).join('')).toBe(line)
    } finally { await server.stopAndWait() }
})

test('a live browser keeps a delayed stroke erased and a subsequent photo still syncs', async ({ context, page }) => {
    const server = await startTestRelay({}, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, server.origin)
        await ready(page, n.here)
        const state = () => page.evaluate(() => {
            const c = (window as any).__weftController
            return {
                connected: !!c.session.transport.pageEventsConnection,
                cursor: c.session.opCursor,
                rendered: c.inkShapes.size,
            }
        })
        await expect.poll(async () => (await state()).connected).toBe(true)
        const author = crypto.randomUUID()
        const original = await context.request.get(`${n.api}/rm`, { headers: auth })
        expect(original.ok()).toBe(true)
        const native = RmDocument.parse(new Uint8Array(await original.body()))
        const line = native.appendLine({
            kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
            timestamp: crdtId(0, 0), moveId: null,
            points: [100, 200].map(x => ({ x, y: 120, width: 30, speed: 0, direction: 0, pressure: 128 })),
        }, { authorUuid: author })
        const delayed = lineBlockToAddOp(native, line)
        const append = async (op: Op) => {
            const response = await context.request.post(`${n.api}/ops`, {
                headers: auth,
                data: { author, ops: [Buffer.from(encodeOp(op)).toString('base64')] },
            })
            expect(response.ok()).toBe(true)
            return (await response.json()).lastSeq
        }
        const eraseSeq = await append({ op: 'tombstone', id: delayed.id })
        await expect.poll(state).toEqual({ connected: true, cursor: eraseSeq, rendered: 0 })
        const addSeq = await append(delayed)
        await expect.poll(state).toEqual({ connected: true, cursor: addSeq, rendered: 0 })
        await drop(page)
        await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
    } finally { await server.stopAndWait() }
})

for (const fault of ['malformed', 'mixed'] as const) {
    test(`a ${fault} authority cannot authorize an image publication`, async ({ context, page }) => {
        const server = await startTestRelay({}, { staticDir: 'apps/web/build' })
        try {
            const n = await notebook(context, server.origin)
            const endpoint = fault === 'malformed' ? 'snapshot' : 'ops'
            await page.route(url => url.pathname === new URL(`${n.api}/${endpoint}`).pathname, async route => {
                if (route.request().method() !== 'GET') return route.continue()
                const response = await route.fetch()
                await route.fulfill({
                    response,
                    headers: { ...response.headers(), 'x-weft-snapshot-authority': fault === 'malformed' ? 'relay' : crypto.randomUUID() },
                })
            })
            const writes: string[] = []
            page.on('request', req => {
                if (req.url().startsWith(n.api) && req.method() === 'PUT') writes.push(req.url())
            })
            await ready(page, n.here)
            await drop(page)
            await page.getByTestId('held-images').locator('summary').click()
            await expect(page.getByTestId('held-image')).toContainText('Not placed')
            expect(writes).toEqual([])
            expect(await n.read()).toEqual({ images: 0, lines: 0 })
        } finally { await server.stopAndWait() }
    })
}

test('an unstamped nonempty operation tail cannot enter a photo publication', async ({ context, page }) => {
    const server = await startTestRelay({}, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, server.origin)
        const original = await context.request.get(`${n.api}/rm`, { headers: auth })
        expect(original.ok()).toBe(true)
        const other = RmDocument.parse(new Uint8Array(await original.body()))
        const author = crypto.randomUUID()
        const line = other.appendLine({
            kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
            timestamp: crdtId(0, 0), moveId: null,
            points: [100, 200].map(x => ({ x, y: 120, width: 30, speed: 0, direction: 0, pressure: 128 })),
        }, { authorUuid: author })
        const op = Buffer.from(encodeOp(lineBlockToAddOp(other, line))).toString('base64')
        let delivered = 0
        await page.route(url => url.pathname === new URL(`${n.api}/ops`).pathname, async route => {
            if (route.request().method() !== 'GET') return route.continue()
            const since = Number(new URL(route.request().url()).searchParams.get('since'))
            const response = await route.fetch()
            const { snapshotSeq } = await response.json()
            delivered++
            // A different relay can have the same numeric snapshot sequence.
            await route.fulfill({ json: { snapshotSeq, head: 1, ops: since === 0 ? [{ seq: 1, op, author, ts: 1 }] : [] } })
        })
        const writes: string[] = []
        page.on('request', req => {
            if (req.url().startsWith(n.api) && req.method() === 'PUT') writes.push(req.url())
        })
        await ready(page, n.here)
        await drop(page)
        await page.getByTestId('held-images').locator('summary').click()
        await expect(page.getByTestId('held-image')).toContainText('Not placed')
        expect(delivered).toBeGreaterThan(0)
        expect(writes).toEqual([])
        expect(await n.read()).toEqual({ images: 0, lines: 0 })
    } finally { await server.stopAndWait() }
})

test('an exact-photo relay without operation authority headers still places photos when its tail is empty', async ({ context, page }) => {
    const sourceRoot = process.env.WEFT_IMAGE_RELAY_BEFORE_TAIL_AUTHORITY
    test.skip(!sourceRoot, 'Use a built relay checkout that has photo receipts and predates operation authority headers')
    const server = await startTestRelay({}, { sourceRoot: sourceRoot!, staticDir: resolve('apps/web/build') })
    try {
        const n = await notebook(context, server.origin)
        const snapshot = await context.request.get(`${n.api}/snapshot`, { headers: auth })
        const tail = await context.request.get(`${n.api}/ops?since=0`, { headers: auth })
        expect(snapshot.headers()['x-weft-snapshot-authority']).toBeTruthy()
        expect(tail.headers()['x-weft-snapshot-authority']).toBeUndefined()
        expect((await tail.json()).ops).toEqual([])
        await ready(page, n.here)
        await drop(page)
        await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
    } finally { await server.stopAndWait() }
})

test('two browser clients with the same predecessor place both photos without repeating either', async ({ context, page }) => {
    const relay = await startTestRelay({}, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, relay.origin)
        const peer = await context.newPage()
        await Promise.all([ready(page, n.here), ready(peer, n.here)])
        const release: (() => void)[] = []
        const bases: string[] = []
        const competing: { id: string; bytes: string; response?: number }[] = []
        for (const client of [page, peer]) {
            let first = true
            await client.route(`${n.api}/snapshot-once`, async route => {
                const req = route.request()
                if (client === peer) competing.push({ id: req.headers()['x-weft-publication-id']!, bytes: req.postData()! })
                if (first) {
                    first = false
                    bases.push(req.headers()['x-weft-publication-base']!)
                    await new Promise<void>(resolve => { release[client === page ? 0 : 1] = resolve })
                }
                const response = await route.fetch()
                if (client === peer) competing.at(-1)!.response = response.status()
                return route.fulfill({ response })
            })
        }
        await Promise.all([drop(page), drop(peer)])
        await expect.poll(() => !!release[0] && !!release[1]).toBe(true)
        expect(bases[0]).toBe(bases[1])
        release[0]!()
        await expect.poll(async () => (await n.read()).images).toBe(1)
        release[1]!()
        await expect.poll(async () => (await n.read()).images).toBe(2)
        expect(competing.map(r => r.response)).toEqual([409, 200])
        expect(competing[0]!.id).toBe(competing[1]!.id)
        expect(competing[0]!.bytes).not.toBe(competing[1]!.bytes)
        await expect(peer.getByTestId('held-images')).toHaveCount(0)
    } finally { await relay.stopAndWait() }
})

for (const fault of ['prepared and unsent', 'accepted response lost', 'restore before accepted write'] as const) {
    test(`restart with photo ${fault} does not block a new photo or stroke`, async ({ context, page }) => {
        test.setTimeout(75_000)
        const dir = await mkdtemp(join(tmpdir(), 'weft-browser-photo-restart-'))
        const live = join(dir, 'live'), archive = join(dir, 'old')
        await mkdir(live)
        const opts = { db: join(live, 'db.sqlite'), staticDir: 'apps/web/build' }
        let relay = await startTestRelay({}, opts)
        const port = relay.port
        try {
            const n = await notebook(context, relay.origin)
            if (fault === 'restore before accepted write') {
                await relay.stopAndWait()
                await cp(live, archive, { recursive: true })
                relay = await startTestRelay({}, { ...opts, port })
            }
            let oldId = ''
            if (fault === 'prepared and unsent') {
                await ready(page, n.here)
                await page.evaluate(() => {
                    const w = window as any, disk = w.__weftController.session.storage
                    const set = disk.setStrict.bind(disk)
                    disk.setStrict = async (key: string, payload: Uint8Array) => {
                        await set(key, payload)
                        if (payload[0] === 3) {
                            w.__durableUnsentImage = true
                            await new Promise<void>(() => {})
                        }
                    }
                })
                await drop(page)
                await expect.poll(() => page.evaluate(() => !!(window as any).__durableUnsentImage)).toBe(true)
                expect((await n.read()).images).toBe(0)
            } else {
                await page.route(`${n.api}/snapshot-once`, async route => {
                    if (oldId) return route.abort('connectionreset')
                    oldId = route.request().headers()['x-weft-publication-id']!
                    expect((await route.fetch()).ok()).toBe(true)
                    return route.abort('connectionreset')
                })
                await ready(page, n.here)
                await drop(page)
                await expect.poll(async () => (await n.read()).images).toBe(1)
            }
            await page.close()
            await relay.stopAndWait()
            if (fault === 'restore before accepted write') {
                await rm(live, { recursive: true, force: true })
                await cp(archive, live, { recursive: true })
            }
            relay = await startTestRelay({}, { ...opts, port })
            const opened = await context.newPage()
            await opened.goto(n.here)
            const unknown = fault === 'restore before accepted write'
            const held = fault !== 'accepted response lost'
            if (held) {
                await opened.getByText('1 image save needs attention').click()
                await expect(opened.getByTestId('held-image')).toContainText(unknown ? 'Placement not confirmed' : 'Not placed')
                const download = opened.waitForEvent('download')
                await opened.getByRole('button', { name: 'Download photo' }).click()
                expect(await readFile((await (await download).path())!)).toEqual(Buffer.from(png, 'base64'))
                if (unknown) {
                    const missing = await context.request.get(`${n.api}/assets/${oldId}.png`, { headers: auth })
                    expect(missing.status()).toBe(404)
                    // A visible held job is not authorization to read bytes;
                    // even after the list opened, live authorization can fail.
                    const grants = new URL('/api/documents', n.here).href
                    await opened.route(grants, route => route.fulfill({ status: 401 }))
                    let unauthorizedDownloads = 0
                    opened.on('download', () => unauthorizedDownloads++)
                    await opened.getByRole('button', { name: 'Download photo' }).click()
                    await expect(opened.getByTestId('held-images').getByRole('alert')).toBeVisible()
                    expect(unauthorizedDownloads).toBe(0)
                    await opened.unroute(grants)
                }
            } else {
                await expect(opened.getByTestId('sync-status')).toHaveText('synced')
                await expect(opened.getByTestId('held-images')).toHaveCount(0)
            }
            await expect(opened.locator('.tl-canvas')).toBeVisible()
            expect((await n.read()).images).toBe(held ? 0 : 1)
            await drop(opened)
            await draw(opened)
            await expect.poll(n.read, { timeout: 15_000 }).toEqual({ images: held ? 1 : 2, lines: 1 })
            if (held) {
                opened.once('dialog', dialog => dialog.accept())
                await opened.getByRole('button', { name: 'Remove local copy' }).click()
                await expect(opened.getByTestId('held-images')).toHaveCount(0)
                expect(await n.read()).toEqual({ images: 1, lines: 1 })
            }
        } finally {
            await relay.stopAndWait()
            await rm(dir, { recursive: true, force: true })
        }
    })
}

test('a legacy raw image remains local without blocking ordinary queued edits', async ({ context, page }) => {
    const relay = await startTestRelay({}, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, relay.origin)
        const author = crypto.randomUUID(), asset = crypto.randomUUID()
        await page.goto(`${relay.origin}/library`)
        await page.evaluate(async ({ author, asset, doc, sheet }) => {
            sessionStorage.setItem('weft-author-uuid', author)
            const key = `page/${doc}/${sheet}/pending/${author}`
            await new Promise<void>((resolve, reject) => {
                const open = indexedDB.open('weft', 1)
                open.onerror = () => reject(open.error)
                open.onupgradeneeded = () => open.result.createObjectStore('pages')
                open.onsuccess = () => {
                    const db = open.result
                    const tx = db.transaction('pages', 'readwrite')
                    tx.objectStore('pages').put(new TextEncoder().encode(JSON.stringify([
                        { type: 'insert-image', assetUuid: asset, filename: `${asset}.png`, vertices: [] },
                        { type: 'create-layer', label: 'Independent legacy layer' },
                    ])), key)
                    tx.oncomplete = () => { db.close(); resolve() }
                    tx.onabort = () => { db.close(); reject(tx.error) }
                }
            })
        }, { author, asset, doc: n.doc, sheet: n.sheet })
        await page.goto(n.here)
        await expect(page.getByTestId('held-images')).toContainText('Older image draft needs attention')
        await expect(page.getByRole('button', { name: 'Download photo' })).toHaveCount(0)
        await expect.poll(async () => {
            const res = await context.request.get(`${n.api}/rm`, { headers: auth })
            expect(res.ok()).toBe(true)
            return RmDocument.parse(new Uint8Array(await res.body())).layers().map(layer => layer.label)
        }).toContain('Independent legacy layer')
        expect((await n.read()).images).toBe(0)
    } finally { await relay.stopAndWait() }
})

test('a refused oversized placement is held and a later image and ink still sync', async ({ context, page }) => {
    const relay = await startTestRelay({}, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, relay.origin)
        await ready(page, n.here)
        let first = true
        await page.route(`${n.api}/snapshot-once`, async route => {
            if (!first) return route.continue()
            first = false
            return route.fulfill({ status: 413, json: { error: 'too large' } })
        })
        await drop(page)
        await page.getByText('1 image save needs attention').click()
        await expect(page.getByTestId('held-image')).toContainText('Placement not confirmed')
        await drop(page)
        await draw(page)
        await expect.poll(n.read).toEqual({ images: 1, lines: 1 })
    } finally { await relay.stopAndWait() }
})

test('a failed browser photo transaction is not presented as a saved draft and never uploads', async ({ context, page }) => {
    const relay = await startTestRelay({}, { staticDir: 'apps/web/build' })
    try {
        const n = await notebook(context, relay.origin)
        await ready(page, n.here)
        await page.evaluate(() => {
            const disk = (window as any).__weftController.session.storage
            disk.setPairStrict = async () => { throw new DOMException('Test aborted photo transaction', 'QuotaExceededError') }
        })
        const writes: string[] = []
        page.on('request', req => {
            if (req.method() === 'PUT' && req.url().startsWith(n.api)) writes.push(req.url())
        })
        await drop(page)
        await expect(page.getByTestId('sync-status')).not.toHaveText('synced')
        await page.getByTestId('sync-toggle').click()
        await expect(page.getByTestId('sync-panel')).toContainText('This image was not saved in your browser. Keep the original')
        await expect(page.getByTestId('sync-panel')).not.toContainText('nothing is lost')
        await expect(page.getByTestId('held-images')).toHaveCount(0)
        expect(writes).toEqual([])
        expect(await n.read()).toEqual({ images: 0, lines: 0 })
    } finally { await relay.stopAndWait() }
})

for (const switchDuringBinding of [false, true]) test(switchDuringBinding
    ? 'a cold Clerk editor fences a photo when its account changes during binding'
    : 'a cold Clerk editor pins photo saves to its first verified account', async ({ context, page }) => {
    const relay = await startTestRelay({}, { staticDir: 'apps/web/build' })
    const releaseOwnerPull = Promise.withResolvers<void>()
    const ownerPullRequested = Promise.withResolvers<void>()
    try {
        const n = await notebook(context, relay.origin, false)
        await page.addInitScript(() => {
            let subject = 'image-recovery'
            const config = 'fixture-publishable-key', issuer = 'https://fixture-issuer.test'
            localStorage.setItem('weft-server-url', location.origin)
            localStorage.setItem('weft-clerk-pk', config)
            const clerk = {
                get user() { return { id: subject } },
                get session() {
                    const account = subject
                    const claims = { sub: account, iss: issuer, exp: Date.now() / 1000 + 3600 }
                    return { id: 'sess_' + account, getToken: async () => `fixture.${btoa(JSON.stringify(claims))}.signature` }
                },
            }
            let loaded = false
            let ready!: () => void
            const load = new Promise<typeof clerk>(resolve => { ready = () => { loaded = true; resolve(clerk) } })
            Object.assign(window, {
                __WEFT_CLERK_MOCK__: {
                    then: load.then.bind(load),
                    get user() { return loaded ? clerk.user : undefined },
                    get session() { return loaded ? clerk.session : undefined },
                },
                releasePhotoClerk: () => ready(),
                switchPhotoAccount: () => {
                    subject = 'other-photo-account'
                    const key = `weft-clerk-active/${encodeURIComponent(location.origin)}/${encodeURIComponent(config)}`
                    const newValue = JSON.stringify(['clerk', issuer, subject])
                    localStorage.setItem(key, newValue)
                    window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
                },
            })
        })
        // Exercise the app's Clerk owner timing against the isolated fixture
        // relay. The standalone hosted fixture covers signed token verification.
        const snapshotPath = new URL(`${n.api}/snapshot`).pathname
        let holdOwnerPull = false
        await page.route(`${relay.origin}/api/**`, async route => {
            const request = route.request()
            const headers = request.headers()
            if (holdOwnerPull && request.method() === 'GET' && new URL(request.url()).pathname === snapshotPath) {
                ownerPullRequested.resolve()
                await releaseOwnerPull.promise
            }
            if (!headers.authorization?.startsWith('Bearer fixture.')) return route.continue()
            const claims = JSON.parse(Buffer.from(headers.authorization.split('.')[1]!, 'base64').toString())
            return route.continue({ headers: { ...headers, authorization: 'Bearer dev:' + claims.sub } })
        })
        const writes: string[] = []
        page.on('request', req => {
            if (req.method() === 'PUT' && req.url().startsWith(n.api)) writes.push(req.url())
        })
        await page.goto(n.here)
        await page.waitForFunction(() => !!(window as any).__weftController?.session)
        await page.evaluate(() => {
            const w = window as any
            const controller = w.coldPhotoController = w.__weftController
            const bindImageOwner = controller.bindImageOwner
            const binding = new Promise<void>(resolve => { w.releasePhotoOwnerBinding = resolve })
            controller.bindImageOwner = async () => {
                await binding
                return bindImageOwner.call(controller)
            }
            w.releasePhotoClerk()
        })
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        // Let bootstrap finish without an owner, even if it needs multiple
        // reads. Then hold the owner-scoped pull during the first photo save.
        holdOwnerPull = true
        await page.evaluate(() => (window as any).releasePhotoOwnerBinding())
        await page.waitForFunction(() => {
            const w = window as any
            return !!w.coldPhotoController?.imageOwner && !w.coldPhotoController.session.imagePlacementAuthority
        })
        await ownerPullRequested.promise
        await page.evaluate(() => {
            const w = window as any
            const controller = w.coldPhotoController
            const track = controller.trackCommand
            controller.trackCommand = (command: Promise<unknown>) => {
                controller.trackCommand = track
                w.firstPhotoCommand = command.then(() => {}, () => {})
                return track.call(controller, command)
            }
        })
        await drop(page)
        await page.waitForFunction(() => !!(window as any).firstPhotoCommand)
        if (switchDuringBinding) {
            await page.evaluate(() => (window as any).switchPhotoAccount())
            await expect(page.getByText(/Notebook paused because the connection changed/)).toBeVisible()
            releaseOwnerPull.resolve()
            await page.evaluate(() => (window as any).firstPhotoCommand)
            expect(await page.evaluate(async () => (await (window as any).coldPhotoController.session.storage
                .keys('image-photo-v1/')).length)).toBe(0)
            expect(writes).toEqual([])
            expect(await n.read()).toEqual({ images: 0, lines: 0 })
            return
        }
        releaseOwnerPull.resolve()
        await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
        await expect(page.getByTestId('sync-status')).toHaveText('synced')

        await page.route(`${n.api}/snapshot-once`, route => route.fulfill({ status: 413 }))
        await drop(page)
        await expect(page.getByText('1 image save needs attention')).toBeVisible()
        const writeCount = writes.length
        const { held, owner } = await page.evaluate(() => {
            const controller = (window as any).coldPhotoController
            return { held: controller.heldImageState.jobs[0].id as string, owner: controller.imageOwner as string }
        })
        expect(owner).toBeTruthy()
        await page.evaluate(() => (window as any).switchPhotoAccount())
        await expect(page.getByText(/Notebook paused because the connection changed/)).toBeVisible()
        const result = await page.evaluate(async ({ held, owner, png }) => {
            const w = window as any
            const controller = w.coldPhotoController
            const downloadBlocked = await controller.downloadHeldImage(held).then(() => false, () => true)
            const removalBlocked = await controller.discardHeldImage(held).then(() => false, () => true)
            // Explicitly invoke the stale editor's handler despite the UI fence.
            const file = new File([Uint8Array.from(atob(png), char => char.charCodeAt(0))], 'stale.png', { type: 'image/png' })
            await w.__weftEditor.putExternalContent({ type: 'files', files: [file] })
            return {
                sameController: w.__weftController === controller,
                sameOwner: controller.imageOwner === owner,
                scopeFenced: controller.session.opts.imagePublicationScope() === null,
                downloadBlocked, removalBlocked,
                localPhotos: (await controller.session.storage.keys('image-photo-v1/')).length,
            }
        }, { held, owner, png })
        expect(result).toEqual({
            sameController: true, sameOwner: true, scopeFenced: true,
            downloadBlocked: true, removalBlocked: true, localPhotos: 1,
        })
        expect(writes).toHaveLength(writeCount)
        expect(await n.read()).toEqual({ images: 1, lines: 0 })
    } finally {
        releaseOwnerPull.resolve()
        await relay.stopAndWait()
    }
})

function startPhotoTestRelay(options: { db?: string; port?: string } = {}) {
    return startTestRelay({}, { ...options, staticDir: 'apps/web/build' })
}

test('adopting a departed tab must not report synced after an exact send fails', async ({ context, page }) => {
    const server = await startPhotoTestRelay()
    const releaseRetry = Promise.withResolvers<void>()
    try {
        const n = await notebook(context, server.origin)
        await ready(page, n.here)
        let firstId: string | undefined
        const firstRequestAborted = Promise.withResolvers<void>()
        await page.route(`${n.api}/snapshot-once`, async route => {
            firstId = route.request().headers()['x-weft-publication-id']
            await route.abort('connectionreset')
            firstRequestAborted.resolve()
        })
        await drop(page)
        await firstRequestAborted.promise
        expect(firstId).toBeTruthy()
        await page.close({ runBeforeUnload: false })
        expect(await n.read()).toEqual({ images: 0, lines: 0 })

        const reopened = await context.newPage()
        const attempted: string[] = []
        await reopened.route(`${n.api}/snapshot-once`, async route => {
            attempted.push(route.request().headers()['x-weft-publication-id']!)
            if (attempted.length === 1) return route.fulfill({ status: 502 })
            await releaseRetry.promise
            return route.continue()
        })
        await reopened.goto(n.here)
        await expect(reopened.getByTestId('sync-status')).toHaveText('offline')
        expect(attempted[0]).toBe(firstId)
        const state = await reopened.evaluate(async () => {
            const session = (window as any).__weftController.session
            return {
                pending: session.pendingCount,
                records: (await session.storage.keys('image-publication-v1/')).length,
            }
        })
        expect(state).toEqual({ pending: 1, records: 1 })
        // The timer can already have fired. Observe the exact request while
        // the response is held instead of sampling its internal timer handle.
        await expect.poll(() => attempted.length).toBeGreaterThan(1)
        expect(attempted[1]).toBe(firstId)
        releaseRetry.resolve()
        await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
        expect(attempted.every(id => id === firstId)).toBe(true)
        await expect(reopened.getByTestId('sync-status')).toHaveText('synced')
    } finally {
        releaseRetry.resolve()
        await server.stopAndWait()
    }
})

test('a usable cached editor can stage a photo while the authority request is still running', async ({ context, page }) => {
    const server = await startPhotoTestRelay()
    try {
        const n = await notebook(context, server.origin)
        await ready(page, n.here)
        const authority = (await context.request.get(`${n.api}/snapshot`, { headers: auth })).headers()['x-weft-snapshot-authority']
        expect(authority).toBeTruthy()
        let entered = false
        let releaseSnapshot!: () => void
        const paused = new Promise<void>(resolve => { releaseSnapshot = resolve })
        await page.route(`${n.api}/snapshot`, async route => {
            if (route.request().method() === 'GET') {
                entered = true
                await paused
            }
            await route.continue()
        })
        await page.reload()
        await expect.poll(() => entered).toBe(true)
        await page.waitForFunction(() => !!(window as any).__weftController?.session)
        const session = await page.evaluateHandle(() => (window as any).__weftController.session)
        await drop(page)
        await expect.poll(() => session.evaluate(async s => (await s.storage.keys('image-photo-v1/')).length)).toBe(1)
        releaseSnapshot()
        await expect.poll(async () => {
            const image = (await n.read()).images
            const held = await page.getByTestId('held-images').count()
            return { image, held }
        }).not.toEqual({ image: 0, held: 0 })
        expect(await n.read()).toEqual({ images: 1, lines: 0 })
    } finally { await server.stopAndWait() }
})

for (const delayed of ['snapshot', 'tail'] as const) test(`an old cached placement does not bind to a restored relay at the same URL while awaiting the ${delayed}`, async ({ context, page }) => {
    const dir = await mkdtemp(join(tmpdir(), 'weft-photo-restored-audit-'))
    const live = join(dir, 'live')
    const saved = join(dir, 'archive')
    await mkdir(live)
    let server = await startPhotoTestRelay({ db: join(live, 'relay.sqlite') })
    try {
        const n = await notebook(context, server.origin)
        await ready(page, n.here)
        const snapshot = `${n.api}/snapshot`
        const originalAuthority = (await context.request.get(snapshot, { headers: auth })).headers()['x-weft-snapshot-authority']
        const originalPort = server.port
        await server.stopAndWait()
        await cp(live, saved, { recursive: true })
        server = await startPhotoTestRelay({ db: join(saved, 'relay.sqlite'), port: originalPort })
        const restoredAuthority = (await context.request.get(snapshot, { headers: auth })).headers()['x-weft-snapshot-authority']
        expect(restoredAuthority).toBeTruthy()
        expect(restoredAuthority).not.toBe(originalAuthority)

        let entered = false
        let releaseSnapshot!: () => void
        const paused = new Promise<void>(resolve => { releaseSnapshot = resolve })
        await page.route(url => url.href === snapshot || url.pathname === new URL(`${n.api}/ops`).pathname, async route => {
            const endpoint = new URL(route.request().url()).pathname.split('/').at(-1)
            if (route.request().method() === 'GET' && endpoint === (delayed === 'snapshot' ? 'snapshot' : 'ops')) {
                entered = true
                await paused
            }
            await route.continue()
        })
        const writes: string[] = []
        page.on('request', req => {
            if (req.url().startsWith(n.api) && req.method() === 'PUT') writes.push(req.url())
        })
        await page.reload()
        await expect.poll(() => entered).toBe(true)
        await page.waitForFunction(() => !!(window as any).__weftController?.session)
        const session = await page.evaluateHandle(() => (window as any).__weftController.session)
        await drop(page)
        await expect.poll(() => session.evaluate(async s => (await s.storage.keys('image-photo-v1/')).length)).toBe(1)
        releaseSnapshot()
        await expect(page.getByTestId('held-images')).toHaveCount(1)
        expect(writes).toEqual([])
        expect(await n.read()).toEqual({ images: 0, lines: 0 })
    } finally {
        await server.stopAndWait()
        await rm(dir, { recursive: true, force: true })
    }
})


test('remote plaintext still uploads an image and explains how to enable interrupted recovery', async () => {
    const browser = await chromium.launch({
        channel: process.env.WEFT_E2E_FULL_CHROMIUM === '1' ? 'chromium' : undefined,
        args: ['--host-resolver-rules=MAP weft-plain.test 127.0.0.1', '--no-proxy-server'],
    })
    const server = await startPhotoTestRelay()
    try {
        const context = await browser.newContext({ serviceWorkers: 'block' })
        const n = await notebook(context, server.origin)
        const page = await context.newPage()
        await ready(page, n.here.replace('127.0.0.1', 'weft-plain.test'))
        expect(await page.evaluate(() => ({ secure: window.isSecureContext, crypto: !!crypto.subtle, locks: !!navigator.locks })))
            .toEqual({ secure: false, crypto: false, locks: false })
        await expect(page.getByTestId('image-connection-help')).toContainText('HTTPS or at localhost')
        await drop(page)
        await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
    } finally {
        await browser.close()
        await server.stopAndWait()
    }
})

test('a same-URL restore to an empty checkpoint repaints the previously inked editor', async ({ context, page }) => {
    const dir = await mkdtemp(join(tmpdir(), 'weft-photo-empty-restore-'))
    const live = join(dir, 'live')
    const saved = join(dir, 'archive')
    await mkdir(live)
    let server = await startPhotoTestRelay({ db: join(live, 'relay.sqlite') })
    try {
        const n = await notebook(context, server.origin, true, null)
        const originalPort = server.port
        await server.stopAndWait()
        await cp(live, saved, { recursive: true })
        server = await startPhotoTestRelay({ db: join(live, 'relay.sqlite'), port: originalPort })
        await n.putNative(1)
        await ready(page, n.here)
        const ink = () => page.evaluate(() => {
            const c = (window as any).__weftController
            return {
                painted: c?.inkShapes?.size ?? -1,
                native: c?.session?.document?.blocks?.filter((b: any) => b.type === 'sceneLineItem').length ?? -1,
                authority: c?.session?.imagePlacementAuthority ?? null,
            }
        })
        await expect.poll(ink).toMatchObject({ painted: 1, native: 1 })
        const oldAuthority = (await ink()).authority
        expect(oldAuthority).toBeTruthy()
        await server.stopAndWait()
        server = await startPhotoTestRelay({ db: join(saved, 'relay.sqlite'), port: originalPort })
        const empty = await context.request.get(`${n.api}/snapshot`, { headers: auth })
        expect(empty.status()).toBe(204)
        const newAuthority = empty.headers()['x-weft-snapshot-authority']
        expect(newAuthority).not.toBe(oldAuthority)
        await page.reload()
        await expect.poll(async () => (await ink()).authority).toBe(newAuthority)
        await expect.poll(ink).toMatchObject({ painted: 0, native: 0 })
    } finally {
        await server.stopAndWait()
        await rm(dir, { recursive: true, force: true })
    }
})

test('an unmarked transient 503 on the placement asset retries instead of holding the photo', async ({ context, page }) => {
    const server = await startPhotoTestRelay()
    try {
        const n = await notebook(context, server.origin)
        await ready(page, n.here)
        const attempts: { url: string; hash: string | undefined }[] = []
        await page.route(`${n.api}/placement-assets/*`, async route => {
            if (route.request().method() !== 'PUT') return route.continue()
            attempts.push({
                url: route.request().url(),
                hash: route.request().headers()['x-weft-publication-asset-sha256'],
            })
            if (attempts.length === 1) return route.fulfill({ status: 503, body: 'Service temporarily unavailable' })
            return route.continue()
        })
        await drop(page)
        await expect.poll(() => attempts.length).toBeGreaterThan(0)
        await expect.poll(n.read, { timeout: 5_000 }).toEqual({ images: 1, lines: 0 })
        expect(attempts).toHaveLength(2)
        expect(attempts[0]?.hash).toMatch(/^[0-9a-f]{64}$/)
        expect(attempts[0]).toEqual(attempts[1])
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
    } finally { await server.stopAndWait() }
})

// Optional genuine release-skew run: build the deployed previous source once
// and set WEFT_PREVIOUS_RELEASE to that checkout in this spec's environment.
const previous = process.env.WEFT_PREVIOUS_RELEASE
test('old browser still uploads to the new relay using its unchanged native path', async ({ context, page }) => {
    test.skip(!previous, 'Set WEFT_PREVIOUS_RELEASE to the built previous checkout')
    const relay = await startTestRelay({}, { staticDir: join(previous!, 'apps/web/build') })
    try {
        const n = await notebook(context, relay.origin)
        await ready(page, n.here)
        const writes: string[] = []
        page.on('request', req => {
            if (req.method() === 'PUT' && req.url().startsWith(n.api)) writes.push(req.url().slice(n.api.length))
        })
        await drop(page)
        await expect.poll(async () => (await n.read()).images).toBe(1)
        expect(writes.some(path => path.startsWith('/assets/'))).toBe(true)
        expect(writes).toContain('/snapshot')
        expect(writes.some(path => path.includes('-once') || path.includes('/placement-assets/'))).toBe(false)
    } finally { await relay.stopAndWait() }
})

for (const state of ['cold open', 'open page before rollback'] as const) {
    test(`new browser retains the photo rather than writing to a previous relay: ${state}`, async ({ context, page }) => {
        test.skip(!previous, 'Set WEFT_PREVIOUS_RELEASE to the previous source checkout')
        const old = { sourceRoot: previous!, staticDir: resolve('apps/web/build') }
        const dir = await mkdtemp(join(tmpdir(), 'weft-browser-old-relay-'))
        const db = join(dir, 'relay.sqlite')
        let relay = await startTestRelay({}, state === 'cold open' ? { ...old, db } : { staticDir: old.staticDir, db })
        try {
            const n = await notebook(context, relay.origin)
            await ready(page, n.here)
            const initial = await context.request.get(`${n.api}/snapshot`, { headers: auth })
            if (state === 'cold open') expect(initial.headers()['x-weft-snapshot-authority']).toBeUndefined()
            else {
                expect(initial.headers()['x-weft-snapshot-authority']).toBeTruthy()
                // Deliberately replace the relay after the currently open client
                // completed the authority read, but before the photo reaches it.
                await page.route(`${n.api}/placement-assets/*`, async route => {
                    if (reqWrites.filter(path => path.startsWith('/placement-assets/')).length === 1) {
                        const port = relay.port
                        await relay.stopAndWait()
                        relay = await startTestRelay({}, { ...old, db, port })
                    }
                    return route.continue()
                })
            }
            const reqWrites: string[] = []
            page.on('request', req => {
                if (req.method() === 'PUT' && req.url().startsWith(n.api)) reqWrites.push(req.url().slice(n.api.length))
            })
            await drop(page)
            await page.getByText('1 image save needs attention').click()
            await expect(page.getByTestId('held-image')).toContainText('Not placed')
            await expect(page.getByTestId('sync-status')).not.toHaveText('synced')
            const download = page.waitForEvent('download')
            await page.getByRole('button', { name: 'Download photo' }).click()
            expect(await readFile((await (await download).path())!)).toEqual(Buffer.from(png, 'base64'))
            expect(await (await context.request.get(`${n.api}/assets`, { headers: auth })).json()).toEqual({ files: [] })
            expect(await n.read()).toEqual({ images: 0, lines: 0 })
            if (state === 'open page before rollback') expect(reqWrites.filter(path => path.startsWith('/placement-assets/'))).toHaveLength(1)
            expect(reqWrites.filter(path => path.startsWith('/assets/') || path.startsWith('/snapshot'))).toEqual([])
            await draw(page)
            await expect.poll(n.read).toEqual({ images: 0, lines: 1 })
        } finally {
            await relay.stopAndWait()
            await rm(dir, { recursive: true, force: true })
        }
    })
}

test('pre-upgrade cached sequence cannot certify a different restored checkpoint', async ({ context, page }) => {
    test.skip(!previous, 'Set WEFT_PREVIOUS_RELEASE to the built previous checkout')
    const dir = await mkdtemp(join(tmpdir(), 'weft-photo-upgrade-restore-'))
    const live = join(dir, 'live')
    const saved = join(dir, 'archive')
    const oldBuild = join(previous!, 'apps/web/build')
    await mkdir(live)
    let server = await startTestRelay({}, { db: join(live, 'relay.sqlite'), staticDir: oldBuild })
    try {
        const n = await notebook(context, server.origin, true, null)
        const originalPort = server.port
        await server.stopAndWait()
        await cp(live, saved, { recursive: true })
        server = await startTestRelay({}, { db: join(live, 'relay.sqlite'), port: originalPort, staticDir: oldBuild })
        await n.putNative(1)
        await ready(page, n.here)
        const ink = () => page.evaluate(() => {
            const c = (window as any).__weftController
            return {
                painted: c?.inkShapes?.size ?? -1,
                native: c?.session?.document?.blocks?.filter((b: any) => b.type === 'sceneLineItem').length ?? -1,
                authority: c?.session?.imagePlacementAuthority ?? null,
            }
        })
        await expect.poll(ink).toMatchObject({ painted: 1, native: 1, authority: null })
        const snapshot = `${n.api}/snapshot`
        const before = await context.request.get(snapshot, { headers: auth })
        await server.stopAndWait()
        server = await startPhotoTestRelay({ db: join(saved, 'relay.sqlite'), port: originalPort })
        await n.putNative(2)
        const after = await context.request.get(snapshot, { headers: auth })
        expect(after.headers()['x-snapshot-seq']).toBe(before.headers()['x-snapshot-seq'])
        expect(after.headers()['x-weft-snapshot-authority']).not.toBe(before.headers()['x-weft-snapshot-authority'])
        expect(await n.read()).toEqual({ images: 0, lines: 2 })
        await page.reload()
        await expect.poll(async () => (await ink()).authority).toBe(after.headers()['x-weft-snapshot-authority'])
        await expect.poll(ink).toMatchObject({ painted: 2, native: 2 })
    } finally {
        await server.stopAndWait()
        await rm(dir, { recursive: true, force: true })
    }
})

// Build both hosted variants with the frontend origin and relay URL below.
// The directory contains "default" and "enabled"; only the latter sets
// PUBLIC_HOSTED_IMAGE_RECOVERY=1. Both builds send requests cross-origin.
const hostedImageBuilds = process.env.WEFT_HOSTED_IMAGE_BUILDS
const hostedFrontendPort = '17600'
const hostedRelayPort = '17603'

for (const mode of ['default', 'enabled', 'previous default', 'rollback', 'self-host override'] as const) {
    test(`managed hosted image recovery uses the configured upload path: ${mode}`, async ({ context, page }) => {
        const previousRelay = mode === 'previous default' || mode === 'rollback'
        const defaultBuild = mode === 'default' || mode === 'previous default' || mode === 'self-host override'
        test.skip(!hostedImageBuilds, 'Build the hosted default and opt-in variants')
        test.skip(previousRelay && !previous, 'Set WEFT_PREVIOUS_RELEASE to the previous source checkout')
        const relay = await startTestRelay({}, {
            port: hostedRelayPort,
            ...(previousRelay && { sourceRoot: previous! }),
        })
        let frontend: Awaited<ReturnType<typeof startTestRelay>> | undefined
        try {
            frontend = await startTestRelay({}, {
                port: hostedFrontendPort,
                staticDir: join(hostedImageBuilds!, defaultBuild ? 'default' : 'enabled'),
            })
            const n = await notebook(context, relay.origin, false)
            if (!previousRelay) {
                const snapshot = await context.request.get(`${n.api}/snapshot`, { headers: auth })
                const ops = await context.request.get(`${n.api}/ops?since=0`, { headers: auth })
                const authority = snapshot.headers()['x-weft-snapshot-authority']
                expect(authority).toMatch(/^[a-f0-9-]{36}$/)
                expect(ops.headers()['x-weft-snapshot-authority']).toBe(authority)
            }
            await context.addInitScript(override => {
                if (override) localStorage.setItem('weft-server-url', override)
                else localStorage.removeItem('weft-server-url')
                localStorage.setItem('weft-dev-user', 'image-recovery')
                localStorage.setItem('weft-clerk-pk', '')
            }, mode === 'self-host override' ? relay.origin : null)
            // Exercise the managed same-origin document-list gateway while
            // sending snapshot and asset requests directly to the relay.
            await page.route(`${frontend.origin}/api/documents`, async route => {
                const response = await route.fetch({ url: `${relay.origin}/api/documents` })
                await route.fulfill({ response })
            })
            const writes: string[] = []
            page.on('request', req => {
                if (req.url().startsWith(n.api) && req.method() === 'PUT') writes.push(req.url().slice(n.api.length))
            })
            await ready(page, `${frontend.origin}/app/${n.doc}/${n.sheet}`)
            await expect(page.getByTestId('image-connection-help')).toHaveCount(0)
            await drop(page)
            if (mode === 'rollback') {
                await page.getByTestId('held-images').locator('summary').click()
                await expect(page.getByTestId('held-image')).toContainText('Not placed')
                expect(await n.read()).toEqual({ images: 0, lines: 0 })
                expect(writes).toEqual([])
            } else {
                await expect.poll(n.read).toEqual({ images: 1, lines: 0 })
                await expect(page.getByTestId('sync-status')).toHaveText('synced')
                const legacy = mode === 'default' || mode === 'previous default'
                const assetPath = legacy ? '/assets/' : '/placement-assets/'
                expect(writes).toEqual([expect.stringContaining(assetPath), legacy ? '/snapshot' : '/snapshot-once'])
            }
        } finally {
            await frontend?.stopAndWait()
            await relay.stopAndWait()
        }
    })
}
