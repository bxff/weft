import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRootText, insertText, linearizeRootText, RmDocument } from '../packages/rm-format/src'
import { encodeSnapshot } from '../packages/sync-engine/src/snapshot'

const OLD = resolve(process.env.WEFT_ROLLOUT_OLD_BUILD ?? '__missing_old_build__')
const NEW = resolve(process.env.WEFT_ROLLOUT_NEW_BUILD ?? 'apps/web/build')

if (!process.env.WEFT_ROLLOUT_OLD_BUILD) throw new Error('Set WEFT_ROLLOUT_OLD_BUILD to a compiled pre-guard release')
test.skip(({ browserName }) => browserName !== 'chromium', 'Uses CDP for a per-tab disconnect')
const auth = { authorization: 'Bearer dev:rollout-e2e' }
const doc = '11111111-1111-4111-a111-111111111111'
const baseText = 'Initial line'
const host = '127.0.0.1'
let origin: string
const blurb = (p: Page) => p.locator('.tl-shape[data-shape-type="device-text"]')
const sync = (p: Page) => p.getByTestId('sync-status')
const version = (dir: string) => JSON.parse(readFileSync(join(dir, '_app/version.json'), 'utf8')).version as string
const appEntry = (dir: string) => readFileSync(join(dir, 'app/shell/shell.html'), 'utf8').match(/\/_app\/immutable\/entry\/app\.[\w-]+\.js/)![0]
let relayOrigin: string
const relay = async (path: string, options: RequestInit = {}) =>
    fetch(relayOrigin + path, { ...options, headers: { ...auth, ...options.headers } })
// A separate frontend origin with the Pages routes used in hosted-editor-shell.spec:
// network index.html for app deep links and a clean URL for the cached shell.
function pagesServer(served: string): Promise<Server> {
    const server = createServer((req, res) => {
        let file = new URL(req.url!, 'http://local.invalid').pathname
        if (file === '/app/shell/shell.html') {
            res.writeHead(308, { Location: '/app/shell/shell' }).end()
            return
        }
        if (file === '/app/shell/shell') file += '.html'
        if (file === '/' || /^\/app\/[a-z0-9_-]+\/[a-z0-9_-]+\/?$/i.test(file)) file = '/index.html'
        try {
            const body = readFileSync(join(served, file))
            const extension = file.split('.').at(-1)
            const contentTypes: Record<string, string> = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript',
                css: 'text/css', json: 'application/json', ttf: 'font/ttf', woff2: 'font/woff2',
                svg: 'image/svg+xml', png: 'image/png' }
            res.writeHead(200, { 'Content-Type': contentTypes[extension!] ?? 'application/octet-stream' }).end(body)
        } catch { res.writeHead(404).end() }
    })
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, host, () => resolve(server))
    })
}

function waitForRelay(child: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
        let output = ''
        child.once('error', reject)
        child.once('exit', code => reject(new Error(`Synthetic relay stopped early (${code}): ${output}`)))
        child.stdout!.on('data', data => {
            output += data
            const port = output.match(/weft-cloud listening on :(\d+)/)?.[1]
            if (port) resolve(`http://${host}:${port}`)
        })
    })
}

const tab = async (p: Page) => p.evaluate(async () => {
    const session = (window as any).__weftController?.session
    const reg = await navigator.serviceWorker.getRegistration()
    return {
        navigation: performance.timeOrigin,
        online: navigator.onLine,
        guarded: session?.opts.guardedSaves === true,
        entry: performance.getEntriesByType('resource').map(r => new URL(r.name).pathname)
            .find(path => /^\/_app\/immutable\/entry\/app\./.test(path)),
        controller: navigator.serviceWorker.controller?.state ?? null,
        waiting: reg?.waiting?.state ?? null,
        caches: await caches.keys(),
    }
})
const pending = (p: Page) => p.evaluate(async () => {
    const s = (window as any).__weftController.session
    const raw = await s.storage.get(s.pendingKey())
    return { count: s.pendingCount, raw: raw ? new TextDecoder().decode(raw) : null }
})
const cachedBase = async (p: Page) => {
    const bytes = await p.evaluate(async () => {
        const s = (window as any).__weftController.session
        return Array.from(await s.storage.get(s.key('base')) as Uint8Array)
    })
    const rm = RmDocument.parse(Uint8Array.from(bytes))
    return { bytes, text: linearizeRootText(rm.tree().rootText!).map(p => p.spans.map(s => s.text).join('')).join('\n') }
}
const holdLegacyCheckpoint = (p: Page, suffix: string) => p.evaluate(suffix => {
    const w = window as any
    const s = w.__weftController.session
    const storage = s.storage
    const original = storage.setPair.bind(storage)
    const gate = new Promise<void>(resolve => { w.rolloutReleaseBase = resolve })
    w.rolloutBaseHeld = false
    storage.setPair = async (...args: any[]) => {
        if (args[0][0] === s.key('base') && new TextDecoder().decode(args[0][1]).includes(suffix)) {
            w.rolloutBaseHeld = true
            await gate
        }
        return original(...args)
    }
}, suffix)
const edit = async (p: Page, text: string, start = baseText) => {
    await p.getByTestId('tools.device-text').click()
    await expect(blurb(p).locator('.ProseMirror')).toBeFocused()
    await p.evaluate(() => (window as any).__weftEditor.getRichTextEditor().commands.focus('end'))
    await p.keyboard.type(text)
    await p.keyboard.press('Escape')
    await expect(blurb(p)).toHaveText(start + text)
}
const pageLog = (p: Page) => {
    const entries: { route: string, method: string, receipt: string | undefined, status: number }[] = []
    p.on('response', r => {
        const req = r.request()
        const path = new URL(r.url()).pathname
        if (path.includes('/api/documents/') && req.method() !== 'GET')
            entries.push({ route: path.split('/').at(-1)!, method: req.method(), receipt: req.headers()['x-snapshot-publication-id'], status: r.status() })
    })
    return entries
}
const localMode = async (context: BrowserContext) => {
    await context.addInitScript(relay => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-dev-user', 'rollout-e2e')
        localStorage.setItem('weft-clerk-pk', '')
    }, relayOrigin)
}
const native = async (sheet: string) => {
    const r = await relay(`/api/documents/${doc}/pages/${sheet}/rm`)
    expect(r.status).toBe(200)
    const bytes = Buffer.from(await r.arrayBuffer())
    const raw = RmDocument.parse(bytes)
    return { bytes: bytes.toString('base64'), text: linearizeRootText(raw.tree().rootText!).map(p => p.spans.map(s => s.text).join('')).join('\n') }
}
const setup = async (sheets: string[]) => {
    const p = await relay('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"label":"Synthetic rollout"}' })
    expect(p.ok).toBe(true)
    const { token } = await p.json()
    expect((await relay('/api/documents', { method: 'PUT', headers: { 'x-device-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ documents: [{ id: doc, name: 'Synthetic rollout', parent: '', type: 'notebook', pages: sheets.map(id => ({ id })) }] }),
    })).status).toBe(200)
    for (const sheet of sheets) {
        const author = crypto.randomUUID()
        const rm = RmDocument.empty(author)
        createRootText(rm)
        insertText(rm, null, baseText, { authorUuid: author })
        expect((await relay(`/api/documents/${doc}/pages/${sheet}/snapshot`, {
            method: 'PUT', body: encodeSnapshot(rm.serialize(), { shapes: [] }),
        })).status).toBe(200)
    }
}

async function mixedPage(old: Page, guarded: Page, sheet: string, delayed: 'old' | 'guarded') {
    const api = `/api/documents/${doc}/pages/${sheet}`
    const start = (await native(sheet)).text
    await guarded.goto(origin + `/app/${doc}/${sheet}`)
    await expect(sync(guarded)).toHaveText('synced')
    expect((await tab(old)).guarded).toBe(false)
    expect((await tab(guarded)).guarded).toBe(true)
    const oldText = ' [legacy edit]', guardedText = ' [guarded edit]'
    let first = false, release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const legacy = pageLog(old), writes: { status: number; id: string }[] = []
    await old.route(`**${api}/snapshot`, async route => {
        if (route.request().method() !== 'PUT') return route.fallback()
        if (delayed === 'old') {
            first = true
            await held
        }
        await route.continue()
    })
    await guarded.route(`**${api}/snapshot-batch`, async route => {
        if (delayed === 'guarded' && !first) {
            first = true
            await held
        }
        const response = await route.fetch()
        writes.push({ status: response.status(), id: route.request().headers()['x-snapshot-publication-id']! })
        if (response.status() === 409) expect(await response.json()).toMatchObject({ reason: 'snapshot-base' })
        await route.fulfill({ response })
    })
    try {
        if (delayed === 'old') {
            await edit(old, oldText, start)
            await expect.poll(() => first).toBe(true)
            await edit(guarded, guardedText, start)
            await expect.poll(() => writes.map(write => write.status)).toEqual([200])
            expect((await native(sheet)).text).toBe(start + guardedText)
        } else {
            await edit(guarded, guardedText, start)
            await expect.poll(() => first).toBe(true)
            await edit(old, oldText, start)
            await expect.poll(() => legacy.map(write => write.status)).toEqual([200])
            expect((await native(sheet)).text).toBe(start + oldText)
        }
        release()
        await expect.poll(() => legacy.map(write => write.status)).toEqual([200])
        await expect.poll(() => writes.map(write => write.status)).toEqual(delayed === 'old' ? [200] : [409, 200])
        await expect(sync(old)).toHaveText('synced', { timeout: 20_000 })
        await expect(sync(guarded)).toHaveText('synced', { timeout: 20_000 })
        const merged = (await native(sheet)).text
        expect(merged.startsWith(start)).toBe(true)
        expect(merged.split(oldText)).toHaveLength(2)
        expect(merged.split(guardedText)).toHaveLength(2)
        expect(merged.length).toBe(start.length + oldText.length + guardedText.length)
        await expect(blurb(old)).toHaveText(merged)
        await expect(blurb(guarded)).toHaveText(merged)
        expect(legacy).toEqual([{ route: 'snapshot', method: 'PUT', receipt: undefined, status: 200 }])
        expect(writes.every(write => typeof write.id === 'string')).toBe(true)
        expect(new Set(writes.map(write => write.id)).size).toBe(writes.length)
        for (const p of [old, guarded]) expect(await pending(p)).toEqual({ count: 0, raw: null })
        console.log(`Same page, delayed ${delayed}: both inserts once, response order ${writes.map(write => write.status)}`)
    } finally { release() }
}

for (const [host, legacy] of [
    ['relay', 'permitted'], ['pages', 'permitted'], ['pages', 'refused'],
] as const) {
    test(`production shell cutover with ${host} and legacy writer ${legacy}`, async ({ browser }) => {
        const dir = mkdtempSync(join(tmpdir(), 'weft-rollout-fixture-'))
        const served = join(dir, 'web')
        symlinkSync(OLD, served)
        let cloud: ChildProcess | undefined
        let context: BrowserContext | undefined, clean: BrowserContext | undefined
        let front: Server | undefined
        let releasePull = () => {}
        try {
            cloud = spawn(process.env.BUN_BIN ?? 'bun', ['apps/cloud/src/server.ts', '--port', '0', '--db', ':memory:', '--static-dir', served],
                { stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: process.env.PATH,
                    HOST: '127.0.0.1', CLOUD_DEV_USER: '1', WEFT_ENABLE_GUARDED_SAVES: '1' } })
            relayOrigin = await waitForRelay(cloud)
            if (host === 'pages') front = await pagesServer(served)
            origin = front ? `http://127.0.0.1:${(front.address() as AddressInfo).port}` : relayOrigin
            expect(await (await relay('/api/health')).json()).toMatchObject({ guardedSaveEpoch: expect.any(String) })
            const [onlineId, offlineId, newId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
            await setup([onlineId, offlineId, newId])
            const otherAccount = await relay(`/api/documents/${doc}/pages/${newId}/snapshot`, {
                headers: { authorization: 'Bearer dev:unlisted-rollout-control' },
            })
            // The current flag is global even when our fixture exercises just one writer.
            expect(otherAccount.headers.get('x-weft-guarded-save')).toBe('1')
            const beforeOnline = await native(onlineId)
            const beforeOffline = await native(offlineId)
            const open = (p: Page, id: string) => p.goto(origin + `/app/${doc}/${id}`)
            context = await browser.newContext({ serviceWorkers: 'allow' })
            await localMode(context)
            const oldOnline = await context.newPage()
            const oldOffline = await context.newPage()
            await open(oldOnline, onlineId)
            await expect(sync(oldOnline)).toHaveText('synced')
            await expect.poll(async () => (await tab(oldOnline)).controller).toBe('activated')
            await open(oldOffline, offlineId)
            await expect(sync(oldOffline)).toHaveText('synced')
            await expect.poll(async () => (await tab(oldOffline)).controller).toBe('activated')
            const oldEntry = appEntry(OLD), newEntry = appEntry(NEW)
            expect(newEntry).not.toBe(oldEntry)
            const oldCache = `weft-shell:${origin}/:${version(OLD)}`, newCache = `weft-shell:${origin}/:${version(NEW)}`
            const startOnline = await tab(oldOnline), startOffline = await tab(oldOffline)
            expect(startOnline).toMatchObject({ entry: oldEntry, guarded: false, online: true, caches: [oldCache] })
            expect(startOffline).toMatchObject({ entry: oldEntry, guarded: false, online: true, caches: [oldCache] })
            const onlineWire = pageLog(oldOnline), offlineWire = pageLog(oldOffline)
            const cdp = await context.newCDPSession(oldOffline)
            await cdp.send('Network.enable')
            const simulate = (offline: boolean) => cdp.send('Network.emulateNetworkConditions', {
                offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
            })
            await simulate(true)
            await expect.poll(async () => (await tab(oldOffline)).online).toBe(false)
            expect((await tab(oldOnline)).online).toBe(true)
            // A real per-target disconnect; the same context's other tab is online.
            expect(await oldOffline.evaluate(url => fetch(url).then(() => true, () => false), relayOrigin + '/api/health')).toBe(false)
            expect(await oldOnline.evaluate(url => fetch(url).then(r => r.ok), relayOrigin + '/api/health')).toBe(true)
            let pullHeld = false
            const holdPull = new Promise<void>(resolve => { releasePull = resolve })
            await oldOnline.route(`**/api/documents/${doc}/pages/${onlineId}/snapshot`, async route => {
                if (route.request().method() === 'GET' && !pullHeld) {
                    pullHeld = true
                    await holdPull
                }
                await route.continue()
            })
            if (legacy === 'refused') for (const [page, id] of [[oldOnline, onlineId], [oldOffline, offlineId]] as const) {
                await page.route(`**/api/documents/${doc}/pages/${id}/snapshot`, async route => {
                    if (route.request().method() === 'PUT') return route.fulfill({ status: 409, json: { reason: 'synthetic strict cutover' } })
                    return route.fallback()
                })
            }
            const onlineEdit = ' plus online draft', offlineEdit = ' plus offline draft'
            await edit(oldOnline, onlineEdit)
            await edit(oldOffline, offlineEdit)
            await expect.poll(() => pullHeld).toBe(true)
            await expect.poll(async () => (await pending(oldOnline)).raw).toContain(onlineEdit)
            await expect.poll(async () => (await pending(oldOffline)).raw).toContain(offlineEdit)
            const localOnline = await pending(oldOnline), localOffline = await pending(oldOffline)
            const cacheOnline = await cachedBase(oldOnline), cacheOffline = await cachedBase(oldOffline)
            expect(cacheOnline.text).toBe(baseText)
            expect(cacheOffline.text).toBe(baseText)
            expect(await native(onlineId)).toEqual(beforeOnline)
            expect(await native(offlineId)).toEqual(beforeOffline)

            symlinkSync(NEW, served + '-new')
            renameSync(served + '-new', served)
            // A normal update check; no skip waiting, reload, or cache deletion.
            await oldOnline.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.update())
            await expect.poll(async () => (await tab(oldOnline)).waiting).toBe('installed')
            expect((await tab(oldOnline)).caches.sort()).toEqual([oldCache, newCache].sort())
            const sameProfile = await context.newPage()
            await open(sameProfile, newId)
            await expect(sync(sameProfile)).toHaveText('synced')
            const sameProfileVersion = await tab(sameProfile)
            expect(sameProfileVersion).toMatchObject(host === 'relay'
                ? { entry: oldEntry, guarded: false, controller: 'activated', waiting: 'installed' }
                : { entry: newEntry, guarded: true, controller: 'activated', waiting: 'installed' })
            let newTab = sameProfile
            if (host === 'relay') {
                // No clearing, reload, or worker activation in the old profile.
                // An independent clean profile checks what's actually served.
                clean = await browser.newContext({ serviceWorkers: 'allow' })
                await localMode(clean)
                newTab = await clean.newPage()
                await open(newTab, newId)
                await expect(sync(newTab)).toHaveText('synced')
                expect(await tab(newTab)).toMatchObject({ entry: newEntry, guarded: true })
            }
            const newWire = pageLog(newTab)
            expect(await tab(oldOnline)).toMatchObject({ entry: oldEntry, guarded: false, navigation: startOnline.navigation })
            expect(await tab(oldOffline)).toMatchObject({ entry: oldEntry, guarded: false, navigation: startOffline.navigation, online: false })
            expect(await pending(oldOnline)).toEqual(localOnline)
            expect(await pending(oldOffline)).toEqual(localOffline)
            await edit(newTab, ' plus guarded draft')
            await expect(sync(newTab)).toHaveText('synced')
            expect(newWire).toEqual([{ route: 'snapshot-batch', method: 'POST', receipt: expect.any(String), status: 200 }])
            expect((await native(newId)).text).toBe(baseText + ' plus guarded draft')
            if (legacy === 'refused') {
                await holdLegacyCheckpoint(oldOnline, onlineEdit)
                await holdLegacyCheckpoint(oldOffline, offlineEdit)
            }
            releasePull()
            await simulate(false)
            await expect.poll(async () => (await tab(oldOffline)).online).toBe(true)
            await oldOffline.evaluate(() => { void (window as any).__weftController.session.reconcile() })
            if (legacy === 'refused') {
                // Stop before the old bundle stores its changed local checkpoint.
                // An interruption at this cut has no unsent draft on disk or relay.
                for (const [p, before, wire] of [[oldOnline, cacheOnline, onlineWire], [oldOffline, cacheOffline, offlineWire]] as const) {
                    await p.waitForFunction(() => (window as any).rolloutBaseHeld)
                    expect(await pending(p)).toEqual({ count: 0, raw: null })
                    expect(await cachedBase(p)).toEqual(before)
                    expect(wire).toEqual([])
                }
                expect(await native(onlineId)).toEqual(beforeOnline)
                expect(await native(offlineId)).toEqual(beforeOffline)
                for (const p of [oldOnline, oldOffline]) await p.evaluate(() => (window as any).rolloutReleaseBase())
            }
            const status = legacy === 'permitted' ? 200 : 409
            for (const wire of [onlineWire, offlineWire]) {
                await expect.poll(() => wire.length).toBeGreaterThan(0)
                expect(wire).toEqual([{ route: 'snapshot', method: 'PUT', receipt: undefined, status }])
            }
            await expect.poll(() => pending(oldOnline)).toEqual({ count: 0, raw: null })
            await expect.poll(() => pending(oldOffline)).toEqual({ count: 0, raw: null })
            expect(await tab(oldOnline)).toMatchObject({ entry: oldEntry, guarded: false, navigation: startOnline.navigation })
            expect(await tab(oldOffline)).toMatchObject({ entry: oldEntry, guarded: false, navigation: startOffline.navigation })
            if (legacy === 'permitted') {
                await expect(sync(oldOnline)).toHaveText('synced')
                await expect(sync(oldOffline)).toHaveText('synced')
                expect((await native(onlineId)).text).toBe(baseText + onlineEdit)
                expect((await native(offlineId)).text).toBe(baseText + offlineEdit)
            } else {
                expect(await native(onlineId)).toEqual(beforeOnline)
                expect(await native(offlineId)).toEqual(beforeOffline)
                // With no crash the old implementation does store the text in its
                // local base, but no longer has an armed draft to retry.
                expect((await cachedBase(oldOnline)).text).toBe(baseText + onlineEdit)
                expect((await cachedBase(oldOffline)).text).toBe(baseText + offlineEdit)
                for (const [p, wire] of [[oldOnline, onlineWire], [oldOffline, offlineWire]] as const) {
                    await p.evaluate(() => (window as any).__weftController.session.reconcile())
                    await expect(sync(p)).toHaveText('synced')
                    expect(wire).toHaveLength(1)
                }
                expect(await native(onlineId)).toEqual(beforeOnline)
                expect(await native(offlineId)).toEqual(beforeOffline)
            }
            console.log(`${host}/${legacy}: old app ${oldEntry}, fresh notebook ${sameProfileVersion.entry}; old PUTs ${status}, guarded POST 200`)
            if (host === 'pages' && legacy === 'permitted') {
                await mixedPage(oldOnline, newTab, onlineId, 'old')
                await mixedPage(oldOffline, newTab, offlineId, 'guarded')
            }
        } finally {
            releasePull()
            await context?.close()
            await clean?.close()
            if (front) await new Promise<void>(resolve => front!.close(() => resolve()))
            if (cloud) {
                cloud.kill('SIGTERM')
                if (cloud.exitCode === null && cloud.signalCode === null) await new Promise(resolve => cloud!.once('exit', resolve))
            }
            rmSync(dir, { recursive: true, force: true })
        }
    })
}
