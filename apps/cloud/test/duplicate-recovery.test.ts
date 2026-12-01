import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RmDocument, crdtId, lww, uuidToBytesLE } from '@weft/rm-format'
import { decodeSnapshot, encodeSnapshot, type OverlayDocument } from '@weft/sync-engine'
import { requestDuplicateRecovery } from '../../cli/src/recovery'
import { startCloud } from '../src/server'

const user = 'duplicate-recovery-test'
const source = '10000000-0000-4000-8000-000000000001'
const target = '20000000-0000-4000-8000-000000000001'
const sourcePages = [
    '10000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000003',
] as const
const targetPages = [
    '20000000-0000-4000-8000-000000000002',
    '20000000-0000-4000-8000-000000000003',
] as const
const natives = sourcePages.map(author => RmDocument.empty(author).serialize())
const overlay = (width: number): OverlayDocument => ({
    shapes: [{
        kind: 'geo', shapeId: 'shape:synthetic', props: { w: width, h: 10 },
        x: 20, y: 40, rotation: 0, state: 'live', rendered: [],
        renderRevision: String(width), version: { ts: width, actor: 'fixture' },
    }],
})

function seed(cloud: ReturnType<typeof startCloud>) {
    const { store } = cloud
    const cloudUrl = `http://127.0.0.1:${cloud.port}`
    const apiKey = store.mintApiKey(user, 'fixture').key
    const headers = { 'content-type': 'application/json', 'x-api-key': apiKey }
    store.putDocuments(user, JSON.stringify({ documents: [
        { id: source, name: 'Original', type: 'notebook', pages: sourcePages.map(id => ({ id, template: 'Blank' })) },
        { id: target, name: 'Duplicate', type: 'notebook', parent: 'notes', pages: [...targetPages].reverse().map(id => ({ id })) },
    ] }))
    for (const [index, sourcePage] of sourcePages.entries()) {
        store.putSnapshot(user, source, sourcePage, encodeSnapshot(natives[index]!, overlay(index + 10)))
        expect(store.putPage(user, target, targetPages[index]!, '', natives[index]!, 'tablet')).toHaveProperty('revision')
    }
    expect(Buffer.compare(natives[0]!, natives[1]!)).not.toBe(0)
    const options = { cloud: cloudUrl, apiKey, source, target }
    return {
        options, headers, store,
        post: (extra = {}, requestHeaders = headers) => fetch(cloudUrl + '/api/recovery/duplicate', {
            method: 'POST', headers: requestHeaders, body: JSON.stringify({ source, target, ...extra }),
        }),
        preview: async () => (await requestDuplicateRecovery(options))!,
    }
}

test('recovers exactly the confirmed overlays in one durable publication and can confirm a lost reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-duplicate-test-'))
    const db = join(dir, 'relay.db')
    let cloud = startCloud({ port: 0, db })
    try {
        const { options, post, preview, store } = seed(cloud)
        const catalog = store.getDocuments(user)
        const before = store.changesSince(user, 0)
        const first = await preview()
        const cli = Bun.spawn([process.execPath, '--no-env-file', 'apps/cli/src/cli.ts',
            'restore-duplicate', '--cloud', options.cloud, '--source', source, '--target', target, '--dry-run'], {
            cwd: join(import.meta.dir, '../../..'),
            env: { PATH: process.env.PATH, HOME: process.env.HOME, WEFT_RESTORE_API_KEY: options.apiKey },
            stdout: 'pipe', stderr: 'pipe',
        })
        const output = await new Response(cli.stdout).text()
        expect(await cli.exited).toBe(0)
        expect(output).toContain(first.checkpoint)
        expect(first.pages.map(({ sourcePage, targetPage }) => [sourcePage, targetPage])).toEqual([
            [sourcePages[0], targetPages[0]], [sourcePages[1], targetPages[1]],
        ])
        expect(store.changesSince(user, 0)).toEqual(before)

        // The same .rm bytes occur across both source revisions. The old
        // selection must fail after an overlay-only change.
        store.putSnapshot(user, source, sourcePages[1], encodeSnapshot(natives[1]!, overlay(20)))
        expect((await post({ checkpoint: first.checkpoint })).status).toBe(409)
        const second = await preview()
        expect(second.checkpoint).not.toBe(first.checkpoint)

        // A stale destination page prevents all writes, including to the first
        // successfully matched page. Restoring the old digest is a new write.
        const original = store.getPage(user, target, targetPages[1])!
        const edited = store.putPage(user, target, targetPages[1], original.revision,
            RmDocument.empty('30000000-0000-4000-8000-000000000001').serialize(), 'tablet')
        if (!('revision' in edited)) throw Error('Expected the destination edit to succeed')
        expect((await post({ checkpoint: second.checkpoint })).status).toBe(409)
        expect(store.isOpModePage(user, target, targetPages[0])).toBe(false)
        expect(store.putPage(user, target, targetPages[1], edited.revision, original.bytes, 'tablet')).toHaveProperty('revision')
        expect((await post({ checkpoint: second.checkpoint })).status).toBe(409)

        const { checkpoint } = await preview()
        const snapshots = join(dir, 'relay.db-files', 'snapshots')
        const filesBefore = readdirSync(snapshots).sort()
        const raw = store as unknown as { syncPath(path: string): void; db: import('bun:sqlite').Database }
        const originalSync = raw.syncPath.bind(raw)
        const fault = spyOn(raw, 'syncPath').mockImplementation(path => {
            if (path === snapshots) throw Error('synthetic directory fsync failure')
            originalSync(path)
        })
        try {
            expect((await post({ checkpoint })).status).toBe(500)
            expect(readdirSync(snapshots).sort()).toEqual(filesBefore)
            expect(targetPages.some(page => store.isOpModePage(user, target, page))).toBe(false)
        } finally { fault.mockRestore() }

        const applied = await post({ checkpoint })
        expect(applied.status).toBe(201)
        expect(store.getDocuments(user)).toBe(catalog)
        for (const [index, page] of targetPages.entries()) {
            const snapshot = decodeSnapshot(store.latestSnapshot(user, target, page, true)!.bytes)
            expect(Buffer.compare(snapshot.rm, natives[index]!)).toBe(0)
            expect(snapshot.overlay).toEqual(overlay(index === 0 ? 10 : 20))
        }
        const after = store.changesSince(user, 0)
        store.putSnapshot(user, source, sourcePages[1], encodeSnapshot(natives[1]!, overlay(30)))
        cloud.stop()
        raw.db.close()
        cloud = startCloud({ port: 0, db })
        expect(await requestDuplicateRecovery({
            ...options, cloud: `http://127.0.0.1:${cloud.port}`, checkpoint,
        })).toBeNull()
        expect(cloud.store.changesSince(user, 0)).toEqual(after)
    } finally {
        cloud.stop()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('refuses ambiguous pages and existing assets, and scopes selection to the owner', async () => {
    const cloud = startCloud({ port: 0 })
    try {
        const { post, store } = seed(cloud)
        const otherKey = store.mintApiKey('different-account', 'fixture').key
        const other = await post({}, { 'content-type': 'application/json', 'x-api-key': otherKey })
        expect(other.status).toBe(409)
        expect(await other.text()).not.toContain(sourcePages[0])
        const original = store.getPage(user, target, targetPages[1])!
        const changed = store.putPage(user, target, targetPages[1], original.revision, natives[0]!, 'tablet')
        if (!('revision' in changed)) throw Error('Expected the synthetic write to succeed')
        const ambiguous = await post()
        expect(ambiguous.status).toBe(409)
        expect(await ambiguous.text()).toContain('cannot be matched uniquely')
        store.putPage(user, target, targetPages[1], changed.revision, original.bytes, 'tablet')
        expect((await post()).status).toBe(200)
        store.putAsset(user, target, targetPages[1], 'test.png', new Uint8Array([1, 2, 3]))
        expect((await post()).status).toBe(409)
        expect(targetPages.some(page => store.isOpModePage(user, target, page))).toBe(false)
    } finally {
        cloud.stop()
    }
})

test('refuses a duplicate whose browser session has seeded a checkpoint', async () => {
    const cloud = startCloud({ port: 0 })
    try {
        const { post, store } = seed(cloud)
        expect(store.seedSnapshotFromBlob(user, target, targetPages[1])).toBe(true)
        expect((await post()).status).toBe(409)
        expect(store.isOpModePage(user, target, targetPages[0])).toBe(false)
    } finally {
        cloud.stop()
    }
})

test('a pending native edit and its late image upload can sync after overlay recovery', async () => {
    const cloud = startCloud({ port: 0 })
    try {
        const { options, post, preview, store } = seed(cloud)
        const page = targetPages[0]
        const base = store.getPage(user, target, page)!
        const document = RmDocument.parse(base.bytes)
        const asset = '30000000-0000-4000-8000-000000000002'
        const filename = asset + '.png'
        document.blocks.push({
            type: 'sceneImageInfo', extraData: new Uint8Array(), version: { min: 1, current: 1 },
            images: [{ uuid: asset, filename: lww(crdtId(1, 11), filename),
                flags: lww(crdtId(1, 12), new Uint8Array([17, 0])) }],
        })
        document.appendImage({
            kind: 'image', uuid: lww(crdtId(1, 12), uuidToBytesLE(asset)), timestamp: crdtId(0, 0),
            vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
        }, { authorUuid: sourcePages[0] })
        const edit = document.serialize()
        const device = { 'x-device-token': store.mintDeviceToken(user, 'synthetic tablet') }
        const url = options.cloud + '/api/documents/' + target + '/pages/' + page
        const { checkpoint } = await preview()
        expect((await post({ checkpoint })).status).toBe(201)

        // The tablet edited from its pre-recovery native base and sends the
        // page and asset separately. Neither request replays the recovery.
        const saved = await fetch(url + '/rm', {
            method: 'PUT', headers: { ...device, 'x-base-revision': base.revision }, body: Buffer.from(edit),
        })
        expect(saved.status).toBe(200)
        const recovery = () => fetch(url + '/rm', { headers: { ...device, 'x-weft-recovery': '1' } })
        expect(await (await recovery()).json()).toMatchObject({
            overlay: overlay(10), missingAssets: [filename],
        })
        const assetBytes = 'synthetic late image bytes'
        expect((await fetch(url + '/assets/' + filename, { method: 'PUT', headers: device, body: assetBytes })).status).toBe(200)
        expect(await (await recovery()).json()).toMatchObject({
            overlay: overlay(10), missingAssets: [],
            assets: [{ name: filename, sha256: new Bun.CryptoHasher('sha256').update(assetBytes).digest('hex') }],
        })
        expect(await (await fetch(url + '/assets/' + filename, { headers: device })).text()).toBe(assetBytes)
        expect(Buffer.compare((await (await fetch(url + '/rm', { headers: device })).bytes()), edit)).toBe(0)
    } finally {
        cloud.stop()
    }
})
