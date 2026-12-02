import { expect, test } from 'bun:test'
import { RmDocument } from '@weft/rm-format'
import { encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'

const user = 'tablet-lineage'
const doc = 'a1111111-1111-4111-a111-111111111111'
const page = 'a2222222-2222-4222-a222-222222222222'
const native = RmDocument.empty('a3333333-3333-4333-a333-333333333333').serialize()
const file = 'photo.png'
const path = `/api/documents/${doc}/pages/${page}/assets`
const assetKey = [user, doc, page, file] as const
const digest = (bytes: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const first = Uint8Array.of(1, 2, 3)
const second = Uint8Array.of(4, 5, 6)
const third = Uint8Array.of(7, 8, 9)

type AssetHead = { generation: number; token: string }
type Catalogue = { assetLineage: { current: AssetHead; fingerprint: string | null; legacyMatches: boolean } }

function fixture(initial: Uint8Array) {
    const cloud = startCloud({ db: ':memory:', port: 0 })
    const token = cloud.store.mintDeviceToken(user, 'tablet')
    cloud.store.putSnapshot(user, doc, page, encodeSnapshot(native, { shapes: [] }))
    cloud.store.recordOpChange(user, doc, page, 'editor')
    cloud.store.putAsset(...assetKey, initial)
    const revision = cloud.store.reconstructDevicePage(user, doc, page).revision
    const request = (url: string, init: RequestInit = {}, credential = token) => {
        const headers = new Headers(init.headers)
        headers.set('x-device-token', credential)
        return cloud.fetch(new Request('http://localhost' + url, { ...init, headers }))
    }
    const catalogue = (assurance: Record<string, string> = {}, credential = token) => request(path + '?live-rm-proof=1', {
        headers: { 'x-weft-asset-lineage': '1', 'x-base-revision': revision,
            'x-weft-native-base-sha256': digest(native), ...assurance },
    }, credential)
    return { ...cloud, catalogue, request }
}

test('same native bytes cannot certify a photo from an unrelated asset history', async () => {
    const current = fixture(first)
    const restored = fixture(second)
    try {
        const original = await current.catalogue()
        expect(original.status).toBe(200)
        const { assetLineage: { current: accepted } } = await original.json() as Catalogue
        current.store.putAsset(...assetKey, second)
        current.store.putAsset(...assetKey, third)
        const healthy = await current.catalogue({ 'x-weft-asset-base': accepted.token })
        expect(healthy.status).toBe(200)
        expect((await healthy.json() as Catalogue).assetLineage.current.generation).toBe(accepted.generation + 2)
        const refused = await restored.catalogue({ 'x-weft-asset-base': accepted.token })
        expect(refused.status).toBe(412)
        expect(await refused.json()).not.toHaveProperty('files')
        expect(restored.store.getAsset(...assetKey)).toEqual(second)
    } finally {
        current.stop()
        restored.stop()
    }
})

test('a guarded tablet replacement certifies its asset head before acknowledging it', async () => {
    const current = fixture(first)
    try {
        const fingerprint = digest(JSON.stringify([[file, digest(first)]]))
        const headers = { 'if-match': '"' + digest(first) + '"', 'x-weft-asset-fingerprint': fingerprint }
        const route = path + '/' + file + '/replace-with-lineage'
        const wrong = await current.request(route, {
            method: 'PUT', body: Buffer.from(second),
            headers: { ...headers, 'x-weft-asset-fingerprint': digest('wrong') },
        })
        expect(wrong.status).toBe(412)
        expect(current.store.getAsset(...assetKey)).toEqual(first)
        const accepted = await current.request(route, { method: 'PUT', body: Buffer.from(second), headers })
        expect(accepted.status).toBe(200)
        expect(accepted.headers.get('x-weft-asset-lineage')).toBe('1')
        const { assetHead } = await accepted.json() as { assetHead: AssetHead }
        const retry = await current.request(route, { method: 'PUT', body: Buffer.from(second), headers })
        expect(await retry.json()).toMatchObject({ assetHead })
        const later = await current.catalogue({ 'x-weft-asset-fingerprint': fingerprint })
        expect((await later.json() as Catalogue).assetLineage).toMatchObject({
            current: assetHead, legacyMatches: true, fingerprint,
        })
        const catalog = await current.catalogue({ 'x-weft-asset-base': assetHead.token })
        expect(catalog.status).toBe(200)
        // The first accepted response may be lost before the tablet learns a token.
        for (let i = 0; i < 40; i++) {
            current.store.putAsset(user, doc, page, `skipped-${i}.png`, Uint8Array.of(i))
        }
        const unobserved = current.store.mintDeviceToken(user, 'other tablet')
        const sameUpload = { method: 'PUT', body: Buffer.from(second), headers }
        expect((await current.request(route, sameUpload, unobserved)).status).toBe(412)
        const resumed = await current.request(route, sameUpload)
        expect(resumed.status).toBe(200)
        expect((await resumed.json() as { assetHead: AssetHead }).assetHead.generation).toBe(assetHead.generation + 40)
    } finally {
        current.stop()
    }
})

test('paired asset observations survive ordinary edits beyond short catalogue history', async () => {
    const current = fixture(first)
    try {
        const initial = await current.catalogue()
        const { assetLineage: { current: observed } } = await initial.json() as Catalogue
        const sibling = current.store.mintDeviceToken(user, 'different tablet')
        for (let i = 0; i < 40; i++) {
            current.store.putAsset(user, doc, page, `later-${i}.png`, Uint8Array.of(i))
        }
        const evidence = { 'x-weft-asset-base': observed.token }
        const held = await current.catalogue(evidence, sibling)
        expect(held.status).toBe(412)
        const advanced = await current.catalogue(evidence)
        expect(advanced.status).toBe(200)
        expect((await advanced.json() as Catalogue).assetLineage.current.generation)
            .toBe(observed.generation + 40)
    } finally {
        current.stop()
    }
})
