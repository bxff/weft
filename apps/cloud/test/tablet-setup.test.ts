import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCloud } from '../src/server'

test('tablet setup reports only the signed-in account and survives relay restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-tablet-setup-'))
    const db = join(dir, 'cloud.db')
    const formerDev = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    let server = startCloud({ port: 0, db })
    const call = (path: string, init?: RequestInit) => fetch(`http://localhost:${server.port}${path}`, init)
    const owner = { authorization: 'Bearer dev:setup-owner' }
    const status = (headers?: Record<string, string>) => call('/api/tablet-setup', { headers })
    try {
        expect((await status()).status).toBe(401)
        expect(await (await status(owner)).json()).toEqual({ state: 'not-started', active: false })
        const pair = await call('/api/pair', { method: 'POST', headers: owner, body: '{}' })
        expect(pair.status).toBe(200)
        const { token } = await pair.json()
        const waiting = await status(owner)
        expect(waiting.headers.get('cache-control')).toBe('no-store')
        expect(await waiting.json()).toEqual({ state: 'waiting', active: false })
        const key = await call('/api/keys', { method: 'POST', headers: owner, body: '{}' })
        expect(key.status).toBe(200)
        expect((await status({ 'x-api-key': (await key.json()).key })).status).toBe(403)

        // A successful tablet request proves contact, not that any file uploaded.
        const device = { 'x-device-token': token }
        expect((await status(device)).status).toBe(403)
        expect((await call('/api/sync-exclusions', { headers: device })).status).toBe(200)
        expect(await (await status(owner)).json()).toEqual({ state: 'contacted', active: true })
        expect(await (await status({ authorization: 'Bearer dev:setup-other' })).json()).toEqual({
            state: 'not-started', active: false,
        })

        server.store.db.run('UPDATE device_tokens SET id=NULL WHERE token=?', [token])
        server.stop()
        server = startCloud({ port: 0, db })
        expect(await (await status(owner)).json()).toEqual({ state: 'contacted', active: false })

        const listed = await call('/api/devices', { headers: owner })
        const { devices } = await listed.json()
        expect(devices[0].id).toBeString()
        expect((await call(`/api/devices/${devices[0].id}`, { method: 'DELETE', headers: owner })).status).toBe(200)
        expect(await (await status(owner)).json()).toEqual({ state: 'not-started', active: false })
    } finally {
        server.stop()
        if (formerDev === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = formerDev
        rmSync(dir, { recursive: true, force: true })
    }
})
