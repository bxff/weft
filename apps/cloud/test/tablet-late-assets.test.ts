import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type Subprocess } from 'bun'
import { Database } from 'bun:sqlite'
import { RmDocument, crdtId, lww, uuidToBytesLE } from '@weft/rm-format'
import { startCloud } from '../src/server'

const ROOT = join(import.meta.dir, '../../..')
const DAEMON = process.env.WEFT_RMSYNCD ?? join(ROOT, 'device/target/release/rmsyncd')
const hasDaemon = existsSync(DAEMON)
if (!hasDaemon) console.warn(`tablet-late-assets: SKIPPED — rmsyncd not built (${DAEMON})`)

const DOC = 'a1111111-1111-4111-a111-111111111111'
const PAGE = 'a2222222-2222-4222-a222-222222222222'
const AUTHOR = 'f73f497f-0000-4000-a000-000000000000'
const ASSETS = ['a3333333-3333-4333-a333-333333333333', 'a4444444-4444-4444-a444-444444444444']
const auth = { authorization: 'Bearer dev:late-tablet-assets' }

async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 8_000
    while (Date.now() < end) {
        if (await check()) return
        await Bun.sleep(75)
    }
    throw new Error('did not reach expected state')
}

function spawnDevice(root: string, name: string, origin: string, token: string) {
    const home = join(root, name)
    const dir = join(home, 'xochitl')
    const templates = join(home, 'templates')
    const config = join(home, 'cloud.json')
    mkdirSync(join(dir, DOC), { recursive: true })
    mkdirSync(templates)
    writeFileSync(config, JSON.stringify({ url: origin, token }))
    let child: Subprocess | undefined
    let log = ''
    return {
        dir, native: join(dir, DOC, `${PAGE}.rm`),
        get log() { return log },
        asset: (uuid: string) => join(dir, DOC, PAGE, `${uuid}.png`),
        start() {
            log = ''
            // Longer than the assertion timeout: no fallback full sweep can
            // accidentally stand in for the asset wake from a live connection.
            child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', dir,
                '--templates-dir', templates, '--cloud-config', config], {
                env: { ...process.env, CLOUD_PULL_SECS: '60', WEFT_TABLET_RECOVERY: '0' },
                stdout: 'ignore', stderr: 'pipe',
            })
            const reader = (child.stderr as ReadableStream<Uint8Array>).getReader()
            void (async () => {
                const decoder = new TextDecoder()
                for (;;) {
                    const { value, done } = await reader.read()
                    if (done) return
                    log += decoder.decode(value, { stream: true })
                }
            })()
        },
        async stop(signal?: number) {
            if (!child) return
            child.kill(signal)
            await child.exited
            child = undefined
        },
    }
}

function imagePageBytes() {
    const image = RmDocument.empty(AUTHOR)
    image.blocks.push({
        type: 'sceneImageInfo',
        version: { min: 1, current: 1 },
        extraData: new Uint8Array(),
        images: ASSETS.map((uuid, i) => ({
            uuid, filename: lww(crdtId(1, i + 11), `${uuid}.png`),
            flags: lww(crdtId(1, i + 11), new Uint8Array([17, 0])),
        })),
    })
    for (const [i, uuid] of ASSETS.entries()) {
        image.appendImage({
            kind: 'image', uuid: lww(crdtId(1, i + 11), uuidToBytesLE(uuid)), timestamp: crdtId(0, 0),
            vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
        }, { authorUuid: AUTHOR })
    }
    return image.serialize()
}

;(hasDaemon ? test : test.skip)('a first tablet pull waits for every required image and installed pages still accept asset wakes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-late-assets-'))
    process.env.CLOUD_DEV_USER = '1'
    const cloud = startCloud({ port: 0, db: join(root, 'relay.db') })
    const origin = `http://localhost:${cloud.port}`
    const pair = async () => {
        const r = await fetch(origin + '/api/pair', { method: 'POST', headers: auth, body: '{}' })
        expect(r.ok).toBe(true)
        return (await r.json() as { token: string }).token
    }
    const sourceToken = await pair()
    const a = spawnDevice(root, 'source', origin, sourceToken)
    const siblingToken = await pair()
    const b = spawnDevice(root, 'sibling', origin, siblingToken)
    const page = origin + `/api/documents/${DOC}/pages/${PAGE}`
    const png = readFileSync(join(ROOT, 'fixtures/test-photo.png'))
    try {
        writeFileSync(join(a.dir, `${DOC}.metadata`), JSON.stringify({
            visibleName: 'Synthetic image notebook', parent: '', type: 'DocumentType', lastModified: '1750000000000',
        }))
        writeFileSync(join(a.dir, `${DOC}.content`), JSON.stringify({
            fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: PAGE }] },
        }))
        writeFileSync(a.native, imagePageBytes())
        a.start()
        await until(async () => (await fetch(page + '/rm', { headers: auth })).ok)
        await a.stop()
        b.start()
        const upload = async (uuid: string, bytes = png, predecessor?: Buffer) => {
            const headers: Record<string, string> = { 'x-device-token': sourceToken }
            if (predecessor) headers['if-match'] = `"${new Bun.CryptoHasher('sha256').update(predecessor).digest('hex')}"`
            const response = await fetch(page + `/assets/${uuid}.png` + (predecessor ? '/replace' : ''), {
                method: 'PUT', headers, body: bytes as unknown as BodyInit,
            })
            expect(response.ok).toBe(true)
        }
        const [live, missed] = ASSETS as [string, string]
        const key = `${DOC}/${PAGE}`
        const snapshot = await fetch(page + '/rm', { headers: auth })
        const reference = Buffer.from(await snapshot.arrayBuffer())
        const revision = snapshot.headers.get('x-rm-revision')!
        const nativeSha256 = new Bun.CryptoHasher('sha256').update(reference).digest('hex')
        const initialAssets = (revision: string) => fetch(`${page}/assets?for-rm-revision=${encodeURIComponent(revision)}`, {
            headers: { 'x-device-token': siblingToken, connection: 'close' },
        })
        const stateFile = join(b.dir, '..', 'cloud-state.json')
        const syncState = () => JSON.parse(readFileSync(stateFile, 'utf8'))
        const readyToObserve = () => b.log.includes('ws connected') && (existsSync(b.native) ||
            (existsSync(stateFile) && b.log.includes('leaving cursor to retry')))
        await until(readyToObserve)
        expect(existsSync(b.native)).toBe(false)
        expect(existsSync(b.asset(live))).toBe(false)
        expect(syncState().revisions?.[key]).toBeUndefined()
        const cursor = syncState().since
        const changes = cloud.store.changesSince('late-tablet-assets', 0)
        const missing = await initialAssets(revision)
        expect(missing.headers.get('x-weft-initial-assets')).toBe('1')
        expect(await missing.json()).toEqual({ revision, nativeSha256, status: 'verified', assets: [],
            missingAssets: ASSETS.map(uuid => `${uuid}.png`),
        })
        const stale = await initialAssets('ops:0+0')
        expect(stale.status).toBe(412)
        expect(await stale.json()).toEqual({ reason: 'initial-page-revision-changed' })

        await b.stop()
        await upload(missed)
        expect(existsSync(b.asset(missed))).toBe(false)
        b.start()
        await until(readyToObserve)
        expect(existsSync(b.native)).toBe(false)
        expect(syncState().revisions?.[key]).toBeUndefined()
        await upload(live)
        await until(() => existsSync(b.native) && syncState().revisions?.[key] === revision)
        const native = readFileSync(b.native)
        expect(native).toEqual(reference)
        expect(RmDocument.parse(native).blocks.filter(block => block.type === 'sceneImageItem')).toHaveLength(2)
        expect(readFileSync(b.asset(live))).toEqual(png)
        expect(readFileSync(b.asset(missed))).toEqual(png)
        expect(cloud.store.changesSince('late-tablet-assets', 0)).toEqual(changes)
        expect(syncState().since).toBe(cursor)

        // A confirmed replacement changes the bytes under the existing name.
        const replacement = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX9sAAAAASUVORK5CYII=', 'base64')
        await upload(live, replacement, png)
        await until(() => readFileSync(b.asset(live)).equals(replacement))
        expect(readFileSync(b.asset(missed))).toEqual(png)
        expect(readFileSync(b.native)).toEqual(native)

        // A local edit temporarily blocks only its own remote replacement.
        const file = b.asset(live)
        const dirty = Buffer.from('unpublished local bytes')
        writeFileSync(file, dirty)
        await upload(live, png, replacement)
        await upload(missed, replacement, png)
        await until(() => readFileSync(b.asset(missed)).equals(replacement))
        expect(readFileSync(file)).toEqual(dirty)
        writeFileSync(file, replacement)
        // The relay emits an asset wake without changing the catalogue marker.
        await upload(missed, replacement)
        await until(() => readFileSync(file).equals(png))

        // A restored timestamp after an offline edit still uploads new bytes.
        const assetKey = `${key}/${live}.png`
        const acceptedTime = Math.floor(statSync(file).mtimeMs)
        const acceptedHash = new Bun.CryptoHasher('sha256').update(png).digest('hex')
        await until(() => {
            const data = JSON.parse(readFileSync(stateFile, 'utf8'))
            return data.assets?.[assetKey] === acceptedTime && data.asset_digests?.[assetKey] === acceptedHash
        })
        await b.stop()
        writeFileSync(file, replacement)
        utimesSync(file, new Date(acceptedTime), new Date(acceptedTime))
        expect(Math.floor(statSync(file).mtimeMs)).toBe(acceptedTime)
        b.start()
        await until(async () => {
            const response = await fetch(`${page}/assets/${live}.png`, { headers: auth })
            return Buffer.from(await response.arrayBuffer()).equals(replacement)
        })
        expect(readFileSync(b.native)).toEqual(native)

        const nextTime = Math.floor(statSync(file).mtimeMs)
        const nextHash = new Bun.CryptoHasher('sha256').update(replacement).digest('hex')
        await until(() => syncState().asset_digests?.[assetKey] === nextHash)
        await b.stop()
        writeFileSync(file, png)
        utimesSync(file, new Date(nextTime), new Date(nextTime))
        const independentRelayBytes = Buffer.from('independent relay bytes')
        await upload(live, independentRelayBytes, replacement)
        const replaceAsset = cloud.store.putAssetConditionally.bind(cloud.store)
        let held = false
        cloud.store.putAssetConditionally = (...args) => {
            const result = replaceAsset(...args)
            if (args[3] === `${live}.png` && args[5] === nextHash && result.kind === 'stale') held = true
            return result
        }
        b.start()
        await until(() => held)
        const untouched = await fetch(`${page}/assets/${live}.png`, { headers: auth })
        expect(Buffer.from(await untouched.arrayBuffer())).toEqual(independentRelayBytes)
        expect(readFileSync(file)).toEqual(png)
        expect(readFileSync(b.native)).toEqual(native)
    } finally {
        await a.stop()
        await b.stop()
        cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
}, 30_000)

for (const [crash, dirty, relink] of [
    [false, false, false], [false, true, false], [true, false, false], [true, true, false], [true, false, true],
]) (hasDaemon ? test : test.skip)(
  `a partial first pull retries after restart (crash: ${crash}, local image edited: ${dirty}, relink: ${relink})`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-partial-first-assets-'))
    const cloud = startCloud({ port: 0, db: join(root, 'relay.db') })
    const account = 'partial-first-assets'
    const origin = `http://localhost:${cloud.port}`
    const page = `${origin}/api/documents/${DOC}/pages/${PAGE}`
    const [first, second] = ASSETS as [string, string]
    let blockSecond = true
    let secondRequested = false
    const releaseSecond = Promise.withResolvers<void>()
    const proxy = crash ? Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/ws') return new Response(null, { status: 404 })
        if (blockSecond && req.method === 'GET' && url.pathname.endsWith(`/assets/${second}.png`)) {
            secondRequested = true
            await releaseSecond.promise
            return new Response(null, { status: 503 })
        }
        const headers = new Headers(req.headers)
        headers.set('connection', 'close')
        return fetch(`${origin}${url.pathname}${url.search}`, {
            method: req.method, headers,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
        })
    } }) : undefined
    const linkedUrl = proxy ? `http://127.0.0.1:${proxy.port}` : origin
    const linkedToken = cloud.store.mintDeviceToken(account, 'first pull')
    const b = spawnDevice(root, 'sibling', linkedUrl, linkedToken)
    const digest = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const prior = Buffer.from('confirmed first image')
    const replacement = Buffer.from('new relay first image')
    const supporting = Buffer.from('second required image')
    const local = Buffer.from('independent local image')
    const native = imagePageBytes()
    const revision = digest(native)
    const pageKey = `${DOC}/${PAGE}`
    const assetKey = `${pageKey}/${first}.png`
    const statePath = join(b.dir, '..', 'cloud-state.json')
    const syncState = () => existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {}
    const scopedDirectory = digest(Buffer.from(digest(Buffer.from(`${linkedUrl}|${linkedToken}`))))
    const firstIntent = join(b.dir, '..', 'initial-asset-installs-v1', scopedDirectory, `${digest(Buffer.from(assetKey))}.json`)
    try {
        const name = 'Partially installed images'
        cloud.store.putDocuments(account, JSON.stringify({ documents: [{
            id: DOC, parent: '', name, type: 'notebook', pages: [{ id: PAGE }],
        }] }))
        cloud.store.putPage(account, DOC, PAGE, '', native, 'first-source')
        cloud.store.putAsset(account, DOC, PAGE, `${first}.png`, prior)
        cloud.store.putAsset(account, DOC, PAGE, `${second}.png`, supporting)
        const getAsset = cloud.store.getAsset.bind(cloud.store)
        // The catalogue has both digests. Fail only the second binary GET,
        // or hold that request across SIGKILL before any ordinary state save.
        if (!crash) cloud.store.getAsset = (...args) => blockSecond && args[3] === `${second}.png` ? null : getAsset(...args)
        b.start()
        if (crash) {
            await until(() => secondRequested && existsSync(b.asset(first)))
            expect(syncState().asset_digests?.[assetKey]).toBeUndefined()
            expect(JSON.parse(readFileSync(firstIntent, 'utf8'))).toMatchObject({ key: assetKey, before: null, after: digest(prior) })
        } else {
            await until(() => b.log.includes('leaving cursor to retry') && syncState().asset_digests?.[assetKey] === digest(prior))
        }
        expect(readFileSync(b.asset(first))).toEqual(prior)
        expect(existsSync(b.asset(second))).toBe(false)
        expect(existsSync(b.native)).toBe(false)
        expect(syncState().revisions?.[pageKey]).toBeUndefined()
        await b.stop(crash ? 9 : undefined)
        releaseSecond.resolve()

        if (relink) {
            const config = join(b.dir, '..', 'cloud.json')
            const otherToken = cloud.store.mintDeviceToken('separate-first-asset-pairing', 'different pairing')
            writeFileSync(config, JSON.stringify({ url: linkedUrl, token: otherToken }))
            b.start()
            await until(() => syncState().cloud_identity === digest(Buffer.from(`${linkedUrl}|${otherToken}`)))
            await b.stop()
            expect(existsSync(firstIntent)).toBe(true)
            writeFileSync(config, JSON.stringify({ url: linkedUrl, token: linkedToken }))
        }

        if (dirty) writeFileSync(b.asset(first), local)
        const source = cloud.store.mintDeviceToken(account, 'relay replacement')
        const update = await fetch(`${page}/assets/${first}.png/replace`, {
            method: 'PUT', headers: { 'x-device-token': source, 'if-match': `"${digest(prior)}"`, connection: 'close' },
            body: replacement as BodyInit,
        })
        expect(update.status).toBe(200)
        await update.text()
        blockSecond = false
        b.start()
        if (dirty) {
            await until(() => b.log.includes('leaving cursor to retry') &&
                syncState().asset_digests?.[`${pageKey}/${second}.png`] === digest(supporting))
            expect(readFileSync(b.asset(first))).toEqual(local)
            expect(syncState().asset_digests?.[assetKey]).toBe(crash ? undefined : digest(prior))
            expect(existsSync(b.native)).toBe(false)
            expect(syncState().revisions?.[pageKey]).toBeUndefined()
        } else {
            await until(() => existsSync(b.asset(second)))
            expect(readFileSync(b.asset(first))).toEqual(replacement)
            await until(() => existsSync(b.native) && syncState().revisions?.[pageKey] === revision)
            expect(readFileSync(b.native)).toEqual(Buffer.from(native))
            await until(() => !existsSync(firstIntent))
            expect(syncState().asset_digests?.[assetKey]).toBe(digest(replacement))
        }
        expect(readFileSync(b.asset(second))).toEqual(supporting)
        expect(Buffer.from(getAsset(account, DOC, PAGE, `${first}.png`)!)).toEqual(replacement)
    } finally {
        releaseSecond.resolve()
        await b.stop()
        proxy?.stop(true)
        cloud.stop()
        cloud.store.db.close()
        rmSync(root, { force: true, recursive: true })
    }
}, 30_000)

test('the initial image manifest leaves historical opaque .rm files importable', async () => {
    const cloud = startCloud({ port: 0, db: ':memory:' })
    const account = 'opaque-native-page'
    const token = cloud.store.mintDeviceToken(account, 'first pull')
    const bytes = new TextEncoder().encode('reMarkable .lines file, version=5          ')
    const revision = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    try {
        expect(cloud.store.putPage(account, DOC, PAGE, '', bytes, 'legacy')).toEqual({ revision })
        const url = `http://localhost:${cloud.port}/api/documents/${DOC}/pages/${PAGE}/assets?for-rm-revision=${revision}`
        const response = await fetch(url, { headers: { 'x-device-token': token, connection: 'close' } })
        expect(response.status).toBe(200)
        expect(response.headers.get('x-weft-initial-assets')).toBe('1')
        expect(await response.json()).toEqual({
            revision, nativeSha256: revision, status: 'unsupported', files: [], digests: {},
        })
    } finally {
        cloud.stop()
        cloud.store.db.close()
    }
})

test('a live image without a registry entry waits for native file repair', async () => {
    const cloud = startCloud({ port: 0, db: ':memory:' })
    const account = 'unresolved-native-image'
    const headers = { 'x-device-token': cloud.store.mintDeviceToken(account, 'first pull'), connection: 'close' }
    const native = RmDocument.empty(AUTHOR)
    const uuid = ASSETS[0]!
    const filename = `${uuid}.png`
    const stamp = crdtId(1, 11)
    native.appendImage({
        kind: 'image', uuid: lww(stamp, uuidToBytesLE(uuid)), timestamp: crdtId(0, 0),
        vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
    }, { authorUuid: AUTHOR })
    const img = readFileSync(join(ROOT, 'fixtures/test-photo.png'))
    const digest = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const page = `http://localhost:${cloud.port}/api/documents/${DOC}/pages/${PAGE}`
    const manifest = (revision: string) => fetch(`${page}/assets?for-rm-revision=${revision}`, { headers })
    try {
        const incomplete = native.serialize()
        const first = digest(incomplete)
        cloud.store.putPage(account, DOC, PAGE, '', incomplete, 'tablet')
        const upload = await fetch(`${page}/assets/${filename}/replace`, {
            method: 'PUT', headers: { ...headers, 'if-none-match': '*' }, body: img as BodyInit,
        })
        expect(upload.status).toBe(200)
        await upload.text()
        expect(await (await manifest(first)).json()).toEqual({
            revision: first, nativeSha256: first, status: 'verified', assets: [], missingAssets: ['<unresolved image>'],
        })

        native.blocks.push({
            type: 'sceneImageInfo', version: { min: 1, current: 1 }, extraData: new Uint8Array(),
            images: [{ uuid, filename: lww(stamp, filename), flags: lww(stamp, new Uint8Array([17, 0])) }],
        })
        const repair = native.serialize()
        const fixed = digest(repair)
        cloud.store.putPage(account, DOC, PAGE, first, repair, 'tablet')
        const stale = await manifest(first)
        expect(stale.status).toBe(412)
        await stale.text()
        expect(await (await manifest(fixed)).json()).toEqual({
            revision: fixed, nativeSha256: fixed, status: 'verified', assets: [{ name: filename, sha256: digest(img) }],
            missingAssets: [],
        })
    } finally {
        cloud.stop()
        cloud.store.db.close()
    }
})

test('asset creation and replacement are conditional and an unknown reply can safely retry', async () => {
    process.env.CLOUD_DEV_USER = '1'
    const cloud = startCloud({ port: 0, db: ':memory:' })
    const origin = `http://127.0.0.1:${cloud.port}`
    const named = `/api/documents/${DOC}/pages/${PAGE}/assets/${ASSETS[0]}.png`
    const route = named + '/replace'
    const account = 'late-tablet-assets'
    const token = cloud.store.mintDeviceToken(account, 'asset publisher')
    const headers = { 'x-device-token': token, connection: 'close' }
    const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex')
    const replace = (condition: Record<string, string>, body: string, signal = AbortSignal.timeout(5000)) =>
        fetch(origin + route, { method: 'PUT', headers: { ...headers, ...condition }, body, signal })
    const old = 'common base'
    const fresh = 'tablet replacement'
    const parallel = 'independent replacement'
    const create = { 'if-none-match': '*' }
    const match = { 'if-match': `"${digest(old)}"` }
    try {
        const invalid = await replace({ ...create, ...match }, old)
        expect(invalid.status).toBe(400)
        await invalid.text()
        const initial = await replace(create, old)
        expect(initial.headers.get('etag')).toBe(match['if-match'])
        await initial.text()
        const existing = await replace(create, 'first-seen local bytes')
        expect(existing.status).toBe(412)
        expect(await existing.json()).toEqual({ error: 'asset predecessor changed', reason: 'asset-predecessor' })

        const loseResponse = new AbortController()
        const saveAsset = cloud.store.putAssetConditionally.bind(cloud.store)
        cloud.store.putAssetConditionally = (...args) => {
            const saved = saveAsset(...args)
            if (saved.kind === 'accepted' && saved.changed) loseResponse.abort()
            return saved
        }
        await expect(replace(match, fresh, AbortSignal.any([loseResponse.signal, AbortSignal.timeout(5000)])))
            .rejects.toMatchObject({ name: 'AbortError' })
        expect(loseResponse.signal.aborted).toBe(true)
        expect(await (await fetch(origin + named, { headers })).text()).toBe(fresh)

        const charged = cloud.store.usageBytes(account, 'created')
        cloud.store.setUserQuota(account, 'created', charged)
        const retry = await replace(match, fresh)
        expect(retry.status).toBe(200)
        expect(retry.headers.get('etag')).toBe(`"${digest(fresh)}"`)
        await retry.text()
        const competing = await replace(match, parallel)
        expect(competing.status).toBe(412)
        await competing.text()
        expect(cloud.store.usageBytes(account, 'created')).toBe(charged)
        expect(await (await fetch(origin + named, { headers })).text()).toBe(fresh)
    } finally {
        cloud.stop()
    }
})

test('legacy uploads replace legacy images until a modern writer claims the filename', async () => {
    const cloud = startCloud({ port: 0, db: ':memory:' })
    const named = `http://127.0.0.1:${cloud.port}/api/documents/${DOC}/pages/${PAGE}/assets/${ASSETS[0]}.png`
    const account = 'legacy-tablet-assets'
    const legacy = { 'x-device-token': cloud.store.mintDeviceToken(account, 'previous tablet'), connection: 'close' }
    const modern = { 'x-device-token': cloud.store.mintDeviceToken(account, 'current tablet'), connection: 'close' }
    const put = (body: string) => fetch(named, { method: 'PUT', headers: legacy, body })
    try {
        const created = await put('first image')
        expect(created.status).toBe(200)
        expect(await created.json()).toEqual({ ok: true })
        const oldUpdate = await put('legacy replacement')
        expect(oldUpdate.status).toBe(200)
        expect(await oldUpdate.json()).toEqual({ ok: true })
        const first = await fetch(named, { headers: modern })
        const etag = first.headers.get('etag')!
        expect(await first.text()).toBe('legacy replacement')

        const replacement = await fetch(named + '/replace', {
            method: 'PUT', headers: { ...modern, 'if-match': etag }, body: 'next image',
        })
        expect(replacement.status).toBe(200)
        await replacement.text()
        const charged = cloud.store.usageBytes(account, 'created')

        const stale = await put('legacy replacement')
        expect(stale.status).toBe(409)
        expect(await stale.json()).toMatchObject({ reason: 'asset-exists' })
        expect(await (await fetch(named, { headers: modern })).text()).toBe('next image')

        cloud.store.setUserQuota(account, 'created', charged)
        const identical = await put('next image')
        expect(identical.status).toBe(200)
        expect(await identical.json()).toEqual({ ok: true })
        expect(cloud.store.usageBytes(account, 'created')).toBe(charged)
        expect(await (await fetch(named, { headers: modern })).text()).toBe('next image')
    } finally {
        cloud.stop()
    }
})

test.each(['before guarded publishing', 'unknown upload route'] as const)(
    'image migration preserves compatible writes and bytes (%s)', async (historical) => {
        const root = mkdtempSync(join(tmpdir(), 'weft-asset-migration-'))
        const db = join(root, 'relay.db')
        const asset = `/api/documents/${DOC}/pages/${PAGE}/assets/${ASSETS[0]}.png`
        const origin = () => `http://127.0.0.1:${relay.port}${asset}`
        const oldSchema = historical === 'before guarded publishing'
        const request = (path: string, headers: Record<string, string>, body: string) =>
            fetch(origin() + path, { method: 'PUT', headers: { ...headers, connection: 'close' }, body })
        let relay = startCloud({ port: 0, db })
        try {
            const token = relay.store.mintDeviceToken('asset-migration', 'tablet')
            const headers = { 'x-device-token': token, connection: 'close' }
            const created = oldSchema ? await request('', headers, 'initial image')
                : await request('/replace', { ...headers, 'if-none-match': '*' }, 'initial image')
            expect(created.status).toBe(200)
            await created.text()
            relay.stop()

            const previousSchema = new Database(db)
            previousSchema.run('ALTER TABLE assets DROP COLUMN guarded_write')
            if (oldSchema) {
                previousSchema.run('ALTER TABLE page_snapshots DROP COLUMN publication')
                previousSchema.run('ALTER TABLE page_floors DROP COLUMN publication_floor')
            }
            previousSchema.close()
            relay = startCloud({ port: 0, db })

            const raw = await request('', headers, 'legacy edited image')
            expect(raw.status).toBe(oldSchema ? 200 : 409)
            await raw.text()
            const current = await fetch(origin(), { headers })
            const etag = current.headers.get('etag')!
            const live = oldSchema ? 'legacy edited image' : 'initial image'
            expect(await current.text()).toBe(live)

            const identical = await request('', headers, live)
            expect(identical.status).toBe(200)
            await identical.text()
            const replacement = await request('/replace', { ...headers, 'if-match': etag }, 'updated safely')
            expect(replacement.status).toBe(200)
            await replacement.text()
            expect(await (await fetch(origin(), { headers })).text()).toBe('updated safely')
            expect((await request('', headers, live)).status).toBe(409)
        } finally {
            relay.stop()
            rmSync(root, { force: true, recursive: true })
        }
    },
)
