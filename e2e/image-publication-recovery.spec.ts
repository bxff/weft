import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { RmDocument } from '../packages/rm-format/src'
import { inkRm } from './device-blob'
import { startTestRelay } from './test-relay'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const auth = { authorization: 'Bearer dev:image-recovery' }
test.use({ serviceWorkers: 'block' })

async function notebook(context: BrowserContext, origin: string, useDevSession = true) {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const api = `${origin}/api/documents/${doc}/pages/${sheet}`
    const pair = await context.request.post(`${origin}/api/pair`, { headers: auth, data: { label: 'fixture' } })
    expect(pair.ok()).toBe(true)
    const headers = { 'x-device-token': (await pair.json()).token }
    expect((await context.request.put(`${origin}/api/documents`, { headers, data: { documents: [{
        id: doc, name: 'Competing placements', type: 'notebook', parent: '',
        pages: [{ id: sheet }], createdTime: 1, lastModified: 1,
    }] } })).ok()).toBe(true)
    expect((await context.request.put(`${api}/rm`, { headers, data: Buffer.from(await inkRm(0)) })).ok()).toBe(true)
    if (useDevSession) await context.addInitScript(() => {
        localStorage.setItem('weft-server-url', location.origin)
        localStorage.setItem('weft-dev-user', 'image-recovery')
        localStorage.setItem('weft-clerk-pk', '')
    })
    return { doc, sheet, api, here: `${origin}/app/${doc}/${sheet}`,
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

test('two browser clients with the same predecessor place both photos without repeating either', async ({ context, page }) => {
    const relay = await startTestRelay({ staticDir: 'apps/web/build' })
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
        let relay = await startTestRelay(opts)
        const port = relay.port
        try {
            const n = await notebook(context, relay.origin)
            if (fault === 'restore before accepted write') {
                await relay.stopAndWait()
                await cp(live, archive, { recursive: true })
                relay = await startTestRelay({ ...opts, port })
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
            relay = await startTestRelay({ ...opts, port })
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
    const relay = await startTestRelay({ staticDir: 'apps/web/build' })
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
    const relay = await startTestRelay({ staticDir: 'apps/web/build' })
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
    const relay = await startTestRelay({ staticDir: 'apps/web/build' })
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
        await page.getByTestId('sync-status').click()
        await expect(page.getByTestId('sync-panel')).toContainText('This image was not saved in your browser. Keep the original')
        await expect(page.getByTestId('sync-panel')).not.toContainText('nothing is lost')
        await expect(page.getByTestId('held-images')).toHaveCount(0)
        expect(writes).toEqual([])
        expect(await n.read()).toEqual({ images: 0, lines: 0 })
    } finally { await relay.stopAndWait() }
})

test('a cold Clerk editor pins photo saves to its first verified account', async ({ context, page }) => {
    const relay = await startTestRelay({ staticDir: 'apps/web/build' })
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
        await page.route(`${relay.origin}/api/**`, route => {
            const headers = route.request().headers()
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
            w.coldPhotoController = w.__weftController
            w.releasePhotoClerk()
        })
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await drop(page)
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
    } finally { await relay.stopAndWait() }
})

// Optional genuine release-skew run: build the deployed previous source once
// and set WEFT_PREVIOUS_RELEASE to that checkout in this spec's environment.
const previous = process.env.WEFT_PREVIOUS_RELEASE
test('old browser still uploads to the new relay using its unchanged native path', async ({ context, page }) => {
    test.skip(!previous, 'Set WEFT_PREVIOUS_RELEASE to the built previous checkout')
    const relay = await startTestRelay({ staticDir: join(previous!, 'apps/web/build') })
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
        let relay = await startTestRelay(state === 'cold open' ? { ...old, db } : { staticDir: old.staticDir, db })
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
                        relay = await startTestRelay({ ...old, db, port })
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
