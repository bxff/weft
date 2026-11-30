import { expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RmDocument } from '@weft/rm-format'
import { encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { SNAPSHOT_KEEP } from '../src/store'

test('scoped exact snapshot retry never duplicates, survives pruning safely, and refuses replacement relay history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-exact-snapshot-'))
    const db = join(dir, 'data.sqlite')
    const old = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    let cloud = startCloud({ port: 0, db })
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const user = { authorization: 'Bearer dev:image-publisher' }
    const endpoint = `/api/documents/${doc}/pages/${page}/snapshot`
    const call = (path: string, init?: RequestInit) => fetch(`http://localhost:${cloud.port}${path}`, init)
    const packet = encodeSnapshot(RmDocument.empty(crypto.randomUUID()).serialize(), { shapes: [] })
    const before = async () => call(endpoint, { headers: user })
    try {
        const pairing = await call('/api/pair', {
            method: 'POST', headers: { ...user, 'content-type': 'application/json' }, body: '{"label":"snapshot test"}',
        })
        expect(pairing.ok).toBe(true)
        const device = { 'x-device-token': (await pairing.json()).token, 'content-type': 'application/json' }
        const enrolled = await call('/api/documents', { method: 'PUT', headers: device, body: JSON.stringify({
            documents: [{ id: doc, name: 'scope', parent: '', type: 'notebook', pages: [{ id: page }] }],
        }) })
        expect(enrolled.ok).toBe(true)
        const initial = await before()
        const archive = cloud.store.backup(join(dir, 'archive'))
        const epoch = initial.headers.get('x-weft-snapshot-authority')!
        expect(epoch).toBeTruthy()
        const exact = {
            ...user, 'x-weft-snapshot-authority': epoch, 'x-weft-publication-id': crypto.randomUUID(),
            'x-weft-publication-base': initial.headers.get('x-snapshot-seq') ?? '0',
        }
        const put = (headers = exact, body = packet) => call(`${endpoint}-once`, { method: 'PUT', headers, body })
        const accepted = await put()
        expect(accepted.status).toBe(200)
        const acceptedJson = await accepted.json()
        expect(await (await put()).json()).toEqual(acceptedJson)
        expect((await before()).headers.get('x-snapshot-seq')).toBe(String(acceptedJson.seq))
        const otherBytes = encodeSnapshot(RmDocument.empty(crypto.randomUUID()).serialize(), { shapes: [], tombstones: { 'shape:a': { ts: 1, actor: 'b' } } })
        expect((await put(exact, otherBytes)).status).toBe(409)
        expect((await put({ ...exact, authorization: 'Bearer dev:different-account' })).status).toBe(409)
        for (let index = 0; index <= SNAPSHOT_KEEP; index++) {
            const previous = await before()
            const next = await put({ ...exact, 'x-weft-publication-id': crypto.randomUUID(),
                'x-weft-publication-base': previous.headers.get('x-snapshot-seq')! })
            expect(next.ok).toBe(true)
        }
        const head = (await before()).headers.get('x-snapshot-seq')
        expect((await put()).status).toBe(409)
        expect((await before()).headers.get('x-snapshot-seq')).toBe(head)
        cloud.stop()
        cloud = startCloud({ port: 0, db })
        expect((await before()).headers.get('x-weft-snapshot-authority')).not.toBe(epoch)
        expect((await put({ ...exact, 'x-weft-publication-base': head! })).status).toBe(409)
        expect((await before()).headers.get('x-snapshot-seq')).toBe(head)

        // Restore the backup from before the accepted packet. The base
        // again matches, which would be dangerous without new authority.
        cloud.stop()
        const restoredDb = join(dir, 'restore.sqlite')
        cpSync(join(archive, 'weft.db'), restoredDb)
        cpSync(join(archive, 'files'), `${restoredDb}-files`, { recursive: true })
        cloud = startCloud({ port: 0, db: restoredDb })
        expect((await before()).status).toBe(204)
        expect((await put()).status).toBe(409)
        expect((await before()).status).toBe(204)
    } finally {
        cloud.stop()
        if (old === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = old
        rmSync(dir, { force: true, recursive: true })
    }
})
