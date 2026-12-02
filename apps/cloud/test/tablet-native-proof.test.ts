import { expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Pen, PenColor, RmDocument, crdtId } from '@weft/rm-format'
import { encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'

const account = 'tablet-proof'
const doc = 'a1111111-1111-4111-a111-111111111111'
const page = 'a2222222-2222-4222-a222-222222222222'
const author = 'a3333333-3333-4333-a333-333333333333'
const api = `/api/documents/${doc}/pages/${page}`
const pageKey = [account, doc, page] as const
const proofHeader = 'x-weft-native-sync-proof'
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

function native(x: number) {
    const rm = RmDocument.empty(author)
    rm.appendLine({
        kind: 'line', tool: Pen.BALLPOINT_1, color: PenColor.BLACK, thicknessScale: 2,
        startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
        points: [{ x, y: 200, width: 8, speed: 0, direction: 0, pressure: 127 }],
    }, { authorUuid: author })
    return rm.serialize()
}

function relay(bytes: Uint8Array, overlay: Parameters<typeof encodeSnapshot>[1] = { shapes: [] }) {
    const cloud = startCloud({ port: 0, db: ':memory:' })
    const token = cloud.store.mintDeviceToken(account, 'tablet')
    cloud.store.putSnapshot(...pageKey, encodeSnapshot(bytes, overlay))
    cloud.store.recordOpChange(...pageKey, 'editor')
    return {
        ...cloud,
        head: () => cloud.store.reconstructDevicePage(...pageKey),
        request(path: string, init: RequestInit = {}) {
            const headers = new Headers(init.headers)
            headers.set('x-device-token', token)
            return cloud.fetch(new Request(`http://localhost${path}`, { ...init, headers }))
        },
    }
}

test('native upload requires the exact causal bytes and acknowledges the relay bytes', async () => {
    const restored = relay(native(40))
    const original = relay(native(10))
    try {
        const { revision, bytes } = restored.head()
        expect(original.head().revision).toBe(revision)
        const send = (baseSha?: string, enabled = true, base = revision) => {
            const headers = new Headers({ 'x-base-revision': base })
            if (enabled) headers.set(proofHeader, '1')
            if (baseSha) headers.set('x-weft-native-base-sha256', baseSha)
            return restored.request(api + '/rm', { method: 'PUT', headers, body: Buffer.from(native(70)) })
        }
        const changes = restored.store.changesSince(account, 0)
        for (const sha of [digest(original.head().bytes), undefined]) {
            const refused = await send(sha)
            expect(refused.status).toBe(422)
            expect(await refused.json()).toMatchObject({ reason: 'missing-tablet-base', currentRevision: revision })
        }
        expect(restored.head().bytes).toEqual(bytes)
        expect(restored.store.changesSince(account, 0)).toEqual(changes)
        const legacyOpHead = revision.split('+')[0]!
        const wrongLegacy = await send(digest(original.head().bytes), true, legacyOpHead)
        expect(wrongLegacy.status).toBe(422)
        const accepted = await send(digest(bytes), true, legacyOpHead)
        expect(accepted.status).toBe(200)
        expect(accepted.headers.get(proofHeader)).toBe('1')
        const confirmed = await restored.request(api + '/rm')
        expect(confirmed.headers.get(proofHeader)).toBe('1')
        expect(await accepted.json()).toMatchObject({
            revision: confirmed.headers.get('x-rm-revision'),
            nativeSha256: digest(new Uint8Array(await confirmed.arrayBuffer())),
        })
        const legacy = await send(undefined, false)
        expect(legacy.status).toBe(200)
        expect(await legacy.json()).not.toHaveProperty('nativeSha256')
    } finally {
        restored.stop()
        original.stop()
    }
})

test('a live asset catalogue requires the exact current native page', async () => {
    const restored = relay(native(40))
    try {
        const filename = 'photo.png'
        const pixels = new Uint8Array([1, 3, 5])
        restored.store.putAsset(...pageKey, filename, pixels)
        const { revision, bytes } = restored.head()
        const request = (sha: string) => restored.request(api + '/assets?live-rm-proof=1', {
            headers: { 'x-base-revision': revision, 'x-weft-native-base-sha256': sha },
        })
        const refused = await request(digest(native(10)))
        expect(refused.status).toBe(412)
        expect(refused.headers.get(proofHeader)).toBe('1')
        expect(await refused.json()).not.toHaveProperty('files')
        const sha256 = digest(bytes)
        const catalogue = await request(sha256)
        expect(catalogue.status).toBe(200)
        expect(catalogue.headers.get(proofHeader)).toBe('1')
        expect(await catalogue.json()).toEqual({
            files: [filename], digests: { [filename]: digest(pixels) }, nativeBasis: { revision, sha256 },
        })
        const legacy = await restored.request(api + '/assets')
        expect(await legacy.json()).toEqual({ files: [filename], digests: { [filename]: digest(pixels) } })
    } finally {
        restored.stop()
    }
})

test('recovery conditional reads distinguish restored native bytes and overlay', async () => {
    const original = relay(native(10))
    const restored = relay(native(40))
    const changedOverlay = relay(native(10), { shapes: [], tombstones: { 'shape:removed': { ts: 1, actor: author } } })
    try {
        const read = async (target: ReturnType<typeof relay>, etag = '', sha = '') => target.request(api + '/rm', {
            headers: { 'x-weft-recovery': '1', 'if-none-match': etag, 'x-weft-native-sha256': sha },
        })
        const first = await read(original)
        const validator = first.headers.get('etag')!
        const known = digest(original.head().bytes)
        expect((await read(original, validator, known)).status).toBe(304)
        const second = await read(restored, validator, known)
        expect(second.status).toBe(200)
        expect(await second.json()).toMatchObject({ nativeSha256: digest(restored.head().bytes) })
        const overlay = await read(changedOverlay, validator, known)
        expect(overlay.status).toBe(200)
        expect(await overlay.json()).toMatchObject({ nativeSha256: known, nativeBase64: null,
            overlay: { tombstones: { 'shape:removed': { ts: 1, actor: author } } } })
    } finally {
        original.stop()
        restored.stop()
        changedOverlay.stop()
    }
})

test('revision inventory validators are local to the running relay', async () => {
    const original = relay(native(10))
    const restored = relay(native(40))
    try {
        for (const recovery of ['', '1']) {
            const read = (target: ReturnType<typeof relay>, etag = '') => target.request('/api/revisions', {
                headers: { 'x-weft-recovery': recovery, 'if-none-match': etag },
            })
            const first = await read(original)
            const before = first.headers.get('etag')!
            expect((await read(original, before)).status).toBe(304)
            const after = await read(restored, before)
            expect(after.status).toBe(200)
            expect(after.headers.get('etag')).not.toBe(before)
        }
    } finally {
        original.stop()
        restored.stop()
    }
})

test('recovery inventory and page validators include the bytes of assets saved without a digest', async () => {
    const original = relay(native(10))
    const restored = relay(native(10))
    const file = 'pre-digest.png'
    try {
        const setLegacyPhoto = (target: ReturnType<typeof relay>, data: Uint8Array) => {
            target.store.putAsset(...pageKey, file, data)
            const { db } = target.store as unknown as { db: Database }
            db.run('UPDATE assets SET etag=NULL WHERE user_id=? AND doc=? AND page=? AND file=?', [...pageKey, file])
        }
        setLegacyPhoto(original, Uint8Array.of(1, 2, 3))
        setLegacyPhoto(restored, Uint8Array.of(4, 5, 6))
        const headers = { 'x-weft-recovery': '1', 'x-weft-native-sha256': digest(original.head().bytes) }
        const originalPage = await original.request(api + '/rm', { headers })
        const originalState = await originalPage.json() as { assetRevision: string }
        const restoredPage = await restored.request(api + '/rm', {
            headers: { ...headers, 'if-none-match': originalPage.headers.get('etag')! },
        })
        expect(restoredPage.status).toBe(200)
        const restoredState = await restoredPage.json() as { assetRevision: string; nativeBase64: string | null }
        expect(restoredState.assetRevision).not.toBe(originalState.assetRevision)
        expect(restoredState.nativeBase64).toBeNull()
        const readInventory = async (target: ReturnType<typeof relay>) => {
            const response = await target.request('/api/revisions', { headers })
            return await response.json() as { assets: Record<string, string> }
        }
        expect((await readInventory(original)).assets[`${doc}/${page}`]).toBe(originalState.assetRevision)
        expect((await readInventory(restored)).assets[`${doc}/${page}`]).toBe(restoredState.assetRevision)
    } finally {
        original.stop()
        restored.stop()
    }
})

test('a native blob write holds when another writer promotes the page before the commit', async () => {
    const cloud = startCloud({ port: 0, db: ':memory:' })
    const token = cloud.store.mintDeviceToken(account, 'tablet')
    try {
        const initial = native(10)
        const peer = native(40)
        const original = cloud.store.putPage(...pageKey, '', initial, 'setup')
        expect(original).toEqual({ revision: digest(initial) })
        const writeLegacy = cloud.store.putPage.bind(cloud.store)
        cloud.store.putPage = (...args) => {
            cloud.store.putSnapshot(...pageKey, encodeSnapshot(peer, { shapes: [] }))
            cloud.store.recordOpChange(...pageKey, 'other-writer')
            return writeLegacy(...args)
        }
        const response = await cloud.fetch(new Request('http://localhost' + api + '/rm', {
            method: 'PUT',
            headers: {
                'x-device-token': token, 'x-base-revision': digest(initial), [proofHeader]: '1',
            },
            body: Buffer.from(native(70)),
        }))
        expect(response.status).toBe(422)
        const promoted = cloud.store.reconstructDevicePage(...pageKey)
        expect(await response.json()).toMatchObject({
            reason: 'missing-tablet-base', currentRevision: promoted.revision,
        })
        expect(promoted.bytes).toEqual(peer)
        expect(cloud.store.getPage(...pageKey)?.bytes).toEqual(initial)
    } finally {
        cloud.stop()
    }
})
