/**
 * Full hosted chain, locally: real rmsyncd (a SYNC AGENT, no app/API server)
 * <-> real cloud server. The daemon mirrors a local xochitl store up to the
 * cloud and pulls cloud changes back down. Since the daemon no longer exposes
 * a browser API (#34), we drive and observe the device side via the
 * FILESYSTEM (exactly what xochitl does) and the browser side via the cloud.
 *
 * Push is verified via the daemon's startup reconcile (its robust catch-all
 * mirror), not the live inotify watcher: macOS hosts use FSEvents, which does
 * not reliably report writes here. On-device (Linux/inotify) the watcher
 * pushes incremental edits live; here we restart the daemon to exercise the
 * same push path deterministically.
 */

import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, renameSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn, type Subprocess } from 'bun'
import { startCloud, type CloudServer } from '../src/server'
import { RmDocument, Pen, PenColor, crdtId } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { encodeSnapshot, type OverlayDocument } from '@weft/sync-engine'
import { colorPagesPdf } from '../../../e2e/pdf-fixture'
import { prepareNotebookRestore, requestDuplicateRecovery } from '../../cli/src/recovery'

const ROOT = join(import.meta.dir, '../../..')
// WEFT_RMSYNCD overrides for CI (the daemon job builds + points here); a
// plain `bun test` on a checkout with no cargo build SKIPS this file loudly
// instead of failing on a missing binary.
const DAEMON = process.env.WEFT_RMSYNCD ?? join(ROOT, 'device/target/release/rmsyncd')
const DAEMON_MISSING = !existsSync(DAEMON)
if (DAEMON_MISSING) console.warn(`daemon-cloud: SKIPPED — rmsyncd not built (${DAEMON})`)
const itDaemon = DAEMON_MISSING ? test.skip : test
const DOC = '22222222-2222-4222-a222-222222222222'
const PAGE = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'

let cloud: CloudServer
let daemon: Subprocess
let cloudUrl: string
let tmpRoot: string
let storeDir: string
let pagePath: string
let healthPort: number

const auth = { authorization: 'Bearer dev:tester' }

async function until<T>(fn: () => Promise<T | null>, ms = 20_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
        const value = await fn()
        if (value !== null) return value
        if (Date.now() > deadline) throw new Error('timeout')
        await new Promise((r) => setTimeout(r, 300))
    }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

/** A page with one stroke per segment, serialized to .rm bytes. */
function pageWith(segments: [number, number, number, number][]): Uint8Array {
    const doc = RmDocument.empty('f73f497f-0000-4000-a000-000000000000')
    for (const [x1, y1, x2, y2] of segments) {
        doc.appendLine(
            {
                kind: 'line',
                tool: Pen.MARKER_2,
                color: PenColor.BLACK,
                thicknessScale: 2,
                startingLength: 0,
                timestamp: crdtId(0, 1),
                moveId: null,
                points: polylineToPoints(
                    [
                        { x: x1, y: y1 },
                        { x: x2, y: y2 },
                    ],
                    { width: 40 },
                ),
            },
            { authorUuid: 'c8050a7c-0000-4000-a000-000000000001' },
        )
    }
    return doc.serialize()
}

/**
 * Accumulated daemon stderr across ALL spawns (restartDaemon replaces the
 * process). The daemon logs `cloud: pushed {doc}/{page}` on every successful
 * PUT of a page (cloud.rs), so scanning this buffer lets a test count PUTs —
 * the signal the F5 op-mode dedup actually changes (see the op-mode test).
 */
let daemonLog = ''
/** Count `cloud: pushed <doc>/<page>` lines emitted for one page so far. */
function pushCount(doc: string, page: string): number {
    const needle = `cloud: pushed ${doc}/${page}`
    let n = 0
    let i = 0
    for (;;) {
        const at = daemonLog.indexOf(needle, i)
        if (at < 0) return n
        n++
        i = at + needle.length
    }
}

function spawnDaemon(): Subprocess {
    const child = spawn(
        [
            DAEMON,
            '--no-dbus',
            '--port',
            String(healthPort),
            '--xochitl-dir',
            storeDir,
            '--templates-dir',
            join(tmpRoot, 'templates'),
            '--cloud-config',
            join(tmpRoot, 'cloud.json'),
        ],
        { env: { ...process.env, CLOUD_PULL_SECS: '2' }, stderr: 'pipe' },
    )
    // Drain stderr into the shared buffer so pushCount() can see PUT log lines.
    void (async () => {
        const dec = new TextDecoder()
        // @ts-expect-error Bun exposes stderr as a ReadableStream when piped
        for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
            daemonLog += dec.decode(chunk)
        }
    })()
    return child
}

async function waitHealth(): Promise<void> {
    await until(async () => {
        try {
            return (await fetch(`http://localhost:${healthPort}/api/health`)).ok ? true : null
        } catch {
            return null
        }
    })
}

/** Restart the daemon so its startup reconcile re-mirrors the local store. */
async function restartDaemon(): Promise<void> {
    daemon?.kill()
    await new Promise((r) => setTimeout(r, 1000)) // let the port free
    daemon = spawnDaemon()
    await waitHealth()
}

const cloudPage = (h = auth) =>
    fetch(`${cloudUrl}/api/documents/${DOC}/pages/${PAGE}/rm`, { headers: h })

beforeAll(async () => {
    if (DAEMON_MISSING) return
    process.env.CLOUD_DEV_USER = '1'
    cloud = startCloud({ port: 0 })
    cloudUrl = `http://localhost:${cloud.port}`

    const pair = await fetch(`${cloudUrl}/api/pair`, { method: 'POST', headers: auth, body: '{}' })
    const token = ((await pair.json()) as { token: string }).token

    // a self-contained xochitl store with one page + one image asset
    tmpRoot = mkdtempSync(join(tmpdir(), 'chx-'))
    storeDir = join(tmpRoot, 'xochitl')
    mkdirSync(join(storeDir, DOC, PAGE), { recursive: true })
    writeFileSync(
        join(storeDir, `${DOC}.metadata`),
        JSON.stringify({ visibleName: 'Centered Notes', parent: '', type: 'DocumentType', lastModified: '1750000000000', deleted: false, pinned: false, version: 1 }),
    )
    writeFileSync(
        join(storeDir, `${DOC}.content`),
        JSON.stringify({ fileType: '', formatVersion: 2, cPages: { pages: [{ id: PAGE }] } }),
    )
    pagePath = join(storeDir, DOC, `${PAGE}.rm`)
    writeFileSync(pagePath, pageWith([[-300, 300, 300, 900]]))
    writeFileSync(
        join(storeDir, DOC, PAGE, 'cc1e0001-0000-4000-a000-0000000000cc.png'),
        readFileSync(join(ROOT, 'fixtures/test-photo.png')),
    )
    writeFileSync(join(tmpRoot, 'cloud.json'), JSON.stringify({ url: cloudUrl, token }))

    healthPort = 9400 + Math.floor(Math.random() * 200)
    daemon = spawnDaemon()
    await waitHealth()
}, 30_000)

afterAll(() => {
    daemon?.kill()
    cloud?.stop()
})

for (const failure of ['temporary', 'edge-timeout', 'truncated-ack', 'invalid-source-ack', 'capacity', 'quota'] as const) {
    itDaemon(`first inventory and existing files: ${failure} relay failure`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'weft-first-inventory-'))
        const tabletStore = join(root, 'xochitl')
        const pdfDoc = '33333333-3333-4333-a333-333333333333'
        const pdfPage = 'cccccccc-cccc-4ccc-accc-cccccccccccc'
        const localInk = pageWith([[-30, 30, 30, 90]])
        const localPdf = '%PDF-1.4\n%%EOF'
        mkdirSync(join(tabletStore, DOC), { recursive: true })
        for (const [id, page, fileType] of [[DOC, PAGE, ''], [pdfDoc, pdfPage, 'pdf']]) {
            writeFileSync(join(tabletStore, `${id}.metadata`), JSON.stringify({
                visibleName: `First library ${id}`, parent: '', type: 'DocumentType',
                lastModified: '1750000000000', deleted: false,
            }))
            writeFileSync(join(tabletStore, `${id}.content`), JSON.stringify({
                fileType, formatVersion: 2, cPages: { pages: [{ id: page }] },
            }))
        }
        writeFileSync(join(tabletStore, DOC, `${PAGE}.rm`), localInk)
        writeFileSync(join(tabletStore, `${pdfDoc}.pdf`), localPdf)
        if (failure === 'invalid-source-ack') {
            mkdirSync(join(tabletStore, pdfDoc), { recursive: true })
            writeFileSync(join(tabletStore, pdfDoc, `${pdfPage}.rm`), localInk)
        }

        const headers = { authorization: `Bearer dev:first-inventory-${failure}` }
        const pair = await fetch(`${cloudUrl}/api/pair`, { method: 'POST', headers, body: '{}' })
        const { token } = (await pair.json()) as { token: string }
        const ink = `/api/documents/${DOC}/pages/${PAGE}/rm`
        const pdf = `/api/documents/${pdfDoc}/file`
        let accepted = false
        let ticks = 0
        const attempts: { file: string; afterInventory: boolean }[] = []
        const gate = Bun.serve({
            hostname: '127.0.0.1', port: 0,
            async fetch(req) {
                const { pathname, search } = new URL(req.url)
                const file = pathname === ink + '-with-history' ? ink : pathname
                if (pathname === '/api/changes') ticks++
                if (req.method === 'PUT' && (file === ink || file === pdf)) {
                    attempts.push({ file, afterInventory: accepted })
                }
                // With the temporary failure the tablet starts before the relay
                // is reachable. Restore service when its normal poll begins.
                if (pathname === '/ws' || (failure === 'temporary' && ticks === 0) ||
                    (failure === 'truncated-ack' && req.method === 'GET' &&
                     ['/api/changes', '/api/revisions', ink].includes(pathname))) {
                    return new Response(null, { status: 503 })
                }
                if (req.method === 'PUT') {
                    if (failure === 'temporary' && (file === ink || file === pdf) &&
                        attempts.filter((a) => a.file === file && a.afterInventory).length === 1) {
                        return new Response(null, { status: 503 })
                    }
                    if (pathname === pdf && failure === 'edge-timeout' &&
                        attempts.filter((a) => a.file === pdf).length === 1) {
                        return new Response(null, { status: 522 })
                    }
                    if (pathname === pdf && failure === 'invalid-source-ack' &&
                        attempts.filter((a) => a.file === pdf).length === 1) {
                        // A partial 2xx without the relay's receipt cannot confirm a source transfer.
                        return new Response('{"ok":')
                    }
                    if (pathname === pdf && failure === 'capacity') {
                        return Response.json({ reason: 'capacity' }, { status: 503 })
                    }
                    if (pathname === pdf && failure === 'quota') {
                        return Response.json({ class: 'sources' }, { status: 507 })
                    }
                }
                const response = await fetch(new Request(cloudUrl + pathname + search, req))
                if (pathname === '/api/documents' && req.method === 'PUT' && response.ok) accepted = true
                if (failure === 'truncated-ack' && file === ink && req.method === 'PUT' &&
                    response.ok && attempts.filter((a) => a.file === ink).length === 1) {
                    // The relay committed the page; the tablet did not receive
                    // a usable acknowledgment and must safely replay it.
                    await response.arrayBuffer()
                    return new Response('{"revision":')
                }
                return response
            },
        })
        const config = join(root, 'cloud.json')
        writeFileSync(config, JSON.stringify({ url: `http://127.0.0.1:${gate.port}`, token }))
        const child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', tabletStore,
            '--templates-dir', join(root, 'templates'), '--cloud-config', config],
        { env: { ...process.env, CLOUD_PULL_SECS: '1' }, stderr: 'ignore' })
        try {
            const fetchStored = (path: string) => fetch(cloudUrl + path, { headers })
            const inkBytes = await until(async () => {
                const r = await fetchStored(ink)
                return r.ok ? new Uint8Array(await r.arrayBuffer()) : null
            }, 5_000)
            expect(bytesEqual(inkBytes, localInk)).toBe(true)
            const retryPdf = failure === 'temporary' || failure === 'edge-timeout' || failure === 'invalid-source-ack'
            if (retryPdf) {
                const pdfBytes = await until(async () => {
                    const r = await fetchStored(pdf)
                    return r.status === 200 ? r.text() : null
                }, 5_000)
                expect(pdfBytes).toBe(localPdf)
                if (failure === 'invalid-source-ack') {
                    const annotation = await fetchStored(`/api/documents/${pdfDoc}/pages/${pdfPage}/rm`)
                    expect(annotation.status).toBe(200)
                    expect(bytesEqual(new Uint8Array(await annotation.arrayBuffer()), localInk)).toBe(true)
                }
                expect(attempts.filter((a) => a.file === ink)).toHaveLength(failure === 'temporary' ? 2 : 1)
            } else if (failure === 'truncated-ack') {
                await until(async () => ticks >= 3 ? true : null, 5_000)
                expect(attempts.filter((a) => a.file === ink)).toHaveLength(2)
                const stored = await fetchStored(ink)
                expect(bytesEqual(new Uint8Array(await stored.arrayBuffer()), localInk)).toBe(true)
            } else {
                await until(async () => ticks >= 3 ? true : null, 5_000)
                expect((await fetchStored(pdf)).status).toBe(204)
                expect(attempts.filter((a) => a.file === ink)).toHaveLength(1)
            }
            expect(attempts.filter((a) => a.file === pdf)).toHaveLength(retryPdf ? 2 : 1)
            expect(attempts.every((a) => a.afterInventory)).toBe(true)
        } finally {
            child.kill()
            await child.exited
            gate.stop(true)
            rmSync(root, { recursive: true, force: true })
        }
    }, 15_000)
}

itDaemon('an oversized new source cannot block a resident PDF replacement at quota', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-source-replacement-'))
    const tabletStore = join(root, 'xochitl')
    const config = join(root, 'cloud.json')
    const user = 'source-replacement-quota'
    const headers = { authorization: 'Bearer dev:' + user }
    const resident = crypto.randomUUID()
    const newcomer = crypto.randomUUID()
    const file = (id: string) => '/api/documents/' + id + '/file'
    const before = '%PDF-1.4\n% original\n%%EOF'
    const after = '%PDF-1.4\n% replaced\n%%EOF'
    const pair = await fetch(cloudUrl + '/api/pair', { method: 'POST', headers, body: '{}' })
    const { token } = await pair.json() as { token: string }
    cloud.store.setUserQuota(user, 'sources', before.length)
    const writePdf = (id: string, payload: string, lastOpened: number) => {
        mkdirSync(join(tabletStore, id), { recursive: true })
        writeFileSync(join(tabletStore, id + '.metadata'), JSON.stringify({
            visibleName: id, parent: '', type: 'DocumentType',
            lastOpened: String(lastOpened), lastModified: String(lastOpened),
        }))
        writeFileSync(join(tabletStore, id + '.content'), JSON.stringify({
            fileType: 'pdf', formatVersion: 2, cPages: { pages: [{ id: crypto.randomUUID() }] },
        }))
        writeFileSync(join(tabletStore, id + '.pdf'), payload)
    }
    const attempts: { path: string; status: number }[] = []
    const gate = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(req) {
            const { pathname, search } = new URL(req.url)
            if (pathname === '/ws') return new Response(null, { status: 503 })
            const response = await fetch(new Request(cloudUrl + pathname + search, req))
            if (req.method === 'PUT' && (pathname === file(resident) || pathname === file(newcomer))) {
                attempts.push({ path: pathname, status: response.status })
            }
            return response
        },
    })
    writeFileSync(config, JSON.stringify({ url: 'http://127.0.0.1:' + gate.port, token }))
    const start = () => spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', tabletStore,
        '--templates-dir', join(root, 'templates'), '--cloud-config', config],
    { env: { ...process.env, CLOUD_PULL_SECS: '1' }, stderr: 'ignore' })
    const storedSource = async () => (await fetch(cloudUrl + file(resident), { headers })).text()
    writePdf(resident, before, Date.now() - 1000)
    let child = start()
    try {
        await until(async () => attempts.length >= 1 && await storedSource() === before ? true : null)
        child.kill()
        await child.exited
        writeFileSync(join(tabletStore, resident + '.pdf'), after)
        writePdf(newcomer, '%PDF-1.4\n%' + ' '.repeat(256) + '\n%%EOF', Date.now())
        child = start()
        await until(async () => attempts.length >= 3 && await storedSource() === after ? true : null, 5000)

        expect(attempts).toEqual([
            { path: file(resident), status: 200 },
            { path: file(newcomer), status: 507 },
            { path: file(resident), status: 200 },
        ])
        const usage = await fetch(cloudUrl + '/api/usage', { headers })
        expect((await usage.json()).sources).toMatchObject({ bytes: after.length, limit: before.length })
    } finally {
        child.kill()
        await child.exited
        gate.stop(true)
        rmSync(root, { recursive: true, force: true })
    }
}, 30_000)

itDaemon('the daemon uploads a tablet edit while remote page wakes keep arriving', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'weft-page-wake-')))
    const tabletStore = join(root, 'xochitl')
    const config = join(root, 'cloud.json')
    const path = join(tabletStore, DOC, `${PAGE}.rm`)
    const ink = `/api/documents/${DOC}/pages/${PAGE}/rm`
    const original = pageWith([[10, 10, 40, 40]])
    const changed = pageWith([[10, 10, 40, 40], [50, 50, 90, 90]])
    mkdirSync(join(tabletStore, DOC), { recursive: true })
    writeFileSync(join(tabletStore, `${DOC}.metadata`), JSON.stringify({
        visibleName: 'Tablet edit during remote wakes', parent: '', type: 'DocumentType',
    }))
    writeFileSync(join(tabletStore, `${DOC}.content`), JSON.stringify({
        fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: PAGE }] },
    }))
    writeFileSync(path, original)

    const headers = { authorization: 'Bearer dev:tablet-edit-during-page-wakes' }
    const pair = await fetch(`${cloudUrl}/api/pair`, { method: 'POST', headers, body: '{}' })
    expect(pair.ok).toBe(true)
    const { token } = (await pair.json()) as { token: string }
    const wake = JSON.stringify({ type: 'page.changed' })
    let sendWake: (() => void) | undefined
    let initialPoll = false
    let sustainWakes = false
    let remotePulls = 0
    let uploaded = false
    let firstProgress: 'tablet upload' | 'fourth remote pull' | undefined
    const gate = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request, server) {
            const { pathname, search } = new URL(request.url)
            if (pathname === '/ws' && server.upgrade(request)) return
            if (pathname === '/api/changes') {
                initialPoll = true
                if (sustainWakes) {
                    // Each pull requests another wake before ending. The
                    // previous scheduler never left this burst to handle edits.
                    if (++remotePulls === 4) firstProgress ??= 'fourth remote pull'
                    sendWake?.()
                }
                return Response.json({ changes: [] })
            }
            const editedPage = request.method === 'PUT' && (pathname === ink || pathname === ink + '-with-history') &&
                bytesEqual(new Uint8Array(await request.clone().arrayBuffer()), changed)
            const response = await fetch(new Request(cloudUrl + pathname + search, request))
            if (editedPage && response.ok) {
                uploaded = true
                firstProgress ??= 'tablet upload'
            }
            return response
        },
        websocket: {
            open(socket) { sendWake = () => { socket.send(wake) } },
            message() {},
        },
    })
    writeFileSync(config, JSON.stringify({ url: `http://127.0.0.1:${gate.port}`, token }))
    const child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', tabletStore,
        '--templates-dir', join(root, 'templates'), '--cloud-config', config],
    { env: { ...process.env, CLOUD_PULL_SECS: '600' }, stderr: 'ignore' })
    try {
        await until(async () => sendWake && initialPoll ? true : null, 8_000)
        sustainWakes = true
        sendWake!()
        await until(async () => remotePulls > 0 ? true : null, 5_000)
        const staged = join(tabletStore, DOC, 'staged-page')
        writeFileSync(staged, changed)
        renameSync(staged, path)
        const winner = await until(async () => firstProgress ?? null, 8_000)
        sustainWakes = false
        // On the old scheduler the same watched edit uploads after the burst,
        // so the result cannot be explained by a missed filesystem event.
        await until(async () => uploaded ? true : null, 8_000)
        expect(winner).toBe('tablet upload')
    } finally {
        child.kill()
        await child.exited
        gate.stop(true)
        rmSync(root, { recursive: true, force: true })
    }
}, 35_000)

itDaemon('daemon -> cloud: the local store (page + asset) is mirrored up', async () => {
    const expected = new Uint8Array(readFileSync(pagePath))
    const inCloud = await until(async () => {
        const r = await cloudPage()
        if (r.status !== 200) return null
        return bytesEqual(new Uint8Array(await r.arrayBuffer()), expected) ? true : null
    })
    expect(inCloud).toBe(true)

    // the page's sibling image asset travels with it (E26)
    const asset = await until(async () => {
        const r = await fetch(
            `${cloudUrl}/api/documents/${DOC}/pages/${PAGE}/assets/cc1e0001-0000-4000-a000-0000000000cc.png`,
            { headers: auth },
        )
        return r.status === 200 ? new Uint8Array(await r.arrayBuffer()).length : null
    })
    expect(asset).toBe(readFileSync(join(ROOT, 'fixtures/test-photo.png')).length)
}, 30_000)

itDaemon('cloud -> daemon: a browser write propagates down to the device store', async () => {
    const baseRev = (await cloudPage()).headers.get('x-rm-revision')!
    const bytes = pageWith([
        [-300, 300, 300, 900],
        [500, 500, 600, 550],
    ])
    const put = await fetch(`${cloudUrl}/api/documents/${DOC}/pages/${PAGE}/rm`, {
        method: 'PUT',
        headers: { ...auth, 'x-base-revision': baseRev, 'x-client-id': 'browser-test' },
        body: bytes as unknown as BodyInit,
    })
    expect(put.status).toBe(200)

    // the daemon pulls it into the local store file (pull tick = 2s)
    const onDevice = await until(async () =>
        existsSync(pagePath) && bytesEqual(new Uint8Array(readFileSync(pagePath)), bytes) ? true : null,
    )
    expect(onDevice).toBe(true)
}, 30_000)

itDaemon('cloud -> daemon: a doc rename/move in the cloud applies to local metadata', async () => {
    const metaPath = join(storeDir, `${DOC}.metadata`)
    const newName = 'Centered RENAMED'
    // the "web" renames + moves the doc with a newer lastModified than the
    // local metadata (seeded at 1_750_000_000_000)
    const put = await fetch(`${cloudUrl}/api/documents`, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
            documents: [
                // the target folder must EXIST in the tree — the server's
                // #50-lite dangling-parent guard clamps moves into unknown
                // folder ids to root (on a real tablet folders are doc-list
                // entries; the daemon ignores entries with no local doc).
                {
                    id: 'folder-x',
                    name: 'Folder X',
                    parent: '',
                    type: 'folder',
                    pages: [],
                    lastModified: Date.now() + 600_000,
                },
                {
                    id: DOC,
                    name: newName,
                    parent: 'folder-x',
                    type: 'notebook',
                    pages: [{ id: PAGE }],
                    // newer than the local metadata (a page edit may have bumped
                    // it to now() via touch_metadata), so LWW applies the rename
                    lastModified: Date.now() + 600_000,
                },
            ],
        }),
    })
    expect(put.ok).toBe(true)

    // the daemon pulls the cloud doc list and applies the rename/move locally
    const applied = await until(async () => {
        const m = JSON.parse(readFileSync(metaPath, 'utf8')) as {
            visibleName: string
            parent: string
        }
        return m.visibleName === newName && m.parent === 'folder-x' ? true : null
    })
    expect(applied).toBe(true)
})

itDaemon('daemon -> cloud: a changed local page re-pushes (reconcile)', async () => {
    const bytes = pageWith([
        [-300, 300, 300, 900],
        [-100, 100, 100, 100],
        [200, 200, 250, 600],
    ])
    writeFileSync(pagePath, bytes)
    // a fresh start re-mirrors the changed file (stands in for the on-device
    // inotify push, which doesn't fire under macOS FSEvents in this harness)
    await restartDaemon()

    const inCloud = await until(async () => {
        const r = await cloudPage()
        if (r.status !== 200) return null
        return bytesEqual(new Uint8Array(await r.arrayBuffer()), bytes) ? true : null
    })
    expect(inCloud).toBe(true)
}, 30_000)

/**
 * F5 — op-mode content-hash dedup, end to end through the REAL daemon.
 *
 * An op-mode page's cloud revision is "ops:N", never a content sha, so the old
 * `base == local_rev` dedup could never match and the daemon re-PUT the page
 * every tick.
 *
 * The DIRECT signal the fix changes is the number of PUTs the daemon sends:
 * with the fix, a page the daemon just PULLED (whose content it wrote to disk
 * and whose content hash it recorded) is recognized as unchanged and is never
 * re-PUT; without the fix, the daemon re-PUTs it on every subsequent trigger
 * (the pulled write's own page.changed event + the periodic reconcile_all).
 * We assert on that PUT COUNT via the daemon's `cloud: pushed {doc}/{page}`
 * stderr line — NOT on the cloud op-head. The op-head is a WEAK signal here:
 * the server's diffToOps is idempotent by item id, so a byte-identical re-PUT
 * appends ZERO ops regardless of whether the dedup fix is present, and the
 * op-head would stay pinned even with the fix reverted. The op-head check is
 * kept only as a secondary invariant (no spurious ops leaked through).
 */
itDaemon('daemon <-> cloud op-mode: a just-pulled page is not re-pushed (PUT count stays flat)', async () => {
    // Fresh doc/page so this can't interfere with the blob-mode page above.
    const OPDOC = '33333333-3333-4333-a333-333333333333'
    const OPPAGE = 'cccccccc-cccc-4ccc-accc-cccccccccccc'
    mkdirSync(join(storeDir, OPDOC), { recursive: true })
    writeFileSync(
        join(storeDir, `${OPDOC}.metadata`),
        JSON.stringify({ visibleName: 'Op Notes', parent: '', type: 'DocumentType', lastModified: '1750000000000', deleted: false, pinned: false, version: 1 }),
    )
    writeFileSync(
        join(storeDir, `${OPDOC}.content`),
        JSON.stringify({ fileType: '', formatVersion: 2, cPages: { pages: [{ id: OPPAGE }] } }),
    )

    // Web appends ops -> the page becomes op-mode in the cloud. Build a real
    // add-item op by diffing an empty .rm vs a one-stroke .rm via the bridge.
    const { diffToOps } = await import('@weft/sync-engine')
    const { encodeOp } = await import('@weft/sync-engine')
    const empty = RmDocument.empty('c8050a7c-0000-4000-a000-000000000001').serialize()
    const oneStroke = pageWith([[-200, 200, 200, 800]])
    const { ops } = diffToOps(empty, oneStroke)
    expect(ops.length).toBeGreaterThan(0)
    const post = await fetch(`${cloudUrl}/api/documents/${OPDOC}/pages/${OPPAGE}/ops`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
            ops: ops.map((o) => Buffer.from(encodeOp(o)).toString('base64')),
            author: 'c8050a7c-0000-4000-a000-000000000001',
        }),
    })
    expect(post.ok).toBe(true)

    const headOf = async (): Promise<number> => {
        const r = await fetch(`${cloudUrl}/api/documents/${OPDOC}/pages/${OPPAGE}/ops?since=0`, {
            headers: auth,
        })
        return ((await r.json()) as { head: number }).head
    }
    // Op-head after the web append, before the daemon touches the page.
    const headBefore = await headOf()

    // the daemon pulls the reconstructed op-mode .rm down to the device store.
    const opPagePath = join(storeDir, OPDOC, `${OPPAGE}.rm`)
    await restartDaemon()
    const pulled = await until(async () => (existsSync(opPagePath) ? true : null))
    expect(pulled).toBe(true)

    // Let the daemon settle and PERSIST its sync state (cloud-state.json, which
    // now carries the content hash pull_page recorded for this page). Wait a
    // couple of ticks (CLOUD_PULL_SECS=2) so at least one tick's `save` runs.
    await new Promise((r) => setTimeout(r, 3000))
    const puts0 = pushCount(OPDOC, OPPAGE)

    // PRIMARY signal — a deterministic push trigger that works in THIS harness.
    // The inotify watcher doesn't fire under macOS FSEvents, and the periodic
    // reconcile_all is ~80s away, so the reliable push path is the daemon's
    // STARTUP reconcile, which walks every page and calls push_page. We restart:
    //   - WITH the fix: the persisted content hash makes push_page dedup the
    //     just-pulled op-mode page -> NO `cloud: pushed` line for it.
    //   - WITHOUT the fix (old base==local_rev): "ops:N" never equals a sha, so
    //     push_page always re-PUTs -> a fresh `cloud: pushed` line appears.
    // So the PUT count for this page must NOT increase across the restart. This
    // is the assertion that actually distinguishes the fix from a regression
    // (verified: reverting should_skip_push makes puts1 > puts0 here).
    await restartDaemon()
    // give the startup reconcile time to run and (mis)push if it's going to
    await until(async () => (existsSync(opPagePath) ? true : null))
    await new Promise((r) => setTimeout(r, 3000))
    const puts1 = pushCount(OPDOC, OPPAGE)
    expect(puts1).toBe(puts0)

    // SECONDARY invariant: the cloud op-head never grew either (no spurious ops
    // leaked through even if a PUT had slipped past the dedup). Weaker than the
    // PUT-count check because diffToOps is idempotent by item id, so this alone
    // cannot catch a re-PUT loop — kept as a belt-and-suspenders check.
    expect(await headOf()).toBe(headBefore)
}, 40_000)

itDaemon('solo tablet Undo and Redo do not replace the local drawing after browser open', async () => {
    const drawn = new Uint8Array(readFileSync(pagePath))
    const stateFile = join(tmpRoot, 'cloud-state.json')
    const persisted = (bytes: Uint8Array) => {
        if (!existsSync(stateFile)) return false
        const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { pushed?: Record<string, string> }
        return state.pushed?.[`${DOC}/${PAGE}`] === new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    }
    await until(async () => persisted(drawn) || null)
    const snapshot = await fetch(`${cloudUrl}/api/documents/${DOC}/pages/${PAGE}/snapshot`, { headers: auth })
    expect(snapshot.ok).toBe(true)

    const doc = RmDocument.parse(drawn)
    const index = doc.blocks.findLastIndex((block) => block.type === 'sceneLineItem')
    expect(index).toBeGreaterThanOrEqual(0)
    doc.blocks.splice(index, 1)
    for (const bytes of [doc.serialize(), drawn]) {
        daemon.kill()
        await daemon.exited
        writeFileSync(pagePath, bytes)
        const inode = statSync(pagePath).ino
        const logStart = daemonLog.length
        daemon = spawnDaemon()
        await until(async () => daemonLog.slice(logStart).includes(`cloud: pushed ${DOC}/${PAGE}`) || null)
        expect(new Uint8Array(await (await cloudPage()).arrayBuffer())).toEqual(bytes)
        expect(statSync(pagePath).ino).toBe(inode)
        expect(daemonLog.slice(logStart)).not.toContain(`cloud: pulled ${DOC}/${PAGE}`)
    }
}, 30_000)

itDaemon('an already paired sibling cannot erase an offline-unseen page by editing ink', async () => {
    const disk = mkdtempSync(join(tmpdir(), 'weft-catalogue-offline-'))
    const notebook = crypto.randomUUID()
    const [first, second, third, fourth] = Array.from({ length: 4 }, () => crypto.randomUUID())
    const headers = { authorization: 'Bearer dev:catalogue-partition-test' }
    const documents = async (withAuth: Record<string, string> = headers) =>
        (await (await fetch(`${cloudUrl}/api/documents`, { headers: withAuth })).json() as {
            documents: { id: string; create?: boolean; lastModified?: number; pages: { id: string }[] }[]
        }).documents.find(d => d.id === notebook)
    const order = async () => (await documents())?.pages.map(p => p.id)
    const endpoint = (page: string) => `${cloudUrl}/api/documents/${notebook}/pages/${page}/rm`
    const device = async (name: string) => {
        const dir = join(disk, name), home = join(dir, 'xochitl'), templates = join(dir, 'templates')
        mkdirSync(join(home, notebook), { recursive: true })
        mkdirSync(templates)
        const paired = await fetch(`${cloudUrl}/api/pair`, { headers, method: 'POST', body: '{}' })
        expect(paired.ok).toBe(true)
        const { token } = await paired.json() as { token: string }
        const config = join(dir, 'cloud.json')
        writeFileSync(config, JSON.stringify({ url: cloudUrl, token }))
        let child: Subprocess | undefined
        return {
            headers: { 'x-device-token': token },
            meta(stamp: number) {
                writeFileSync(join(home, `${notebook}.metadata`), JSON.stringify({
                    type: 'DocumentType', parent: '', visibleName: 'Causality fixture', lastModified: String(stamp),
                }))
            },
            catalogue(pages: string[], deleted?: string) {
                writeFileSync(join(home, `${notebook}.content`), JSON.stringify({
                    fileType: 'notebook', formatVersion: 2, cPages: {
                        pages: pages.map(id => id === deleted ? { id, deleted: { value: 1 } } : { id }),
                    },
                }))
            },
            ink(page: string, bytes: Uint8Array) { writeFileSync(join(home, notebook, `${page}.rm`), bytes) },
            start() {
                child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', home,
                    '--templates-dir', templates, '--cloud-config', config],
                { env: { ...process.env, CLOUD_PULL_SECS: '1' }, stdout: 'ignore', stderr: 'ignore' })
            },
            async stop() {
                if (child) { child.kill(); await child.exited; child = undefined }
            },
        }
    }
    const a = await device('a'), b = await device('b'), newlyPaired = await device('new-pairing')
    const stamp = Date.now() + 60_000 // deliberately newer than the competing catalogue
    const initial = pageWith([[0, 0, 40, 1]])
    const updated = pageWith([[0, 0, 40, 1], [300, 300, 350, 350]])
    const publishedInk = async (id: string, bytes: Uint8Array) => {
        const r = await fetch(endpoint(id), { headers })
        return r.ok && bytesEqual(new Uint8Array(await r.arrayBuffer()), bytes)
    }
    try {
        for (const tablet of [a, b]) {
            tablet.catalogue([first, second])
            tablet.ink(second, initial)
            tablet.meta(stamp)
        }
        a.start()
        await until(async () => await publishedInk(second, initial) ? true : null)
        b.start()
        await until(async () => {
            const replicaDoc = await documents(b.headers)
            return replicaDoc && !replicaDoc.create ? true : null
        })
        await Promise.all([a.stop(), b.stop()])

        // A adds a page before B comes back. B only edited the ink on an existing page.
        a.catalogue([first, second, third]); a.meta(stamp + 1)
        a.ink(third, initial)
        a.start()
        await until(async () => (await order())?.includes(third) && await publishedInk(third, initial) ? true : null)
        b.ink(second, updated); b.meta(stamp + 2)
        b.start()
        await until(async () => await publishedInk(second, updated) ? true : null)
        expect(await order()).toEqual([first, second, third])
        expect(await publishedInk(third, initial)).toBe(true)

        // An explicit removal of an observed page, unlike mere absence, survives B.
        await Promise.all([a.stop(), b.stop()])
        a.catalogue([first, second, third], first); a.meta(stamp + 3)
        a.start()
        await until(async () => (await order())?.join(',') === [second, third].join(',') ? true : null)
        b.meta(stamp + 4); b.start()
        await until(async () => (await documents())?.lastModified === stamp + 4 ? true : null)
        expect(await order()).toEqual([second, third])

        // First report through a new pairing: a pre-existing offline page
        // must become visible, not get remembered as already published. Keep
        // the canonical order, the unseen third page, and first's deletion.
        newlyPaired.catalogue([fourth, first, second])
        newlyPaired.ink(fourth, updated); newlyPaired.meta(stamp + 5)
        newlyPaired.start()
        await until(async () => await publishedInk(fourth, updated) ? true : null)
        expect(await order()).toEqual([second, third, fourth])
        await newlyPaired.stop()
        const restartStamp = stamp + 40_000
        newlyPaired.meta(restartStamp)
        newlyPaired.start()
        await until(async () => ((await documents())?.lastModified ?? 0) >= restartStamp ? true : null)
        expect(await order()).toEqual([second, third, fourth])
    } finally {
        await Promise.all([a.stop(), b.stop(), newlyPaired.stop()])
        rmSync(disk, { recursive: true, force: true })
    }
}, 40_000)

itDaemon('a tablet-token save reaches the local daemon through the change feed', async () => {
    const before = await until(async () => {
        const response = await cloudPage()
        return response.ok ? response : null
    })
    const revision = before.headers.get('x-rm-revision')!
    const doc = RmDocument.parse(new Uint8Array(await before.arrayBuffer()))
    const index = doc.blocks.findLastIndex((block) => block.type === 'sceneLineItem')
    expect(index).toBeGreaterThanOrEqual(0)
    doc.blocks.splice(index, 1)
    const saved = doc.serialize()
    const localBefore = new Uint8Array(readFileSync(pagePath))
    const pair = await fetch(`${cloudUrl}/api/pair`, { method: 'POST', headers: auth, body: '{}' })
    const { token } = (await pair.json()) as { token: string }
    const put = await fetch(`${cloudUrl}/api/documents/${DOC}/pages/${PAGE}/rm`, {
        method: 'PUT',
        headers: { 'x-device-token': token, 'x-base-revision': revision, 'x-client-id': 'rmsyncd' },
        body: saved as unknown as BodyInit,
    })
    expect(put.ok).toBe(true)
    const remote = new Uint8Array(await (await cloudPage()).arrayBuffer())
    expect(bytesEqual(remote, localBefore)).toBe(false)
    // Poll for less than the harness's 80-second revision sweep interval.
    const delivered = await until(async () =>
        bytesEqual(new Uint8Array(readFileSync(pagePath)), remote) ? true : null,
    12_000)
    expect(delivered).toBe(true)
}, 20_000)

itDaemon('an independently paired daemon preserves the full notebook and edits a non-first page offline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-replica-'))
    const replicaAuth = { authorization: 'Bearer dev:replica-test' }
    const second = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' // intentionally sorts before PAGE
    const ids = [PAGE, second]
    const secondPage = `${cloudUrl}/api/documents/${DOC}/pages/${second}/rm`
    const initial = pageWith([[20, 300, 50, 380]])
    const later = pageWith([[20, 300, 50, 380], [50, 380, 90, 400]])
    const remoteDocs = (headers: Record<string, string> = replicaAuth) => fetch(`${cloudUrl}/api/documents`, { headers })
        .then((r) => r.json() as Promise<{ documents: Array<{
            id: string
            create?: boolean
            pages: Array<{ id: string; template?: string; nativeIndex?: string }>
        }> }>)
    const device = async (name: string) => {
        const pair = await fetch(`${cloudUrl}/api/pair`, { method: 'POST', headers: replicaAuth, body: '{}' })
        expect(pair.ok).toBe(true)
        const { token } = (await pair.json()) as { token: string }
        const home = join(root, name)
        const dir = join(home, 'xochitl')
        const contentPath = join(dir, `${DOC}.content`)
        const templates = join(home, 'templates')
        const config = join(home, 'cloud.json')
        mkdirSync(join(dir, DOC), { recursive: true })
        mkdirSync(templates)
        writeFileSync(config, JSON.stringify({ url: cloudUrl, token }))
        let child: Subprocess | undefined
        return {
            dir, contentPath,
            pagePath: (id: string) => join(dir, DOC, `${id}.rm`),
            headers: { 'x-device-token': token },
            start() {
                child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', dir,
                    '--templates-dir', templates, '--cloud-config', config],
                { env: { ...process.env, CLOUD_PULL_SECS: '1' }, stdout: 'ignore', stderr: 'ignore' })
            },
            async stop() {
                if (!child) return
                child.kill()
                await child.exited
                child = undefined
            },
        }
    }
    const a = await device('source')
    const b = await device('sibling')
    const onDisk = (path: string, bytes: Uint8Array) =>
        existsSync(path) && bytesEqual(readFileSync(path), bytes)
    try {
        writeFileSync(join(a.dir, `${DOC}.metadata`), JSON.stringify({
            visibleName: 'Ordered notebook', parent: '', type: 'DocumentType', lastModified: '1750000000000',
        }))
        writeFileSync(a.contentPath, JSON.stringify({
            fileType: 'notebook',
            formatVersion: 2,
            pageCount: 2,
            cPages: { pages: [
                { id: PAGE, idx: { timestamp: '1:2', value: 'bb' } },
                { id: second, idx: { timestamp: '1:2', value: 'bc' }, template: { value: 'P Grid large' } },
            ] },
        }))
        writeFileSync(a.pagePath(PAGE), pageWith([[-100, 50, -25, 50]]))
        writeFileSync(a.pagePath(second), initial)
        a.start()
        await until(async () => {
            const page = await fetch(secondPage, { headers: replicaAuth })
            return page.ok && (await remoteDocs()).documents[0]?.pages.length === 2 ? true : null
        })
        await a.stop()

        b.start()
        // Wait for B to report its own inventory. Merely fetching A's record
        // doesn't exercise the LWW path that used to overwrite A's catalogue.
        await until(async () => {
            const [doc] = (await remoteDocs(b.headers)).documents
            return doc && !doc.create && onDisk(b.pagePath(second), initial) ? true : null
        })
        const native = JSON.parse(readFileSync(b.contentPath, 'utf8'))
        expect(native.pageCount).toBe(2)
        expect(native.cPages.pages.map((p: { id: string }) => p.id)).toEqual(ids)
        expect(native.cPages.pages.map((p: { idx: { value: string } }) => p.idx.value)).toEqual(['bb', 'bc'])
        expect(native.cPages.pages[1].template.value).toBe('P Grid large')
        expect((await remoteDocs()).documents[0].pages.map(p => p.id)).toEqual(ids)

        await b.stop()
        writeFileSync(b.pagePath(second), later)
        b.start()
        await until(async () => {
            const page = await fetch(secondPage, { headers: replicaAuth })
            return page.ok && bytesEqual(new Uint8Array(await page.arrayBuffer()), later) ? true : null
        })
        expect((await remoteDocs()).documents[0].pages.map(p => p.id)).toEqual(ids)
        a.start()
        await until(async () => onDisk(a.pagePath(second), later) ? true : null)
        expect((await remoteDocs()).documents[0].pages.map(p => p.id)).toEqual(ids)
    } finally {
        await a.stop()
        await b.stop()
        rmSync(root, { force: true, recursive: true })
    }
}, 40_000)

itDaemon('tablet Duplicate preserves native bytes and recovers only the explicitly selected editable overlay', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-recovery-identity-'))
    const nativeDirectory = join(root, 'xochitl')
    const config = join(root, 'cloud.json')
    const original = '95100000-0000-4000-a000-000000000001'
    const duplicate = '95100000-0000-4000-a000-000000000002'
    const folder = '95100000-0000-4000-a000-000000000003'
    const page = '95100000-0000-4000-a000-000000000004'
    const copiedPage = '95100000-0000-4000-a000-000000000005'
    const native = pageWith([[-100, 100, 100, 500]])
    const user = 'recovery-identity'
    const overlay: OverlayDocument = { shapes: [{
        shapeId: 'shape:editable', kind: 'geo', x: 10, y: 20, rotation: 0,
        props: { geo: 'rectangle' }, rendered: [], renderRevision: '', state: 'live',
        version: { actor: 'f73f497f-0000-4000-a000-000000000000', ts: 1 },
    }] }
    const editedOverlay: OverlayDocument = {
        shapes: overlay.shapes.map(shape => ({
            ...shape, x: 30, props: { geo: 'ellipse' }, version: { ...shape.version, ts: 2 },
        })),
    }
    const relay = startCloud({ port: 0, db: join(root, 'relay.db') })
    const origin = `http://localhost:${relay.port}`
    const token = relay.store.mintDeviceToken(user, 'synthetic tablet')
    const link = new Bun.CryptoHasher('sha256').update(`${origin}|${token}`).digest('hex')
    const recoveryDirectory = join(root, 'recovery-v1', link)
    const options = { nativeDirectory, recoveryDirectory }
    const manifest = (id: string, pageId: string) => join(recoveryDirectory, id, pageId, 'checkpoint.json')
    const writeMetadata = (id: string, name: string, parent: string, type = 'DocumentType') =>
        writeFileSync(join(nativeDirectory, id + '.metadata'), JSON.stringify({
            type, visibleName: name, parent, lastModified: String(Date.now()),
        }))
    const writeNotebook = (id: string, name: string, pageId: string) => {
        mkdirSync(join(nativeDirectory, id), { recursive: true })
        writeFileSync(join(nativeDirectory, id, pageId + '.rm'), native)
        writeFileSync(join(nativeDirectory, id + '.content'), JSON.stringify({
            fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: pageId }] },
        }))
        writeMetadata(id, name, '')
    }
    const start = () => spawn([
        DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', nativeDirectory,
        '--templates-dir', join(root, 'templates'), '--cloud-config', config,
    ], {
        env: { ...process.env, WEFT_TABLET_RECOVERY: '1', CLOUD_PULL_SECS: '2' },
        stderr: 'ignore', stdout: 'ignore',
    })
    let child: Subprocess | undefined
    const stop = async () => {
        if (!child) return
        child.kill('SIGKILL')
        await child.exited
        child = undefined
    }
    try {
        mkdirSync(join(root, 'templates'))
        writeFileSync(config, JSON.stringify({ url: origin, token }))
        writeNotebook(original, 'Recovery source', page)
        relay.store.putSnapshot(user, original, page, encodeSnapshot(native, overlay))

        child = start()
        await until(async () => existsSync(manifest(original, page)) || null)
        await until(async () => {
            if (!existsSync(join(root, 'cloud-state.json'))) return null
            const state = JSON.parse(readFileSync(join(root, 'cloud-state.json'), 'utf8'))
            return state.revisions?.[`${original}/${page}`] ? true : null
        })
        await stop()
        const before = prepareNotebookRestore({ ...options, notebookId: original })
        expect(before.pages[0]?.overlay).toEqual(overlay)

        // While the daemon is down, move the whole notebook and model stock
        // Duplicate with fresh notebook/page IDs but identical native bytes.
        writeMetadata(folder, 'Target folder', '', 'CollectionType')
        writeMetadata(original, 'Recovery source', folder)
        writeNotebook(duplicate, 'Recovery source copy', copiedPage)
        expect(prepareNotebookRestore({ ...options, notebookId: original })).toEqual(before)
        expect(() => prepareNotebookRestore({ ...options, notebookId: duplicate })).toThrow()

        // A browser edit after Duplicate changes the overlay, not the native
        // page. The bytes of the stock copy also match this newer state.
        const edit = await fetch(`${origin}/api/documents/${original}/pages/${page}/snapshot`, {
            method: 'PUT',
            headers: { authorization: `Bearer dev:${user}` },
            body: Buffer.from(encodeSnapshot(native, editedOverlay)),
        })
        expect(edit.status).toBe(200)
        child = start()
        await until(async () => existsSync(manifest(duplicate, copiedPage)) || null)
        const after = await until(async () => {
            const candidate = prepareNotebookRestore({ ...options, notebookId: original })
            return JSON.stringify(candidate.pages[0]?.overlay) !== JSON.stringify(before.pages[0]?.overlay)
                ? candidate : null
        })
        expect(after.pages[0]?.overlay).toMatchObject(editedOverlay)
        const { documents } = JSON.parse(relay.store.getDocuments(user))
        expect(documents).toHaveLength(3) // original, native copy, destination folder
        expect(documents.filter((d: { id: string }) => d.id === original || d.id === duplicate))
            .toEqual(expect.arrayContaining([
                expect.objectContaining({ id: original, parent: folder, pages: [expect.objectContaining({ id: page })] }),
                expect.objectContaining({ id: duplicate, parent: '', pages: [expect.objectContaining({ id: copiedPage })] }),
            ]))
        const copy = prepareNotebookRestore({ ...options, notebookId: duplicate })
        expect(copy.pages[0]?.nativeBase64).toBe(before.pages[0]?.nativeBase64)
        expect(copy.pages[0]?.nativeBase64).toBe(after.pages[0]?.nativeBase64)
        expect(copy.pages[0]?.overlay).toMatchObject({ shapes: [] })

        await stop()
        writeMetadata(duplicate, 'Recovery source copy', folder)
        child = start()
        // Wait for restart reconciliation rather than reading only stale
        // recovery files before the new process has seen the notebook.
        await until(async () => {
            const { documents: latest } = JSON.parse(relay.store.getDocuments(user))
            return latest.some((d: { id: string; parent: string }) => d.id === duplicate && d.parent === folder)
                ? true : null
        })
        expect(prepareNotebookRestore({ ...options, notebookId: original })).toEqual(after)
        expect(prepareNotebookRestore({ ...options, notebookId: duplicate })).toEqual(copy)

        const request = {
            cloud: origin, apiKey: relay.store.mintApiKey(user, 'synthetic recovery').key,
            source: original, target: duplicate,
        }
        const plan = await requestDuplicateRecovery(request)
        expect(plan?.pages).toEqual([
            { sourcePage: page, targetPage: copiedPage, sourceRevision: expect.stringMatching(/^ops:/) },
        ])
        await requestDuplicateRecovery({ ...request, checkpoint: plan!.checkpoint })
        const restoredOverlay = await fetch(`${origin}/api/documents/${duplicate}/pages/${copiedPage}/overlay`, {
            headers: { 'x-api-key': request.apiKey },
        })
        expect(restoredOverlay.status).toBe(200)
        expect(await restoredOverlay.json()).toEqual(after.pages[0]?.overlay)

        // Local sidecars are refreshed by the recovery sweep. Restart to
        // exercise that sweep deterministically with the copied native file.
        await stop()
        child = start()
        const restored = await until(async () => {
            const candidate = prepareNotebookRestore({ ...options, notebookId: duplicate })
            return candidate.pages[0]?.overlay.shapes.length ? candidate : null
        })
        expect(restored.pages[0]?.overlay).toEqual(after.pages[0]?.overlay)
        expect(restored.pages[0]?.nativeBase64).toBe(copy.pages[0]?.nativeBase64)
        expect(prepareNotebookRestore({ ...options, notebookId: original })).toEqual(after)
    } finally {
        await stop()
        relay.stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 30_000)

itDaemon('a fenced native capture refuses a restored relay and only replays an exact committed receipt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-fenced-capture-'))
    const db = join(root, 'relay.db')
    let relay = startCloud({ experimentalNativeBranch: true, port: 0, db })
    let restored: CloudServer | undefined
    let target = relay.port
    let olderRelay = false
    let withholdAck = false
    let wrongAck = false
    let accepted: unknown
    const writes: string[] = []
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
        const path = new URL(request.url).pathname
        if (request.method === 'PUT') writes.push(path)
        if (olderRelay && path.endsWith('/native-branch-v2')) return new Response(null, { status: 404 })
        const result = await fetch(`http://127.0.0.1:${target}${path}`, {
            method: request.method, headers: request.headers,
            body: request.method === 'PUT' ? await request.arrayBuffer() : undefined,
        })
        if (request.method === 'PUT' && result.ok && withholdAck) {
            accepted = await result.json()
            return new Response(null, { status: 502 })
        }
        if (request.method === 'PUT' && result.ok && wrongAck) {
            return Response.json({ ...await result.json() as object, authority: crypto.randomUUID() })
        }
        return result
    } })
    const live = join(root, 'xochitl')
    const stage = join(root, 'staged')
    const link = join(root, 'cloud.json')
    const manifest = join(stage, 'capture.json')
    const origin = proxy.url.origin
    const endpoint = `/api/documents/${DOC}/pages/${PAGE}/native-branch-v2`
    const user = 'fenced-native-fixture'
    const token = relay.store.mintDeviceToken(user, 'original link')
    const sibling = relay.store.mintDeviceToken(user, 'different pairing')
    const hash = (data: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(data).digest('hex')
    const read = () => fetch(origin + endpoint, { headers: { 'x-device-token': token } })
    const writeLink = (url = origin, credential = token) => writeFileSync(link, JSON.stringify({ url, token: credential }))
    const run = async () => {
        const child = spawn([DAEMON, '--publish-native-branch', manifest, '--cloud-config', link, '--xochitl-dir', live], {
            stdout: 'pipe', stderr: 'pipe',
        })
        const [exit, out, err] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
        return { exit, out, err }
    }
    try {
        mkdirSync(live)
        mkdirSync(stage)
        const base = pageWith([[0, 0, 40, 60]])
        const branch = pageWith([[0, 0, 40, 60], [100, 120, 140, 160]])
        relay.store.putSnapshot(user, DOC, PAGE, encodeSnapshot(base, { shapes: [] }))
        const anonymous = await fetch(origin + endpoint)
        expect(anonymous.status).toBe(401)
        expect(anonymous.headers.get('x-weft-snapshot-authority')).toBeNull()
        const observed = await read()
        expect(observed.status).toBe(200)
        expect(observed.headers.get('cache-control')).toBe('private, no-store')
        expect(new Uint8Array(await observed.arrayBuffer())).toEqual(base)
        const authority = observed.headers.get('x-weft-snapshot-authority')!
        expect(authority).toBeString()
        const baseRevision = observed.headers.get('x-rm-revision')!
        const backup = relay.store.backup(join(root, 'backups'))
        const competing = RmDocument.parse(base)
        competing.createLayer('Preserve relay edit', { authorUuid: 'ab250001-0000-4000-a000-000000000001' })
        relay.store.putSnapshot(user, DOC, PAGE, encodeSnapshot(competing.serialize(), { shapes: [] }))
        const head = relay.store.deviceRevision(user, DOC, PAGE)
        const capture = { doc: DOC, page: PAGE, head, baseRevision, baseFile: 'base.rm', branchFile: 'branch.rm',
            baseSha256: hash(base), branchSha256: hash(branch) }
        const sealed = { version: 2, destination: { url: origin, deviceSha256: hash(token), authority }, capture }
        writeFileSync(join(stage, 'base.rm'), base)
        writeFileSync(join(stage, 'branch.rm'), branch)
        writeFileSync(manifest, JSON.stringify(sealed))
        writeLink(undefined, sibling)
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('relay link changed') })
        writeLink(`http://127.0.0.1:${relay.port}`)
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('relay link changed') })
        writeLink(origin + '/')
        for (const invalid of [
            JSON.stringify({ ...sealed, version: null }),
            JSON.stringify({ ...capture, ...sealed }),
            JSON.stringify({ ...capture, destination: null }),
            JSON.stringify({ ...capture, capture: null }),
            `{"version":1,${JSON.stringify(sealed).slice(1)}`,
        ]) {
            writeFileSync(manifest, invalid)
            expect((await run()).exit).toBe(1)
        }
        writeFileSync(manifest, JSON.stringify(sealed))
        expect(writes).toEqual([])

        olderRelay = true
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('404') })
        olderRelay = false
        expect(writes).toEqual([endpoint])
        expect(relay.store.deviceRevision(user, DOC, PAGE)).toBe(head)

        const restoredDb = join(root, 'restored.db')
        cpSync(join(backup, 'weft.db'), restoredDb)
        cpSync(join(backup, 'files'), restoredDb + '-files', { recursive: true })
        restored = startCloud({ experimentalNativeBranch: true, port: 0, db: restoredDb })
        const fork = RmDocument.parse(base)
        fork.createLayer('Keep this different restored layer', { authorUuid: 'ab250001-0000-4000-a000-000000000001' })
        restored.store.putSnapshot(user, DOC, PAGE, encodeSnapshot(fork.serialize(), { shapes: [] }))
        target = restored.port
        const remote = await read()
        expect(remote.status).toBe(200)
        expect(remote.headers.get('x-rm-revision')).toBe(head)
        expect(remote.headers.get('x-weft-snapshot-authority')).not.toBe(authority)
        await remote.arrayBuffer()
        const restoredBefore = restored.store.reconstructDevicePage(user, DOC, PAGE)
        expect(restoredBefore.bytes).not.toEqual(relay.store.reconstructDevicePage(user, DOC, PAGE).bytes)
        const restoredFeed = restored.store.changesSince(user, 0)
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('409') })
        writeFileSync(manifest, JSON.stringify(capture))
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('422') })
        writeFileSync(manifest, JSON.stringify(sealed))
        expect(restored.store.reconstructDevicePage(user, DOC, PAGE)).toEqual(restoredBefore)
        expect(restored.store.changesSince(user, 0)).toEqual(restoredFeed)

        target = relay.port
        withholdAck = true
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('502') })
        withholdAck = false
        const committed = relay.store.reconstructDevicePage(user, DOC, PAGE)
        expect(accepted).toEqual({ revision: committed.revision, merged: true, branchSha256: hash(branch), authority })
        expect(RmDocument.parse(committed.bytes).layers().map(layer => layer.label)).toContain('Preserve relay edit')
        const feed = relay.store.changesSince(user, 0)
        const usage = relay.store.usageBytes(user, 'created')
        relay.stop()
        relay = startCloud({ experimentalNativeBranch: true, port: 0, db })
        target = relay.port
        const afterRestart = await read()
        const liveAuthority = afterRestart.headers.get('x-weft-snapshot-authority')!
        expect(liveAuthority).not.toBe(authority)
        await afterRestart.arrayBuffer()
        const proof = { 'x-device-token': token, 'x-base-revision': baseRevision,
            'x-weft-native-base-sha256': capture.baseSha256, 'if-match': `"${head}"` }
        const send = (headers: Record<string, string>, bytes = branch) => fetch(`http://127.0.0.1:${target}${endpoint}`, {
            method: 'PUT', headers: { ...proof, ...headers }, body: Buffer.from(bytes),
        })
        const missingProof = await send({})
        expect(missingProof.status).toBe(400)
        expect(await missingProof.json()).toEqual({ error: 'Invalid native branch authority' })
        for (const refused of [
            await send({ 'x-weft-snapshot-authority': authority, 'x-device-token': sibling }),
            await send({ 'x-weft-snapshot-authority': crypto.randomUUID() }),
            await send({ 'x-weft-snapshot-authority': authority }, base),
        ]) {
            expect({ status: refused.status, body: await refused.text() }).toEqual({
                status: 409, body: JSON.stringify({ error: 'native-authority-changed' }),
            })
        }
        wrongAck = true
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('invalid publication acknowledgment') })
        wrongAck = false
        const retry = await run()
        expect(retry.exit, retry.err).toBe(0)
        expect(JSON.parse(retry.out)).toEqual(accepted)
        expect(relay.store.reconstructDevicePage(user, DOC, PAGE)).toEqual(committed)
        expect(relay.store.changesSince(user, 0)).toEqual(feed)
        expect(relay.store.usageBytes(user, 'created')).toBe(usage)
        expect(readFileSync(join(stage, 'base.rm'))).toEqual(Buffer.from(base))
        expect(readFileSync(join(stage, 'branch.rm'))).toEqual(Buffer.from(branch))
        expect(writes.filter(path => path !== endpoint)).toEqual([endpoint.replace(/-v2$/, '')])
    } finally {
        proxy.stop(true)
        relay.stop()
        restored?.stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 30_000)

itDaemon('the real staged native command recovers a lost receipt after restart and Undo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-staged-capture-'))
    const db = join(root, 'relay.db')
    let relay = startCloud({ experimentalNativeBranch: true, port: 0, db })
    let originalReceipt: unknown
    let publicationAttempts = 0
    const proxy = Bun.serve({
        port: 0, hostname: '127.0.0.1',
        async fetch(request) {
            const isPublication = request.url.endsWith('/native-branch-v2') && request.method === 'PUT'
            if (isPublication) publicationAttempts++
            const response = await fetch(`http://127.0.0.1:${relay.port}` + new URL(request.url).pathname, {
                method: request.method, headers: request.headers, body: request.body,
            })
            if (!originalReceipt && isPublication && response.ok) {
                originalReceipt = await response.json()
                return new Response(null, { status: 502 })
            }
            return response
        },
    })
    const live = join(root, 'xochitl')
    const capture = join(root, 'capture')
    const user = 'staged-capture-test'
    const origin = proxy.url.origin
    const pageUrl = `${origin}/api/documents/${DOC}/pages/${PAGE}`
    const endpoint = pageUrl + '/native-branch-v2'
    const token = relay.store.mintDeviceToken(user, 'synthetic tablet')
    const hash = (bytes: Uint8Array | string) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const config = join(root, 'cloud.json')
    const manifest = join(capture, 'capture.json')
    const liveFile = join(live, 'untouched.rm')
    const base = pageWith([[0, 0, 40, 60]])
    const branch = pageWith([[0, 0, 40, 60], [100, 120, 140, 160]])
    const args = ['--cloud-config', config, '--xochitl-dir', live]
    const run = async (path = manifest) => {
        const child = spawn([DAEMON, '--publish-native-branch', path, ...args], {
            env: { PATH: process.env.PATH, HOME: process.env.HOME },
            stdout: 'pipe', stderr: 'pipe',
        })
        const [exit, out, err] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
        return { exit, out, err }
    }
    try {
        mkdirSync(live)
        mkdirSync(capture)
        writeFileSync(config, JSON.stringify({ url: origin, token }))
        writeFileSync(liveFile, base)
        writeFileSync(join(capture, 'base.rm'), base)
        writeFileSync(join(capture, 'branch.rm'), branch)
        relay.store.putSnapshot(user, DOC, PAGE, encodeSnapshot(base, { shapes: [] }))
        const baseRevision = relay.store.deviceRevision(user, DOC, PAGE)
        const current = RmDocument.parse(base)
        current.createLayer('Keep this relay layer', { authorUuid: 'ab250001-0000-4000-a000-000000000001' })
        relay.store.putSnapshot(user, DOC, PAGE, encodeSnapshot(current.serialize(), { shapes: [] }))
        const head = relay.store.deviceRevision(user, DOC, PAGE)
        const observedHead = await fetch(endpoint, { headers: { 'x-device-token': token } })
        expect(observedHead.status).toBe(200)
        const authority = observedHead.headers.get('x-weft-snapshot-authority')!
        expect(authority).toBeString()
        await observedHead.arrayBuffer()
        const staged = {
            doc: DOC, page: PAGE, head, baseRevision,
            baseFile: 'base.rm', branchFile: 'branch.rm',
            baseSha256: hash(base), branchSha256: hash(branch),
        }
        const data = JSON.stringify({
            version: 2, destination: { url: origin, deviceSha256: hash(token), authority }, capture: staged,
        })
        writeFileSync(manifest, data)
        const wrongLocation = join(live, 'capture.json')
        writeFileSync(wrongLocation, data)
        expect(await run(wrongLocation)).toMatchObject({
            exit: 1, err: expect.stringContaining('outside the live store'),
        })
        const containingLocation = join(root, 'capture.json')
        writeFileSync(containingLocation, data)
        writeFileSync(join(root, 'base.rm'), base)
        writeFileSync(join(root, 'branch.rm'), branch)
        expect(await run(containingLocation)).toMatchObject({
            exit: 1, err: expect.stringContaining('outside the live store'),
        })
        expect(publicationAttempts).toBe(0)
        expect(relay.store.deviceRevision(user, DOC, PAGE)).toBe(head)
        writeFileSync(join(capture, 'branch.rm'), base)
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('staged file digest changed') })
        expect(relay.store.deviceRevision(user, DOC, PAGE)).toBe(head)

        writeFileSync(join(capture, 'branch.rm'), branch)
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('502') })
        const merged = relay.store.reconstructDevicePage(user, DOC, PAGE)
        expect(originalReceipt).toEqual({
            revision: merged.revision, merged: true, branchSha256: hash(branch), authority,
        })
        // Match the persisted fields from a publication accepted by an older relay.
        const legacyCaptureId = hash(JSON.stringify([
            hash(token), staged.baseRevision, staged.baseSha256, staged.head, staged.branchSha256,
        ]))
        const [, opSeq, snapshotSeq] = /^ops:(\d+)\+(\d+)$/.exec(merged.revision)!
        const legacyDb = new Database(db)
        try {
            legacyDb.run(`INSERT INTO page_native_branch_receipts
                (user_id, doc, page, capture_id, request_hash, op_seq, snapshot_seq, merged) VALUES (?,?,?,?,?,?,?,1)`,
                [user, DOC, PAGE, legacyCaptureId, staged.branchSha256, Number(opSeq), Number(snapshotSeq)])
        } finally { legacyDb.close() }
        const legacyManifest = join(capture, 'legacy.json')
        writeFileSync(legacyManifest, JSON.stringify(staged))
        const parsed = RmDocument.parse(merged.bytes)
        expect(parsed.layers().map(layer => layer.label)).toContain('Keep this relay layer')
        expect(parsed.blocks.filter(block => block.type === 'sceneLineItem' && block.deletedLength === 0)).toHaveLength(2)
        // Reconstruct the exact pre-append shape from the editor for the
        // physical Undo, then restart the relay on the same durable store.
        const undo = await fetch(pageUrl + '/rm', {
            method: 'PUT', headers: { 'x-device-token': token, 'x-base-revision': merged.revision },
            body: Buffer.from(current.serialize()),
        })
        expect(undo.status, await undo.clone().text()).toBe(200)
        relay.store.clearPageHistory(user, DOC, PAGE)
        expect(relay.store.getSnapshotBytes(user, DOC, PAGE, Number(baseRevision.split('+')[1]))).toBeNull()
        const undone = relay.store.reconstructDevicePage(user, DOC, PAGE)
        expect(RmDocument.parse(undone.bytes).blocks.filter(block =>
            block.type === 'sceneLineItem' && block.deletedLength === 0)).toHaveLength(1)
        const changes = relay.store.changesSince(user, 0)
        const usage = relay.store.usageBytes(user, 'created')
        relay.stop()
        relay = startCloud({ experimentalNativeBranch: true, port: 0, db })

        const submit = (headers: Record<string, string>, bytes = branch) => fetch(endpoint, {
            method: 'PUT', body: Buffer.from(bytes), headers: {
                'x-device-token': token, 'x-base-revision': baseRevision,
                'x-weft-native-base-sha256': hash(base), 'if-match': `"${head}"`,
                'x-weft-snapshot-authority': authority, ...headers,
            },
        })
        const sibling = relay.store.mintDeviceToken(user, 'synthetic sibling')
        expect((await submit({ 'x-device-token': sibling })).status).toBe(409)
        expect((await submit({ 'x-weft-native-base-sha256': hash(branch) })).status).toBe(409)
        expect((await submit({ 'x-base-revision': head })).status).toBe(409)
        expect((await submit({ 'if-match': `"${baseRevision}"` })).status).toBe(409)
        expect((await submit({}, base)).status).toBe(409)

        const inspection = new Database(db, { readonly: true })
        try {
            const snapshot = inspection.query<{ path: string }, [string, string, string]>(
                'SELECT path FROM page_snapshots WHERE user_id=? AND doc=? AND page=? ORDER BY seq DESC LIMIT 1',
            ).get(user, DOC, PAGE)!
            const file = join(db + '-files', 'snapshots', basename(snapshot.path))
            const checkpoint = readFileSync(file)
            const corrupted = Buffer.from(checkpoint)
            corrupted[corrupted.length - 1] ^= 1
            const receipts = () => inspection.query('SELECT * FROM page_native_branch_receipts').all()
            const stored = receipts()
            expect(stored).toHaveLength(2)
            for (const damage of [null, corrupted]) {
                try {
                    if (damage) writeFileSync(file, damage)
                    else rmSync(file)
                    const refused = await submit({})
                    expect(refused.status).toBe(503)
                    expect(await refused.json()).toEqual({
                        error: 'required checkpoint is unavailable; try again after it is restored',
                    })
                    expect(receipts()).toEqual(stored)
                } finally {
                    writeFileSync(file, checkpoint)
                }
            }
        } finally { inspection.close() }

        const retry = await run()
        expect(retry.exit, retry.err).toBe(0)
        expect(JSON.parse(retry.out)).toEqual(originalReceipt)
        const legacyRetry = await run(legacyManifest)
        expect(legacyRetry.exit, legacyRetry.err).toBe(0)
        expect(JSON.parse(legacyRetry.out)).toEqual({
            revision: merged.revision, merged: true, branchSha256: hash(branch),
        })
        const unrelatedLegacyRetry = await fetch(pageUrl + '/native-branch', {
            method: 'PUT', body: Buffer.from(branch), headers: {
                'x-device-token': sibling, 'x-base-revision': baseRevision,
                'x-weft-native-base-sha256': hash(base), 'if-match': `"${head}"`,
            },
        })
        expect(unrelatedLegacyRetry.status).toBe(422)
        expect(await unrelatedLegacyRetry.json()).toEqual({ error: 'native-authority-required' })
        expect(relay.store.reconstructDevicePage(user, DOC, PAGE)).toEqual(undone)
        expect(relay.store.changesSince(user, 0)).toEqual(changes)
        expect(relay.store.usageBytes(user, 'created')).toBe(usage)

        relay.store.setSyncExclusions(user, [DOC])
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('403') })
        relay.store.setSyncExclusions(user, [])
        const originalLink = relay.store.listDeviceTokens(user).find(link => link.token === token)!
        const arrived = Promise.withResolvers<void>()
        const authenticate = relay.store.userForDeviceToken.bind(relay.store)
        const observed = spyOn(relay.store, 'userForDeviceToken').mockImplementation(credential => {
            const owner = authenticate(credential)
            if (credential === token && owner === user) arrived.resolve()
            return owner
        })
        let stream!: ReadableStreamDefaultController<Uint8Array>
        const abort = new AbortController()
        const request = fetch(`http://127.0.0.1:${relay.port}/api/documents/${DOC}/pages/${PAGE}/native-branch-v2`, {
            method: 'PUT', signal: abort.signal,
            body: new ReadableStream<Uint8Array>({ start(controller) { stream = controller } }),
            headers: {
                'x-device-token': token, 'x-base-revision': baseRevision,
                'x-weft-native-base-sha256': hash(base), 'if-match': `"${head}"`,
                'x-weft-snapshot-authority': authority,
            },
        })
        try {
            stream.enqueue(branch.subarray(0, 1))
            await Promise.race([arrived.promise, request.then(() => { throw new Error('Request finished before the body') })])
            expect(relay.store.revokeDeviceToken(user, originalLink.id)).toBe(token)
            stream.enqueue(branch.subarray(1))
            stream.close()
            expect((await request).status).toBe(401)
        } finally {
            abort.abort()
            await request.catch(() => {})
            observed.mockRestore()
        }
        expect(await run()).toMatchObject({ exit: 1, err: expect.stringContaining('401') })
        expect(relay.store.reconstructDevicePage(user, DOC, PAGE)).toEqual(undone)
        expect(bytesEqual(readFileSync(liveFile), base)).toBe(true)
        expect(bytesEqual(readFileSync(join(capture, 'base.rm')), base)).toBe(true)
        expect(bytesEqual(readFileSync(join(capture, 'branch.rm')), branch)).toBe(true)
        expect(readFileSync(manifest, 'utf8')).toBe(data)
    } finally {
        proxy.stop(true)
        relay.stop()
        rmSync(root, { force: true, recursive: true })
    }
})

itDaemon('PDF revisions carry an editable native stroke through a tablet restart', async () => {
    const request = (path: string, init: RequestInit = {}) =>
        fetch(cloudUrl + path, { ...init, headers: auth })
    async function post(path: string, body: BodyInit) {
        const response = await request(path, { method: 'POST', body })
        if (!response.ok) throw Error(`HTTP ${response.status} ${await response.text()}`)
        return response.json()
    }
    type NativeCatalogue = {
        fileType: string
        cPages: { original: { value: number }; pages: { id: string; redir: { value: number } }[] }
    }
    async function tabletPages(id: string, source: Buffer, name: string, count: number) {
        const metadata = join(storeDir, id + '.metadata')
        await until(async () => existsSync(metadata) ? true : null)
        expect(JSON.parse(readFileSync(metadata, 'utf8')).visibleName).toBe(name)
        expect(readFileSync(join(storeDir, id + '.pdf'))).toEqual(source)
        const content: NativeCatalogue = JSON.parse(readFileSync(join(storeDir, id + '.content'), 'utf8'))
        expect(content.fileType).toBe('pdf')
        expect(content.cPages.original.value).toBe(count)
        expect(content.cPages.pages.map(p => p.redir.value)).toEqual(Array.from({ length: count }, (_, i) => i))
        const pages = content.cPages.pages.map(p => ({
            local: join(storeDir, id, p.id + '.rm'),
            remote: `/api/documents/${id}/pages/${p.id}/rm`,
        }))
        await until(async () => pages.every(p => existsSync(p.local)) ? true : null)
        return pages
    }
    async function relayHasPage(endpoint: string, bytes: Uint8Array) {
        await until(async () => {
            const response = await request(endpoint)
            return response.ok && bytesEqual(new Uint8Array(await response.arrayBuffer()), bytes) ? true : null
        })
    }

    const source = colorPagesPdf(['1 0 0', '0 0 1'])
    const revised = colorPagesPdf(['0 0 1', '0 1 0', '1 0 0'])
    const { id } = await post('/api/documents/import?format=pdf&name=First', source)
    const first = await tabletPages(id, source, 'First', 2)
    const note = RmDocument.parse(readFileSync(first[0]!.local))
    const sample = RmDocument.parse(pageWith([[12, 30, 76, 98]])).blocks
        .find(block => block.type === 'sceneLineItem')!
    if (!sample.line) throw Error('Missing sample stroke')
    const added = note.appendLine(sample.line, { authorUuid: crypto.randomUUID() })
    const annotated = note.serialize()
    writeFileSync(first[0]!.local, annotated)
    await restartDaemon()
    await relayHasPage(first[0]!.remote, annotated)

    const endpoint = `/api/documents/${id}/revision`
    const preview = await post(endpoint + '/preview', revised)
    expect(preview.matches).toEqual([2, 0])
    const body = new FormData()
    body.set('pdf', new Blob([revised]), 'Second.pdf')
    body.set('choices', JSON.stringify(preview.matches))
    const result = await post(endpoint + '?name=Second&token=' + preview.token, body)
    expect(result.id).not.toBe(id)
    const second = await tabletPages(result.id, revised, 'Second', 3)
    expect(readFileSync(second[2]!.local)).toEqual(Buffer.from(annotated))
    for (const blank of second.slice(0, 2)) {
        expect(RmDocument.parse(readFileSync(blank.local)).findLineItem(added.itemId)).toBeNull()
    }

    // Erase the carried line by its original CRDT identity, as xochitl would.
    const edited = RmDocument.parse(readFileSync(second[2]!.local))
    expect(edited.findLineItem(added.itemId)?.line?.points).toEqual(sample.line.points)
    expect(edited.tombstone(added.itemId)).toBe(true)
    const erased = edited.serialize()
    writeFileSync(second[2]!.local, erased)
    await restartDaemon()
    await relayHasPage(second[2]!.remote, erased)
    await relayHasPage(first[0]!.remote, annotated)
    expect(readFileSync(first[0]!.local)).toEqual(Buffer.from(annotated))
    expect(readFileSync(join(storeDir, id + '.pdf'))).toEqual(source)
}, 90_000)

itDaemon('Free window keeps 51-day tablet documents local and fetches their actual bytes under the same IDs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-daemon-sync-window-'))
    const primary = join(root, 'primary')
    mkdirSync(primary)
    const relayPath = join(primary, 'relay.db')
    const previousEnv = new Map([
        'WEFT_FREE_SYNC_WINDOW_ACCOUNTS', 'WEFT_RETENTION_RESTORES', 'WEFT_RETENTION_CAPSULE_DIR',
    ].map(key => [key, process.env[key]] as const))
    const free = 'daemon-window-enrolled'
    const beta = 'daemon-window-beta'
    const olderClient = 'daemon-window-older-client'
    let relay: CloudServer | undefined
    const children: Subprocess[] = []
    const logs: Promise<string>[] = []
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const assetName = 'cc1e0001-0000-4000-a000-0000000000cc.png'
    const photo = readFileSync(join(ROOT, 'fixtures/test-photo.png'))
    const pdf = colorPagesPdf(['1 0 0'])
    const fixture = (title: string, days: number, kind: 'notebook' | 'pdf', x: number) => ({
        id: crypto.randomUUID(), page: crypto.randomUUID(), title, days, kind,
        ink: pageWith([[x, 300, 300, 900]]),
    })
    const recent = fixture('49-day notes', 49, 'notebook', -800)
    const notebook = fixture('51-day notes', 51, 'notebook', -799)
    const background = fixture('51-day PDF', 51, 'pdf', -798)
    const tabletOpened = fixture('51-day notes opened on the tablet', 51, 'notebook', -797)
    const docs = [recent, notebook, background, tabletOpened]
    const tokenFor = (user: string) => ({ authorization: `Bearer dev:${user}` })
    let url = ''

    async function windowFor(user: string) {
        const response = await fetch(url + '/api/sync-window', { headers: tokenFor(user) })
        expect(response.status).toBe(200)
        return response.json() as Promise<{ enabled: boolean; documents: Record<string, string> }>
    }

    const content = (user: string, doc: string, path: string) =>
        fetch(`${url}/api/documents/${doc}/${path}`, { headers: tokenFor(user) })

    async function assertBytes(user: string, doc: (typeof docs)[number], tablet: string) {
        const ink = await content(user, doc.id, `pages/${doc.page}/rm`)
        expect(ink.status).toBe(200)
        const native = new Uint8Array(await ink.arrayBuffer())
        const onTablet = readFileSync(join(tablet, doc.id, `${doc.page}.rm`))
        // The relay can canonicalize a native serialization. The daemon must
        // have the exact canonical bytes by the time it completes its receipt.
        expect(bytesEqual(native, onTablet)).toBe(true)
        expect(RmDocument.parse(native).blocks.filter(block =>
            block.type === 'sceneLineItem' && block.deletedLength === 0)).toHaveLength(1)
        const asset = await content(user, doc.id, `pages/${doc.page}/assets/${assetName}`)
        expect(asset.status).toBe(200)
        expect(bytesEqual(new Uint8Array(await asset.arrayBuffer()), photo)).toBe(true)
        if (doc.kind === 'pdf') {
            const source = await content(user, doc.id, 'file')
            expect(source.status).toBe(200)
            expect(bytesEqual(new Uint8Array(await source.arrayBuffer()), pdf)).toBe(true)
        }
    }

    async function startTablet(user: string) {
        const dir = join(root, user)
        const tablet = join(dir, 'xochitl')
        for (const doc of docs) {
            const at = now - doc.days * day
            mkdirSync(join(tablet, doc.id, doc.page), { recursive: true })
            writeFileSync(join(tablet, `${doc.id}.metadata`), JSON.stringify({
                type: 'DocumentType', visibleName: doc.title, parent: '', lastModified: String(at),
                createdTime: String(at), lastOpened: String(at), deleted: false,
            }))
            writeFileSync(join(tablet, `${doc.id}.content`), JSON.stringify({
                fileType: doc.kind === 'pdf' ? 'pdf' : '', formatVersion: 2,
                cPages: { pages: [{ id: doc.page, idx: { value: 'a0' }, redir: { value: 0 } }] },
            }))
            writeFileSync(join(tablet, doc.id, `${doc.page}.rm`), doc.ink)
            writeFileSync(join(tablet, doc.id, doc.page, assetName), photo)
            if (doc.kind === 'pdf') writeFileSync(join(tablet, `${doc.id}.pdf`), pdf)
        }
        const pair = await fetch(url + '/api/pair', { headers: tokenFor(user), method: 'POST', body: '{}' })
        expect(pair.status).toBe(200)
        const { token } = await pair.json() as { token: string }
        writeFileSync(join(dir, 'cloud.json'), JSON.stringify({ url, token }))
        const child = spawn([
            DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', tablet,
            '--templates-dir', join(dir, 'templates'), '--cloud-config', join(dir, 'cloud.json'),
        ], { env: { ...process.env, CLOUD_PULL_SECS: '1' }, stderr: 'pipe', stdout: 'ignore' })
        children.push(child)
        logs.push(new Response(child.stderr as ReadableStream<Uint8Array>).text())
        return tablet
    }

    try {
        process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = [free, olderClient].join(',')
        process.env.WEFT_RETENTION_RESTORES = '[]'
        process.env.WEFT_RETENTION_CAPSULE_DIR = join(root, 'retention-capsules')
        mkdirSync(process.env.WEFT_RETENTION_CAPSULE_DIR)
        relay = startCloud({ port: 0, db: relayPath })
        url = `http://127.0.0.1:${relay.port}`
        const freeTablet = await startTablet(free)
        const betaTablet = await startTablet(beta)
        const olderPair = await fetch(url + '/api/pair', {
            headers: tokenFor(olderClient), method: 'POST', body: '{}',
        })
        const { token: olderToken } = await olderPair.json() as { token: string }
        const olderInventory = await fetch(url + '/api/documents', {
            method: 'PUT',
            headers: { 'content-type': 'application/json', 'x-device-token': olderToken },
            body: JSON.stringify({ documents: [{
                id: notebook.id, name: notebook.title, type: 'notebook', pages: [{ id: notebook.page }],
                lastOpened: now - notebook.days * day, lastModified: now - notebook.days * day,
            }] }),
        })
        expect(olderInventory.status).toBe(200)
        expect((await windowFor(olderClient)).documents).toEqual({})
        await until(async () => {
            const state = await windowFor(free)
            return relay?.store.retentionState(free, recent.id) === 'ready' &&
                state.documents[notebook.id] === 'on-tablet' && state.documents[background.id] === 'on-tablet' ? true : null
        })
        const catalogue = await fetch(url + '/api/documents', { headers: tokenFor(free) })
        const { documents } = await catalogue.json() as { documents: { id: string; deleted?: boolean }[] }
        expect(documents.filter(doc => !doc.deleted).map(doc => doc.id).sort()).toEqual(docs.map(doc => doc.id).sort())
        await assertBytes(free, recent, freeTablet)

        for (const doc of [notebook, background, tabletOpened]) {
            const held = await content(free, doc.id, `pages/${doc.page}/rm`)
            expect(held.status).toBe(409)
            expect(relay.store.getPage(free, doc.id, doc.page)).toBeNull()
            expect(relay.store.getFileRef(free, doc.id)).toBeNull()
            expect(bytesEqual(readFileSync(join(freeTablet, doc.id, `${doc.page}.rm`)), doc.ink)).toBe(true)
        }
        expect((await content(free, background.id, 'file')).status).toBe(409)
        expect(await windowFor(beta)).toMatchObject({ enabled: false, documents: {} })
        await until(async () => docs.every(doc => relay?.store.getPage(beta, doc.id, doc.page)) &&
            relay?.store.getFileRef(beta, background.id) ? true : null)
        await until(async () => docs.every(doc => relay?.store.getAsset(beta, doc.id, doc.page, assetName)) ? true : null)
        await assertBytes(beta, background, betaTablet)

        // Model xochitl's native metadata write while the tablet daemon is
        // connected. The input is local to the tablet, not a relay/API open.
        const openedOnTabletAt = Date.now()
        const tabletMetadata = join(freeTablet, `${tabletOpened.id}.metadata`)
        writeFileSync(tabletMetadata, JSON.stringify({
            ...JSON.parse(readFileSync(tabletMetadata, 'utf8')),
            lastOpened: String(openedOnTabletAt),
        }))
        await until(async () => relay?.store.retentionState(free, tabletOpened.id) === 'ready' ? true : null)
        await assertBytes(free, tabletOpened, freeTablet)
        const receipts = new Database(relayPath, { readonly: true })
        try {
            const receipt = receipts.query<{ observed_open: number; last_opened: number }, [string, string]>(
                'SELECT observed_open, last_opened FROM document_retention WHERE user_id=? AND doc=?',
            ).get(free, tabletOpened.id)
            expect(receipt?.observed_open).toBe(openedOnTabletAt)
            expect(receipt!.last_opened).toBeGreaterThanOrEqual(openedOnTabletAt)
        } finally {
            receipts.close()
        }

        for (const doc of [notebook, background]) {
            const fetched = await fetch(`${url}/api/documents/${doc.id}/fetch`, {
                method: 'POST', headers: tokenFor(free),
            })
            expect(fetched.status).toBe(202)
            expect((await fetched.json() as { availability: string }).availability).toBe('fetching')
            await until(async () => relay?.store.retentionState(free, doc.id) === 'ready' ? true : null)
            await assertBytes(free, doc, freeTablet)
        }

        const backup = relay.store.backup(join(root, 'backups'))
        const restored = join(root, 'restored.db')
        cpSync(join(backup, 'weft.db'), restored)
        cpSync(join(backup, 'files'), restored + '-files', { recursive: true })
        const port = relay.port
        relay.stop()
        const database = new Database(relayPath)
        try {
            // Simulate elapsed time since verified sync without changing
            // document metadata or touching the media/archive payload.
            const age = database.query('UPDATE document_retention SET last_opened=?, verified_at=0 WHERE user_id=? AND doc=?')
            expect(age.run(now - 49 * day, free, recent.id).changes).toBe(1)
            expect(age.run(now - 51 * day, free, background.id).changes).toBe(1)
        } finally {
            database.close()
        }
        process.env.WEFT_RETENTION_RESTORES = JSON.stringify([restored])
        relay = startCloud({ port, db: relayPath })
        await until(async () => (await windowFor(free)).documents[background.id] === 'on-tablet' ? true : null)
        expect(relay.store.retentionState(free, recent.id)).toBe('ready')
        expect(relay.store.getPage(free, background.id, background.page)).toBeNull()
        expect(relay.store.getAsset(free, background.id, background.page, assetName)).toBeNull()
        expect(relay.store.getFileRef(free, background.id)).toBeNull()
        expect(bytesEqual(readFileSync(join(freeTablet, `${background.id}.pdf`)), pdf)).toBe(true)
        await assertBytes(free, recent, freeTablet)
        const revived = await fetch(`${url}/api/documents/${background.id}/fetch`, {
            method: 'POST', headers: tokenFor(free),
        })
        expect(revived.status).toBe(202)
        await until(async () => relay?.store.retentionState(free, background.id) === 'ready' ? true : null)
        await assertBytes(free, background, freeTablet)

        // Test a source already in the catalogue, so it relies on the normal
        // source scheduler instead of the special first-fetch retry.
        const hotDoc = crypto.randomUUID()
        const hotPage = crypto.randomUUID()
        const opened = Date.now()
        const hotMetadata = { id: hotDoc, name: 'Replacement PDF', type: 'pdf', parent: '',
            lastOpened: opened, lastModified: opened, pages: [{ id: hotPage }] }
        const previous = JSON.parse(relay.store.getDocuments(free)) as { documents: unknown[] }
        relay.store.putDocuments(free, JSON.stringify({ documents: [...previous.documents, hotMetadata] }))
        const pressureBackup = relay.store.backup(join(root, 'pressure-backup'))
        const pressureRestore = join(root, 'pressure-restored.db')
        cpSync(join(pressureBackup, 'weft.db'), pressureRestore)
        cpSync(join(pressureBackup, 'files'), pressureRestore + '-files', { recursive: true })
        relay.stop()
        const pressureDb = new Database(relayPath)
        try {
            pressureDb.query('UPDATE document_retention SET last_opened=?, verified_at=0 WHERE user_id=? AND doc=?')
                .run(now - 45 * day, free, background.id)
        } finally {
            pressureDb.close()
        }
        process.env.WEFT_RETENTION_RESTORES = JSON.stringify([pressureRestore])
        relay = startCloud({ port, db: relayPath })
        relay.store.setUserQuota(free, 'sources', pdf.length)
        writeFileSync(join(freeTablet, `${hotDoc}.metadata`), JSON.stringify({
            type: 'DocumentType', visibleName: hotMetadata.name, parent: '',
            lastOpened: String(opened), lastModified: String(opened),
        }))
        writeFileSync(join(freeTablet, `${hotDoc}.content`), JSON.stringify({
            fileType: 'pdf', formatVersion: 2, cPages: { pages: [{ id: hotPage, redir: { value: 0 } }] },
        }))
        writeFileSync(join(freeTablet, `${hotDoc}.pdf`), pdf)
        const { token: freeToken } = JSON.parse(readFileSync(join(root, free, 'cloud.json'), 'utf8')) as { token: string }
        const paused = await fetch(`${url}/api/documents/${hotDoc}/file`, {
            method: 'PUT', headers: { 'x-device-token': freeToken, 'content-type': 'application/pdf' }, body: pdf,
        })
        expect(paused.status).toBe(507)
        expect(relay.store.getFileRef(free, background.id)).not.toBeNull()
        // The daemon's full sweep is every 40 seconds here. The relay's
        // verification request must unblock this already-paused source first.
        await until(async () => relay?.store.getFileRef(free, hotDoc) ? true : null, 8_000)
        expect(relay.store.getFileRef(free, background.id)).toBeNull()
        expect(relay.store.retentionState(free, background.id)).toBe('ready')
        expect((await content(free, background.id, `pages/${background.page}/rm`)).status).toBe(200)
        expect((await content(free, background.id, `pages/${background.page}/assets/${assetName}`)).status).toBe(200)
        expect(bytesEqual(readFileSync(join(freeTablet, `${background.id}.pdf`)), pdf)).toBe(true)
        expect(bytesEqual(new Uint8Array(await (await content(free, hotDoc, 'file')).arrayBuffer()), pdf)).toBe(true)

        const pagePath = `pages/${background.page}`
        const native = new Uint8Array(await (await content(free, background.id, pagePath + '/rm')).arrayBuffer())
        const overlay: OverlayDocument = { shapes: [{
            shapeId: 'shape:edited-without-source', kind: 'geo', x: 10, y: 20, rotation: 0,
            props: { geo: 'rectangle' }, rendered: [], renderRevision: '', state: 'live',
            version: { actor: 'f73f497f-0000-4000-a000-000000000000', ts: 1 },
        }] }
        // The document stays writable even while its original PDF is absent.
        const saved = await fetch(`${url}/api/documents/${background.id}/${pagePath}/snapshot`, {
            method: 'PUT', headers: tokenFor(free), body: Buffer.from(encodeSnapshot(native, overlay)),
        })
        expect(saved.status, await saved.clone().text()).toBe(200)
        const overlayBefore = await (await content(free, background.id, pagePath + '/overlay')).json() as OverlayDocument
        expect(overlayBefore.shapes.map(shape => shape.shapeId)).toContain('shape:edited-without-source')
        const historyBefore = relay.store.documentHistoryDigest(free, background.id)
        relay.store.setUserQuota(free, 'sources', 2 * pdf.length)

        const sourceRequest = await fetch(`${url}/api/documents/${background.id}/fetch`, {
            method: 'POST', headers: tokenFor(free),
        })
        expect(sourceRequest.status).toBe(202)
        expect(await sourceRequest.json()).toMatchObject({ availability: 'ready', source: 'requested' })
        expect((await content(free, background.id, pagePath + '/rm')).status).toBe(200)
        await until(async () => relay?.store.getFileRef(free, background.id) ? true : null, 8_000)
        const restoredSource = await content(free, background.id, 'file')
        expect(restoredSource.status).toBe(200)
        expect(bytesEqual(new Uint8Array(await restoredSource.arrayBuffer()), pdf)).toBe(true)
        expect(await (await content(free, background.id, pagePath + '/overlay')).json()).toEqual(overlayBefore)
        expect(relay.store.documentHistoryDigest(free, background.id)).toBe(historyBefore)
        expect(relay.store.retentionState(free, background.id)).toBe('ready')
    } catch (error) {
        for (const child of children) child.kill()
        const output = await Promise.all(logs)
        throw new Error(`${String(error)}\n${output.join('\n')}`, { cause: error })
    } finally {
        for (const child of children) child.kill()
        await Promise.all(children.map(child => child.exited))
        relay?.stop()
        rmSync(root, { recursive: true, force: true })
        for (const [key, value] of previousEnv) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
}, 60_000)
