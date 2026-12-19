import { identity, save } from "./pack-fixture";
import { libraryId, feed } from "./relay-fixture";
import { testDatabase } from "./postgres";
/**
 * #29 self-host auth: the shared-password login path (WEFT_PASSWORD) — exchange
 * the password for an HS256 session JWT, which then authenticates API calls.
 * Previously untested (the riskiest auth branch); this exercises it end-to-end.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { startCloud, type CloudServer } from '../src/server'

const environment = ['WEFT_PASSWORD', 'CLERK_SECRET_KEY', 'WEFT_JWT_SECRET', 'HOST', 'WEFT_BACKUP_DIR']
    .map(key => [key, process.env[key]] as const)
const root = mkdtempSync(tmpdir() + '/weft-auth-')
const PASSWORD = 'correct horse battery staple'

let server: CloudServer
let base: string

let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => {
  database = await testDatabase();
    process.env.WEFT_PASSWORD = PASSWORD
    delete process.env.CLERK_SECRET_KEY
    delete process.env.WEFT_JWT_SECRET
    process.env.HOST = '127.0.0.1'
    process.env.WEFT_BACKUP_DIR = root + '/backups'
    server  = await startCloud({ port: 0, db: database.url })
    base = `http://127.0.0.1:${server.port}`
})
test('an embedded relay leaves the service backup directory alone', () => {
    expect(existsSync(root + '/backups')).toBe(false)
})
afterAll(async () => {
    await server.stop();
  await database.close();
    rmSync(root, { recursive: true, force: true })
    for (const [key, value] of environment) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
})

test('the health probe advertises password (self-host) login mode', async () => {
    const r = await fetch(`${base}/api/health`)
    expect(r.ok).toBe(true)
    expect((await r.json()).authMode).toBe('password')
})

test('a listener keeps the auth mode it started with', async () => {
    delete process.env.WEFT_PASSWORD
    try {
        const local = await startCloud({ db:database.url, port: 0, testLocal: true })
        try {
            process.env.WEFT_PASSWORD = PASSWORD
            const login = await fetch(`http://127.0.0.1:${local.port}/api/login`, {
                method: 'POST', body: JSON.stringify({ password: PASSWORD }),
            })
            expect(login.status).toBe(404)
        } finally {
            await local.stop();
        }
    } finally { process.env.WEFT_PASSWORD = PASSWORD }
})

test('the wrong password is rejected with 401', async () => {
    const r = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
    })
    expect(r.status).toBe(401)
})

test('the correct password returns a session token that authenticates API calls', async () => {
    const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
    })
    expect(login.ok).toBe(true)
    const { token } = (await login.json()) as { token: string }
    expect(typeof token).toBe('string')
    expect(token.split('.')).toHaveLength(3) // header.payload.sig

    // the token authenticates a real API call
    const keys = await fetch(`${base}/api/keys`, {
        headers: { authorization: `Bearer ${token}` },
    })
    expect(keys.ok).toBe(true)
    expect(await keys.json()).toMatchObject({ encryptedOnly: true, encryptedSync: true, keys: [] })
})

test('a request with no/garbage token is unauthorized', async () => {
    expect((await fetch(`${base}/api/keys`)).status).toBe(401)
    const bad = await fetch(`${base}/api/keys`, {
        headers: { authorization: 'Bearer not.a.jwt' },
    })
    expect(bad.status).toBe(401)
})

test('a token signed with a different secret is rejected (tamper/forge guard)', async () => {
    // a structurally valid JWT signed with the wrong secret must not pass
    const { signSelfHostToken } = await import('../src/auth')
    const forged = await signSelfHostToken('a-different-secret')
    const r = await fetch(`${base}/api/keys`, {
        headers: { authorization: `Bearer ${forged}` },
    })
    expect(r.status).toBe(401)
})

test('dev-token impersonation is refused when self-host auth is configured', async () => {
    // even if a stray CLOUD_DEV_USER leaks in, real auth disables the dev path
    const r = await fetch(`${base}/api/keys`, {
        headers: { authorization: 'Bearer dev:someone' },
    })
    expect(r.status).toBe(401)
})

test('an encrypted relay stays encrypted after a PostgreSQL restart', async () => {
    await using db = await testDatabase()
    await expect(startCloud({ port: 0, db: ':memory:' })).rejects.toThrow('persistent database')
    const initial = await startCloud({ port: 0, db: db.url })
    const first = await initial.store.getOrCreateJwtSecret()
    await initial.stop()
    const restored = await startCloud({ port: 0, db: db.url })
    expect(await restored.store.getOrCreateJwtSecret()).toBe(first)
    try {
        const origin = `http://127.0.0.1:${restored.port}`
            const login = await fetch(origin + '/api/login', {
                method: 'POST', body: JSON.stringify({ password: PASSWORD }),
            })
            const headers = { authorization: 'Bearer ' + (await login.json()).token }
            for (const path of ['/api/keys', '/api/pair', '/api/documents', '/api/ws-ticket', '/ws']) {
                const r = await fetch(origin + path, { method: 'POST', headers })
                expect(r.status).toBe(404)
            }
            const pair = await fetch(origin + '/api/pair/encrypted', { method: 'POST', headers })
            expect((await pair.json()).token).toStartWith('che_')
    } finally { await restored.stop() }
})

test('a signed-in session can pair, list and revoke scoped credentials', async () => {
    const login = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) })
    const session = { authorization: 'Bearer ' + (await login.json()).token }
    const path = '/api/encrypted/v3/' + 'a'.repeat(32) + '/inventory'
    const get = (url: string, headers: Record<string, string>) => fetch(base + url, { headers })
    for (const device of [true, false]) {
        const label = device ? 'tablet' : 'script'
        const issue = device ? '/api/pair/encrypted' : '/api/keys/encrypted'
        const list = device ? '/api/devices' : '/api/keys'
        const response = await fetch(base + issue, { method: 'POST', headers: session, body: JSON.stringify({ label }) })
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        const issued = await response.json()
        const value = device ? issued.token : issued.key
        expect(value).toStartWith(device ? 'che_' : 'chs_')
        const granted = { [device ? 'x-device-token' : 'x-api-key']: value }
        expect((await get(path, granted)).status).toBe(200)
        expect((await get(list, granted)).status).toBe(401)
        expect((await fetch(base + issue, { method: 'POST', headers: granted })).status).toBe(401)
        const inventory = await (await get(list, session)).json()
        expect(JSON.stringify(inventory)).not.toContain(value)
        const [item] = device ? inventory.devices : inventory.keys
        expect(item).toMatchObject({ label, preview: value.slice(0, 12) + '…' + value.slice(-4) })
        expect(item.lastUsedAt).toBeGreaterThan(0)
        const revoke = () => fetch(base + list + '/' + item.id, { method: 'DELETE', headers: session })
        expect((await revoke()).status).toBe(200)
        expect((await revoke()).status).toBe(404)
        expect((await get(path, granted)).status).toBe(401)
    }
})

test('retired routes stay unavailable even to a signed-in owner', async () => {
    const login = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) })
    const headers = { authorization: 'Bearer ' + (await login.json()).token }
    for (const path of ['/api/documents', '/api/documents-with-catalogue', '/api/documents/new',
        '/api/documents/import', '/api/documents/book/pages/page/rm', '/api/documents/book/pages/page/ops',
        '/api/documents/book/pages/page/snapshot', '/api/telemetry/failures', '/api/recovery/notebook',
        '/api/library/move', '/api/pair', '/api/sync-window', '/api/invite', '/ws']) {
        for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
            const response = await fetch(base + path, { method, headers })
            expect(response.status).toBe(404)
        }
    }
    expect(await server.store.usageTotal('self')).toBe(0)
})

test('session bearer supports origin-less reports and atomic sync, never a supplied cross-origin mismatch', async () => {
    const login = await fetch(base + '/api/login', {method:'POST', body:JSON.stringify({password:PASSWORD})})
    const headers = {authorization:'Bearer ' + (await login.json()).token}
    const url = base + '/api/encrypted/v3/commit'
    const writer = identity()
    const packet = save(writer, libraryId, 1)
    const body = JSON.stringify({items:[{stream:libraryId,tag:null,save:packet}]})
    expect((await fetch(url, {method:'POST',headers:{...headers,origin:'https://other.invalid'},body})).status).toBe(403)
    expect((await fetch(url, {method:'POST',headers,body})).status).toBe(200)
    expect((await fetch(base + feed + '/status', {headers})).status).toBe(200)
    expect((await fetch(base + feed + '/status', {headers:{...headers,origin:'null'}})).status).toBe(403)
    expect((await fetch(base + feed + '/checkpoints', {method:'POST',headers,body:'{}'})).status).toBe(400)
})
