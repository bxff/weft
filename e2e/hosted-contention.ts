// Run after building apps/web with:
// bun --no-env-file e2e/hosted-contention.ts [0|9|--visit-races|--stalled-probe] [--baseline]
// The optional baseline switch measures an older web build against the same
// relay. The relay produces every conflict. One explicitly injected 503
// tests recovery from a short outage after the conflicting visits.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { testDatabase } from '../apps/cloud/test/postgres'
import { startCloud } from '../apps/cloud/src/server'
import { CloudStore } from '../apps/cloud/src/store'
import { verifiedFixture } from '../apps/cloud/test/relay-fixture'
import { jwt, jwtKey, issuer, owner } from '../apps/cloud/test/hosted-fixture'
import { init, Library, MemoryStorage, Changes } from '../device/revisions/client'
import { Pen, PenColor } from '../packages/rm-format/src/index'
import { polylineToPoints } from '../packages/rm-ink/src/pure'
import { textFromNode } from '../apps/web/src/lib/tldraw/richtext-plain'

const channel = process.env.WEFT_E2E_FULL_CHROMIUM === '1' ? 'chromium' : undefined
for (const key of Object.keys(process.env)) {
    if (/^(WEFT_|CLERK_|CLOUD_)/.test(key) && !/^WEFT_TEST_PG_(CLIENT_)?BIN$/.test(key)) delete process.env[key]
}
const baseline = process.argv.includes('--baseline')
const mode = process.argv.slice(2).find(arg => arg !== '--baseline') ?? '9'
const visits = mode === '--visit-races', stalled = mode === '--stalled-probe'
const concurrent = visits || stalled ? 0 : Number(mode)
assert(concurrent === 0 || concurrent === 9)
assert(!baseline || !(visits || stalled))
await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
const db = await testDatabase()
const tmp = mkdtempSync(join(tmpdir(), 'weft-contention-'))
let browser: Browser | undefined, cloud: Awaited<ReturnType<typeof startCloud>> | undefined
let target = '', directory = '', writer: Library | undefined
let start = 0, firstVisit = 0, commitRaces = 0, windowRaces = 0, inserted = 0
let lastRequest = 0, inFlight = 0
const times: number[] = []
const beforeGrant: string[] = []
let granted = false
let interleave: ((operation: string, early: boolean, request: Request) => Promise<void>) | undefined
const results: { ms: number; operation: string; status: number; error?: string }[] = []
const elapsed = () => Math.round(performance.now() - start)

// The app and its browser requests stay on one loopback origin. An independent
// SDK writer talks to the private relay directly, outside the artificial delay.
const proxy = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 120,
    async fetch(request) {
        const url = new URL(request.url)
        const path = url.pathname
        const events = path.endsWith('/events')
        const record = start && path.startsWith('/api/encrypted/v3/') && !events
        // Check request arrival, even if an upload body or reply finishes
        // after a newer availability check.
        const early = record && !granted
        const body = request.body ? await request.arrayBuffer() : null
        const policy = body && path.endsWith('/window') ? JSON.parse(new TextDecoder().decode(body)) : undefined
        const visit = policy?.openedAt
        if (!start && visit) firstVisit = visit
        const operation = path.endsWith('/commit') ? 'commit' : visit ? 'visit' : path.includes('/objects/') ? 'objects' :
            (path.includes('/' + directory + '/') ? 'root/' : 'child/') + path.split('/').pop()
        const check = operation === 'root/window' && policy && Object.keys(policy).every(key => key === 'head' || key === 'scopes')
        // Cover discovery posts a list of scopes to a read-only size query.
        const sizes = operation === 'root/sizes' && request.method === 'POST' && body &&
            Array.isArray(JSON.parse(new TextDecoder().decode(body)))
        if (early && !check && !sizes && !(operation === 'objects' && request.method === 'GET') &&
            !/^(root|child)\/(inventory|read|changes)$/.test(operation)) beforeGrant.push(operation)
        if (record) {
            inFlight++
            await Bun.sleep(55)
            if (visit) times.push(visit)
            await interleave?.(operation, !!early, request)
            if (operation === 'root/window' && windowRaces || operation === 'commit' && commitRaces) {
                if (operation === 'commit') commitRaces--
                else windowRaces--
                await writer!.refresh()
                await writer!.createItem('folder', 'Concurrent ' + ++inserted)
            }
        }
        const headers = new Headers(request.headers)
        headers.delete('x-test-editor')
        headers.set('accept-encoding', 'identity')
        const response = visits && record && visit && times.length === 3
            ? Response.json({ error: 'Temporary outage' }, { status: 503 })
            : await fetch(target + path + url.search, { method: request.method, headers, body, redirect: 'manual' })
        if (events) return response
        if (record) {
            // No tokens, identifiers, request data or encrypted packets in logs.
            const error = response.ok ? undefined : (await response.clone().json()).error
            if (check && response.ok) granted = true
            lastRequest = elapsed()
            inFlight--
            results.push({ ms: lastRequest, operation, status: response.status, ...error && { error } })
        }
        return new Response(response.status === 204 ? null : await response.arrayBuffer(),
            { headers: response.headers, status: response.status })
    },
})

try {
    const origin = 'http://127.0.0.1:' + proxy.port
    Object.assign(process.env, {
        HOST: '127.0.0.1', WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
        CLERK_SECRET_KEY: 'sk_test_fixture', WEFT_FREE_SYNC_WINDOW_ACCOUNTS: owner, WEFT_BACKUP_DIR: tmp,
    })
    const store = await CloudStore.open(db.url)
    try { await verifiedFixture(store, db.url, tmp) } finally { await store.close() }
    cloud = await startCloud({ port: 0, db: db.url, testClerkJwtKey: jwtKey, staticDir: 'apps/web/build' })
    target = 'http://127.0.0.1:' + cloud.port
    browser = await chromium.launch({ ...channel && { channel }, args: ['--disable-webgl'] })
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort())
    await context.addInitScript(({ owner, key }) => {
        localStorage.setItem('weft-clerk-pk', 'pk_test_open_beta')
        Object.assign(window, { __WEFT_CLERK_MOCK__: {
            user: { id: owner, primaryEmailAddress: { emailAddress: 'demo@example.invalid' } },
            addListener: () => () => {}, session: { id: 'sess_synthetic_' + owner, getToken: async () => key },
        } })
    }, { owner, key: jwt(owner, origin) })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const card = page.getByRole('link', { name: 'Demo', exact: true }).and(page.locator('.wf-library-card-link'))
    const synced = page.getByText('Synced with Weft.', { exact: true })
    const open = async () => {
        await card.click()
        await page.locator('.tl-canvas').waitFor()
        await page.locator('.wf-editor-opening').first().waitFor({ state: 'hidden' })
    }
    await page.goto(origin + '/library')
    await button('Use a recovery code').click()
    await page.getByLabel('I’ve saved my recovery code').check()
    await button('Create library').click()
    await button('New notebook').click()
    await page.getByPlaceholder('Notebook name').fill('Demo')
    await button('Create').click()
    await card.waitFor()
    await page.getByRole('link', { name: 'Settings' }).click()
    await button('Add tablet').click()
    const downloading = page.waitForEvent('download')
    await button('Save tablet profile').click()
    const profile = await Bun.file(await (await downloading).path()).json()
    assert.equal(profile.sync.relay, origin)
    directory = profile.directory.library
    const file = JSON.stringify({ version: 2, relay: target, library: directory,
        key: profile.directory.key, revision: profile.directory.from })
    const api = (await cloud.store.mintApiKey(owner, 'disposable writer')).key
    writer = await Library.recover(file, target, async () => api, new MemoryStorage())
    const id = writer.list().find(i => i.metadata.visibleName === 'Demo')!.document
    await page.goto(origin + '/library')
    await open()
    await synced.waitFor()
    await button('Close').click()
    await card.waitFor()

    // Wait for the first visit to reach the directory before the measured one.
    const deadline = performance.now() + 5000
    for (;;) {
        await writer.refresh()
        if (firstVisit && Number(writer.list().find(i => i.document === id)?.metadata.lastOpened) === firstVisit) break
        assert(performance.now() < deadline, 'First activity was not published')
        await Bun.sleep(50)
    }
    const authorUuid = crypto.randomUUID()
    const points = polylineToPoints([{ x: -300, y: 400 }, { x: -230, y: 1050 }], { width: 50 })
    const { book, tip, library } = await writer.open(id)
    try {
        const sheet = (await book.pages(tip))[0]!
        const { doc } = await book.page(tip, sheet)
        doc.appendLine({
            kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK,
            timestamp: { part1: 0, part2: 0 }, moveId: null, thicknessScale: 2, startingLength: 0,
            points,
        }, { authorUuid })
        const change = new Changes()
        change.put(sheet + '/ink', await book.read(tip, sheet + '/ink'), doc.serialize())
        await book.publish(await book.stage(library, tip, change))
    } finally { book.close() }

    windowRaces = stalled ? 7 : concurrent
    commitRaces = visits || stalled ? 0 : 1
    const probes: number[] = []
    const typed = Promise.withResolvers<void>()
    if (visits) {
        // Invalidate the exact child proof twice, including the queued retry.
        // The proxy then fails one request. A hidden tab has no foreground timer.
        interleave = async operation => {
            if (operation !== 'visit' || times.length > 2) return
            if (times.length === 1) await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true })
                document.dispatchEvent(new Event('visibilitychange'))
            })
            const changed = await writer!.open(id)
            try {
                const [sheet] = await changed.book.pages(changed.tip)
                await changed.book.updatePageName(changed.tip, sheet!, 'Concurrent ' + times.length)
            } finally { changed.book.close() }
        }
    } else if (stalled) {
        // The first pre-policy inventory consumes its deadline. The next
        // pass must yield to the outbox once, even if all three policy
        // attempts conflict. The following pass must show the new ink.
        await page.evaluate(scope => {
            // The grid also reads this inventory to render its cover. Classify
            // at dispatch, before the click can cancel a queued grid request.
            const inventory = location.origin + '/api/encrypted/v3/' + scope + '/inventory'
            const send = window.fetch
            window.fetch = (input, init) => {
                if (String(input) === inventory && document.querySelector('.tl-canvas')) {
                    const headers = new Headers(init?.headers)
                    headers.set('x-test-editor', '1')
                    init = { ...init, headers }
                }
                return send(input, init)
            }
            const timeout = AbortSignal.timeout.bind(AbortSignal)
            AbortSignal.timeout = ms => {
                if (ms !== 20_000 || !document.querySelector('.tl-canvas')) return timeout(ms)
                AbortSignal.timeout = timeout
                const pass = new AbortController()
                window.addEventListener('expire-probe', () => pass.abort(new DOMException('Expired', 'TimeoutError')), { once: true })
                return AbortSignal.any([pass.signal, timeout(ms)])
            }
        }, library)
        interleave = async (operation, early, request) => {
            if (!early || operation !== 'child/inventory' || !request.headers.has('x-test-editor')) return
            probes.push(inserted)
            if (probes.length === 1) {
                await typed.promise
                await page.evaluate(() => window.dispatchEvent(new Event('expire-probe')))
            }
        }
    }
    start = performance.now()
    await open()
    const cached = elapsed()
    // Count only queued saves. No account, document or record keys leave the tab.
    const outbox = () => page.evaluate(async () => {
        const result = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
            r.onsuccess = () => resolve(r.result)
            r.onerror = () => reject(r.error)
        })
        const name = (await indexedDB.databases()).find(db => db.name?.startsWith('weft-encrypted/'))?.name
        if (!name) throw Error('Missing browser journal')
        const db = await result(indexedDB.open(name))
        try {
            return await result(db.transaction('pages').objectStore('pages').count(IDBKeyRange.bound('v3/send/', 'v3/send/\uffff')))
        } finally { db.close() }
    })
    if (stalled) {
        const canvas = page.locator('.tl-canvas')
        await button('Text — T').click()
        const box = (await canvas.boundingBox())!
        await page.mouse.click(box.x + box.width / 2, box.y + 260)
        await page.keyboard.type('Keep this pending')
        await canvas.click({ position: { x: 210, y: 340 } })
        typed.resolve()
    }
    // The text can sort behind the stroke, which puts the stroke in an SVG
    // above the worker layer. Check pixels in the actual composited crop.
    if (stalled) {
        await page.waitForFunction(() => document.querySelectorAll('.tl-shape[data-shape-type=draw]').length === 1)
        const stroke = page.locator('.tl-shape[data-shape-type=draw]')
        const visible = async () => page.evaluate(async png => {
            const bitmap = await createImageBitmap(new Blob([Uint8Array.from(png)]))
            const { width, height } = bitmap
            const ctx = new OffscreenCanvas(width, height).getContext('2d')!
            ctx.drawImage(bitmap, 0, 0)
            bitmap.close()
            // The lone black line crosses each of these rows on white paper.
            return [0.25, 0.5, 0.75].every(fraction =>
                ctx.getImageData(0, height * fraction, width, 1).data.some((v, i) => i % 4 === 0 && v < 80))
        }, Array.from(await stroke.screenshot()))
        while (!await visible()) assert(elapsed() < 15_000, 'The stroke was not painted')
    } else await page.waitForFunction(() => {
        if (document.querySelectorAll('.tl-shape[data-shape-type=draw]').length !== 1) return false
        const canvases = document.querySelectorAll<HTMLCanvasElement>('canvas[data-weft-paper-pro-ink][data-camera]')
        return [...canvases].some(canvas => {
            const sample = document.createElement('canvas')
            sample.width = canvas.width
            sample.height = canvas.height
            const ctx = sample.getContext('2d')!
            ctx.drawImage(canvas, 0, 0)
            return ctx.getImageData(0, 0, canvas.width, canvas.height).data.some((v, i) => i % 4 === 3 && v > 0)
        })
    })
    const painted = elapsed()
    const requestsBeforePaint = results.length
    if (stalled) {
        assert.deepEqual(probes, [1, 5], 'Only one pass may suppress a foreground retry')
        assert(!granted, 'Show the remote ink while the local edit is still pending')
        assert.equal(await outbox(), 1)
        assert.equal(await page.locator('.tl-shape[data-shape-type=text]').innerText(), 'Keep this pending')
    }
    await page.waitForFunction(() => [...document.querySelectorAll('[aria-live="polite"]')].some(
        node => node.getClientRects().length && node.textContent?.trim() === 'Synced with Weft.'))
    const confirmed = elapsed()
    await page.waitForFunction(() => document.querySelectorAll('.tl-shape[data-shape-type=draw]').length === 1)
    const success = performance.now() + (visits ? 17_000 : 5000)
    const accepted = (operation: string) => results.some(row => row.operation === operation && row.status === 200)
    while (!accepted('commit') || (visits || stalled) && !accepted('visit')) {
        assert(performance.now() < success, 'Guarded activity or visit retry did not complete')
        await Bun.sleep(25)
    }
    // Include a possible queued follow-up on both builds. A tight retry
    // loop will fail this bounded quiet check.
    while (inFlight || elapsed() - lastRequest < 850) {
        assert(performance.now() < success, 'Browser did not settle')
        await Bun.sleep(25)
    }
    await writer.refresh()
    assert.equal(Number(writer.list().find(i => i.document === id)?.metadata.lastOpened), times[0])
    if (visits) {
        assert(await page.evaluate(() => document.hidden))
        assert.deepEqual(results.filter(row => row.operation === 'visit').map(row => row.status), [409, 409, 503, 200])
        assert(times[0]! > firstVisit)
        assert.deepEqual(times, Array(4).fill(times[0]))
    } else if (stalled) {
        assert.equal(await outbox(), 0)
        assert.equal(await page.locator('.tl-shape[data-shape-type=text]').innerText(), 'Keep this pending')
        assert.deepEqual(results.filter(row => row.operation === 'child/append').map(row => row.status), [200])
        // Read both sides of the merge from the relay with no cached pages.
        const reader = await Library.recover(file, target, async () => api, new MemoryStorage())
        try {
            const fresh = await reader.open(id)
            try {
                const [sheet] = await fresh.book.pages(fresh.tip)
                const { doc, overlay } = await fresh.book.page(fresh.tip, sheet!)
                const labels = overlay.shapes.filter(s => s.kind === 'text' && s.state === 'live')
                assert.equal(labels.length, 1)
                assert.equal(textFromNode((labels[0]!.props as { richText: unknown }).richText), 'Keep this pending')
                const authors = doc.authorTable()
                const ink = doc.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line &&
                    authors.get(b.itemId.part1) === authorUuid ? [b.line] : [])
                assert.equal(ink.length, 1)
                assert.equal(ink[0]!.tool, Pen.FINELINER_2)
                assert.equal(ink[0]!.color, PenColor.BLACK)
                assert.deepEqual(ink[0]!.points.map(p => [p.x, p.y]), points.map(p => [Math.fround(p.x), Math.fround(p.y)]))
            } finally { fresh.book.close() }
        } finally { reader.close() }
        const policy = results.filter(row => row.operation === 'root/window')
        assert.deepEqual(policy.slice(0, 8).map(row => row.status), [...Array(7).fill(409), 200])
        assert.equal(writer.list().filter(i => i.kind === 'folder').length, 7)
    } else {
        assert.equal(writer.list().filter(i => i.kind === 'folder').length, concurrent + 1)
        assert.equal(results.filter(row => row.status === 412 && row.error === 'History changed').length, 1)
        assert.equal(results.filter(row => row.status === 409 && row.error === 'Sync the library again').length,
            concurrent + Number(baseline))
        assert.equal(times.length, baseline ? 2 : 1)
    }
    if (!baseline) {
        assert(granted)
        assert.deepEqual(beforeGrant, [], 'Only reads are permitted before a successful window')
        if (concurrent) assert(results.slice(0, requestsBeforePaint).filter(row => row.status === 409).length < concurrent)
    }
    console.log(JSON.stringify({ mode, baseline, concurrent, cached, painted, confirmed, requestsBeforePaint, results }))
} finally {
    writer?.close()
    await browser?.close()
    proxy.stop(true)
    await cloud?.stop()
    await db.close()
    rmSync(tmp, { recursive: true, force: true })
}
