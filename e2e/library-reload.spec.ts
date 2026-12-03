import { expect, test, type BrowserContext } from '@playwright/test'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off' })

const DOC = 'b1240000-0000-1000-a124-000000000000'
const PAGE = 'b1230000-0000-1000-a123-000000000000'
const THUMB = `/api/documents/${DOC}/pages/${PAGE}/thumbnail`
const PROVIDER = 'pk_test_fixture'
const PAINT_TIMEOUT = 6_000

function observeCoverRevalidation(context: BrowserContext, origin: string) {
    let count = 0
    context.on('response', response => {
        if (response.url() === origin + THUMB && response.status() === 304 &&
            response.request().headers()['if-none-match']) count++
    })
    return () => count
}

/** Serve the real built SPA and real relay; only issuing the fake provider's
 * browser auth state and signing keys is synthetic. */
async function relay(mode: 'clerk' | 'password') {
    const root = join(import.meta.dirname, '..')
    const child = spawn(join(homedir(), '.bun/bin/bun'), ['--no-env-file', '--eval', `
        import { generateKeyPairSync, sign } from 'node:crypto'
        import { startCloud } from './apps/cloud/src/server.ts'
        const mode = ${JSON.stringify(mode)}
        if (mode === 'clerk') process.env.CLERK_SECRET_KEY = 'sk_test_synthetic_library_provider'
        else process.env.WEFT_PASSWORD = 'test-only-library-password'
        process.env.HOST = '127.0.0.1'
        const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
        const issuer = 'https://library-provider.example.invalid'
        function token(sub, age) {
            const now = Math.floor(Date.now() / 1000)
            const part = x => Buffer.from(JSON.stringify(x)).toString('base64url')
            const message = part({ alg: 'RS256', kid: 'test', typ: 'JWT' }) + '.' + part({
                iss: issuer, sub, sid: 'session-' + sub, nbf: now - 120, iat: now - 120, exp: now + age,
            })
            return message + '.' + sign('sha256', Buffer.from(message), privateKey).toString('base64url')
        }
        const cloud = startCloud({ port: 0, db: ':memory:', staticDir: 'apps/web/build',
            testClerkJwtKey: publicKey.export({ format: 'pem', type: 'spki' }).toString() })
        for (const owner of mode === 'clerk' ? ['alpha', 'beta'] : ['self']) {
            const doc = ${JSON.stringify(DOC)}, page = ${JSON.stringify(PAGE)}
            cloud.store.putDocuments(owner, JSON.stringify({ documents: [
                { id: doc, name: 'Notebook ' + owner, type: 'notebook', parent: '', pages: [{ id: page }] },
            ] }))
            if (owner !== 'beta') cloud.store.putThumbnail(owner, doc, page, Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAwsAAAAASUVORK5CYII=', 'base64'))
        }
        console.log('library-ready ' + JSON.stringify({ port: cloud.port, issuer,
            alpha: token('alpha', 500), beta: token('beta', 500), expired: token('alpha', -60) }))
    `], { cwd: root, env: {}, stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise<void>(resolve => {
        child.once('close', () => resolve())
        child.once('error', () => resolve())
    })
    const close = async () => { child.kill(); await exited }
    const lines = createInterface({ input: child.stdout })
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
        const info = await new Promise<{ port: number; issuer: string; alpha: string; beta: string; expired: string }>((resolve, reject) => {
            deadline = setTimeout(() => reject(new Error('Library relay did not start')), 10_000)
            lines.on('line', line => {
                if (line.startsWith('library-ready ')) resolve(JSON.parse(line.slice(14)))
            })
            void exited.then(() => reject(new Error('Library relay exited early')))
        })
        return { ...info, origin: 'http://127.0.0.1:' + info.port, close }
    } catch (error) {
        await close()
        throw error
    } finally {
        clearTimeout(deadline)
        lines.close()
        child.stdout.resume()
    }
}

function clerkChunk() {
    const dir = join(import.meta.dirname, '../apps/web/build/_app/immutable/chunks')
    const sdk = readdirSync(dir).find(name => name.endsWith('.js') &&
        /\bas Clerk,.*\bas ClerkAPIResponseError,/.test(readFileSync(join(dir, name), 'utf8')))
    if (!sdk) throw new Error('Expected the built app’s lazy Clerk chunk')
    return '/_app/immutable/chunks/' + sdk
}

/** Substitute the provider at the deferred SDK import, not the app's
 * auth/storage code. The browser uses the signed fixture bearer on real APIs. */
async function clerkFixture(context: BrowserContext, fixture: Awaited<ReturnType<typeof relay>>) {
    let provider = 'alpha' as 'alpha' | 'beta' | null
    let providerGate: Promise<void> | undefined
    let documentsGate: Promise<void> | undefined
    let socketGate: Promise<void> | undefined
    let holdDocumentsFor: 'alpha' | 'beta' | undefined
    let network = true
    let tokenMode: 'valid' | 'missing' | 'error' = 'valid'
    const cover304 = observeCoverRevalidation(context, fixture.origin)
    let heldProvider = 0
    let heldDocuments = 0
    const sdk = clerkChunk()
    await context.addInitScript(({ alpha, beta, provider }) => {
        localStorage.setItem('weft-clerk-pk', provider)
        Object.assign(window, { fixtureLibraryTokens: { alpha, beta } })
    }, { alpha: fixture.alpha, beta: fixture.beta, provider: PROVIDER })
    await context.route('**/*', async route => {
        const url = new URL(route.request().url())
        if (url.origin !== fixture.origin) return route.abort()
        if (url.pathname === sdk) return route.fulfill({
            contentType: 'application/javascript',
            body: `export class Clerk {
                listeners=new Set()
                async load() {
                    Object.assign(this, await (await fetch('/fixture/provider')).json())
                    window.fixtureLibraryClerk=this
                }
                selectFixtureAccount(owner) {
                    this.owner=owner
                    for(const fn of this.listeners) fn()
                }
                get user() { return this.owner ? {id:this.owner,username:this.owner,
                    primaryEmailAddress:{emailAddress:this.owner+'@example.invalid'}} : null }
                get session() { return this.owner ? {id:'session-'+this.owner, getToken:async()=>{
                    if (this.tokenMode==='error') throw new Error('Synthetic Clerk token refresh failure')
                    return this.tokenMode==='missing' ? null : window.fixtureLibraryTokens[this.owner]
                }} : null }
                addListener(fn) { this.listeners.add(fn); return ()=>this.listeners.delete(fn) }
                async signOut() {
                    await fetch('/fixture/logout', {method:'POST'})
                    this.owner=null
                    for(const fn of this.listeners) fn()
                }
            }`,
        })
        if (url.pathname === '/fixture/provider') {
            if (providerGate) { heldProvider++; await providerGate }
            if (!network) return route.abort('connectionfailed')
            return route.fulfill({ json: { owner: provider, tokenMode } })
        }
        if (url.pathname === '/fixture/logout') {
            provider = null
            return route.fulfill({ status: 204 })
        }
        if (url.pathname === '/api/ws-ticket' && socketGate) await socketGate
        if (url.pathname === '/api/documents' && documentsGate &&
            (!holdDocumentsFor || route.request().headers().authorization === 'Bearer ' + fixture[holdDocumentsFor])) {
            heldDocuments++
            await documentsGate
        }
        if (url.pathname.startsWith('/api/') && !network) return route.abort('connectionfailed')
        return route.continue()
    })
    return {
        setProvider(owner: typeof provider) { provider = owner },
        setTokenMode(mode: typeof tokenMode) { tokenMode = mode },
        setNetwork(value: boolean) { network = value },
        setSocketGate(gate: Promise<void>) { socketGate = gate },
        setGates(auth?: Promise<void>, docs?: Promise<void>, owner?: 'alpha' | 'beta') {
            providerGate = auth
            documentsGate = docs
            holdDocumentsFor = owner
        },
        counts: () => ({ cover304: cover304(), heldProvider, heldDocuments }),
    }
}

const stages = ['fresh', 'expired'] as const
for (const stage of stages) {
    test(`hard reload uses just the confirmed Clerk account's warm cover (${stage} bearer)`, async ({ page, context }) => {
        const fixture = await relay('clerk')
        const authGate = Promise.withResolvers<void>()
        const docsGate = Promise.withResolvers<void>()
        try {
            const mock = await clerkFixture(context, fixture)
            const notebook = page.getByRole('link', { name: /Notebook alpha/ })
            const picture = notebook.locator('img')
            const signOut = page.getByRole('button', { name: 'Sign out' })
            await page.goto(fixture.origin + '/library')
            await expect(picture).toBeVisible()
            await expect(signOut).toBeVisible()

            if (stage === 'expired') {
                await page.evaluate(({ value, publishableKey, relay }) => {
                    sessionStorage.setItem('weft-clerk-token', JSON.stringify({ value, publishableKey, relay }))
                }, { value: fixture.expired, publishableKey: PROVIDER, relay: fixture.origin })
            }
            mock.setGates(authGate.promise, docsGate.promise)
            const before = mock.counts()
            await page.reload({ waitUntil: 'domcontentloaded' })
            await expect.poll(() => mock.counts().heldProvider).toBeGreaterThan(before.heldProvider)
            await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible()
            await expect(page.getByText('Checking account…', { exact: true })).toHaveCount(0)
            await expect(signOut).toHaveCount(0)
            await expect(page.getByText('alpha@example.invalid', { exact: true })).toHaveCount(0)
            if (stage === 'expired') {
                await expect(page.getByRole('status').filter({ hasText: 'Loading notebooks' })).toBeVisible()
                await expect(notebook).toHaveCount(0)
                expect(mock.counts().heldDocuments).toBe(before.heldDocuments)
            } else await expect(picture).toBeVisible({ timeout: PAINT_TIMEOUT })

            authGate.resolve()
            await expect(signOut).toBeVisible()
            await expect.poll(() => mock.counts().heldDocuments).toBeGreaterThan(before.heldDocuments)
            // The relay list is still held: both title and image must come from
            // the local cache, and the relay confirms the old PNG via 304.
            await expect(picture).toBeVisible({ timeout: PAINT_TIMEOUT })
            await expect.poll(() => mock.counts().cover304).toBeGreaterThan(before.cover304)
        } finally {
            authGate.resolve()
            docsGate.resolve()
            await fixture.close()
        }
    })
}

test('a warm cover paints and revalidates even if the initial socket is slow', async ({ page, context }) => {
    const fixture = await relay('clerk')
    const socket = Promise.withResolvers<void>()
    try {
        const mock = await clerkFixture(context, fixture)
        await page.goto(fixture.origin + '/library')
        const cover = page.getByRole('link', { name: /Notebook alpha/ }).locator('img')
        await expect(cover).toBeVisible()
        const baseline = mock.counts().cover304
        mock.setSocketGate(socket.promise)
        await page.reload()
        await expect(cover).toBeVisible()
        // No socket yet: the grace still has a finite timeout for validation.
        await expect.poll(() => mock.counts().cover304).toBeGreaterThan(baseline)
        const afterFallback = mock.counts().cover304
        socket.resolve()
        // Opening after that real gap must still run one catch-up validation.
        await expect.poll(() => mock.counts().cover304).toBeGreaterThan(afterFallback)
        await expect(cover).toBeVisible()
    } finally {
        socket.resolve()
        await fixture.close()
    }
})

test('initial cover misses, document changes and reconnects still refresh covers', async ({ page, context }) => {
    const fixture = await relay('clerk')
    const firstSocket = Promise.withResolvers<void>()
    const reconnect = Promise.withResolvers<void>()
    try {
        const mock = await clerkFixture(context, fixture)
        mock.setProvider('beta')
        mock.setSocketGate(firstSocket.promise)
        await page.addInitScript(() => {
            const NativeSocket = WebSocket
            window.WebSocket = class extends NativeSocket {
                constructor(...args: ConstructorParameters<typeof WebSocket>) {
                    super(...args)
                    Object.assign(window, { disconnectFixtureSocket: () => this.close() })
                }
            }
        })
        const request = await Promise.all([
            page.waitForResponse(r => r.url().endsWith(THUMB) && r.status() === 204),
            page.goto(fixture.origin + '/library'),
        ])
        expect(request[0].request().headers()['if-none-match']).toBeUndefined()
        const cover = page.getByRole('link', { name: /Notebook beta/ }).locator('img')
        await expect(cover).toHaveCount(0)

        const authorization = 'Bearer ' + fixture.beta
        const upload = async (png: string) => {
            const result = await fetch(fixture.origin + THUMB, {
                method: 'PUT', headers: { authorization, 'content-type': 'image/png' },
                body: Buffer.from(png, 'base64'),
            })
            expect(result.ok).toBe(true)
        }
        await upload('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgsPQEAAC/AIO6oa2NAAAAAElFTkSuQmCC')
        firstSocket.resolve()
        await expect(cover).toHaveJSProperty('naturalWidth', 1)
        const beforeUpdate = await cover.getAttribute('src')
        await upload('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4b+kJAAO8AYLQqderAAAAAElFTkSuQmCC')
        const update = await fetch(fixture.origin + '/api/documents', {
            method: 'PUT', headers: { authorization, 'content-type': 'application/json' },
            body: JSON.stringify({ documents: [{ id: DOC, name: 'Notebook beta edited',
                parent: '', type: 'notebook', lastModified: Date.now(), pages: [{ id: PAGE }] }] }),
        })
        expect(update.ok).toBe(true)
        await expect(cover).not.toHaveAttribute('src', beforeUpdate!)
        await expect(cover).toHaveJSProperty('naturalWidth', 1)

        const beforeReconnect = await cover.getAttribute('src')
        mock.setSocketGate(reconnect.promise)
        await page.evaluate(() => (window as Window & {
            disconnectFixtureSocket: () => void
        }).disconnectFixtureSocket())
        await upload('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNosPQEAAI/AQO+5m7/AAAAAElFTkSuQmCC')
        reconnect.resolve()
        await expect(cover).not.toHaveAttribute('src', beforeReconnect!)
        await expect(cover).toHaveJSProperty('naturalWidth', 1)

        const missingCoverPage = crypto.randomUUID()
        const missingCover = page.waitForResponse(response =>
            response.url().endsWith(`/${missingCoverPage}/thumbnail`) && response.status() === 204,
        )
        const changeCover = await fetch(fixture.origin + '/api/documents', {
            method: 'PUT', headers: { authorization, 'content-type': 'application/json' },
            body: JSON.stringify({ documents: [{ id: DOC, name: 'Notebook beta edited',
                parent: '', type: 'notebook', lastModified: Date.now() + 1, coverPage: missingCoverPage,
                pages: [{ id: PAGE }, { id: missingCoverPage }] }] }),
        })
        expect(changeCover.ok).toBe(true)
        await missingCover
        await expect(cover).toHaveCount(0)
    } finally {
        firstSocket.resolve()
        reconnect.resolve()
        await fixture.close()
    }
})

for (const mode of ['missing', 'error'] as const) {
    test(`provider-confirmed owner keeps its warm cover when token refresh is ${mode}`, async ({ page, context }) => {
        const fixture = await relay('clerk')
        const docsGate = Promise.withResolvers<void>()
        try {
            const mock = await clerkFixture(context, fixture)
            const alpha = page.getByRole('link', { name: /Notebook alpha/ })
            await page.goto(fixture.origin + '/library')
            await expect(alpha.locator('img')).toBeVisible()
            await page.evaluate(({ value, publishableKey, relay }) =>
                sessionStorage.setItem('weft-clerk-token', JSON.stringify({ value, publishableKey, relay })),
                { value: fixture.expired, publishableKey: PROVIDER, relay: fixture.origin })
            mock.setTokenMode(mode)
            mock.setGates(undefined, docsGate.promise)
            await page.reload()
            await expect(alpha.locator('img')).toBeVisible()
            await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
            expect(mock.counts().heldDocuments).toBe(0)
            await page.getByRole('button', { name: 'Sign out' }).click()
            await expect(page.getByText('Sign in to see your notebooks')).toBeVisible()
            await expect(alpha).toHaveCount(0)
        } finally {
            docsGate.resolve()
            await fixture.close()
        }
    })
}

test('hard reload cannot paint another Clerk account’s title or thumbnail, nor an expired offline cache', async ({ page, context }) => {
    const fixture = await relay('clerk')
    const authGate = Promise.withResolvers<void>()
    try {
        const mock = await clerkFixture(context, fixture)
        const alpha = page.getByRole('link', { name: /Notebook alpha/ })
        await page.goto(fixture.origin + '/library')
        await expect(alpha.locator('img')).toBeVisible()
        await page.getByRole('button', { name: 'Sign out' }).click()
        await expect(page.getByText('Sign in to see your notebooks')).toBeVisible()
        await expect(alpha).toHaveCount(0)
        mock.setProvider('beta')
        const other = await context.newPage()
        await other.goto(fixture.origin)
        await other.evaluate(({ relay, provider, issuer, value }) => {
            // Account selection is the existing cross-tab sign-in record.
            localStorage.setItem(`weft-clerk-active/${encodeURIComponent(relay)}/${encodeURIComponent(provider)}`,
                JSON.stringify(['clerk', issuer, 'beta']))
            sessionStorage.setItem('weft-clerk-token', JSON.stringify({ value, publishableKey: provider, relay }))
        }, { relay: fixture.origin, provider: PROVIDER, issuer: fixture.issuer, value: fixture.beta })
        await other.close()
        mock.setGates(authGate.promise)
        const before = mock.counts()
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect.poll(() => mock.counts().heldProvider).toBeGreaterThan(before.heldProvider)
        await expect(page.getByText('Checking account…', { exact: true })).toHaveCount(0)
        await expect(alpha).toHaveCount(0)
        await expect(page.getByText('alpha@example.invalid', { exact: true })).toHaveCount(0)
        authGate.resolve()
        const beta = page.getByRole('link', { name: /Notebook beta/ })
        await expect(beta).toBeVisible()
        await expect(beta.locator('img')).toHaveCount(0) // same doc/page IDs, beta really has no cover
        await expect(page.getByText('beta@example.invalid', { exact: true })).toBeVisible()

        await page.evaluate(() => sessionStorage.removeItem('weft-clerk-token'))
        mock.setNetwork(false)
        await page.reload()
        await expect(page.getByText(/Sign in to see your notebooks|Couldn’t load your notebooks/)).toBeVisible()
        await expect(alpha).toHaveCount(0)
        await expect(beta).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Sign out' })).toHaveCount(0)
    } finally {
        authGate.resolve()
        await fixture.close()
    }
})

test('the first upgraded Clerk load does not read a legacy cache without tenant identity', async ({ page, context }) => {
    const fixture = await relay('clerk')
    const docsGate = Promise.withResolvers<void>()
    try {
        const mock = await clerkFixture(context, fixture)
        mock.setGates(undefined, docsGate.promise)
        await page.goto(fixture.origin + '/api/health')
        await page.evaluate(async ({ relay, value, issuer, provider, doc, sheet, thumbnail }) => {
            localStorage.setItem(`weft-clerk-active/${encodeURIComponent(relay)}/${encodeURIComponent(provider)}`,
                JSON.stringify(['clerk', issuer, 'alpha']))
            sessionStorage.setItem('weft-clerk-token', JSON.stringify({ value, publishableKey: provider, relay }))
            const oldScope = encodeURIComponent(JSON.stringify([relay, 'clerk:alpha']))
            localStorage.setItem('weft-docs-cache/' + oldScope, JSON.stringify([
                { id: doc, name: 'Unattributed legacy title', parent: '', type: 'notebook', pages: [{ id: sheet }] },
            ]))
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.open('weft', 1)
                request.onupgradeneeded = () => { request.result.createObjectStore('pages') }
                request.onerror = () => reject(request.error)
                request.onsuccess = () => {
                    const db = request.result
                    const tx = db.transaction('pages', 'readwrite')
                    const state = tx.objectStore('pages')
                    state.put(new Uint8Array([1]), `thumb/${oldScope}/${thumbnail}`)
                    state.put(new TextEncoder().encode('{"etag":"old-unattributed-cover"}'),
                        `thumbmeta/${oldScope}/${thumbnail}`)
                    tx.onabort = () => { db.close(); reject(tx.error) }
                    tx.oncomplete = () => { db.close(); resolve() }
                }
            })
        }, { relay: fixture.origin, value: fixture.alpha, issuer: fixture.issuer, provider: PROVIDER,
            doc: DOC, sheet: PAGE, thumbnail: THUMB })
        await page.goto(fixture.origin + '/library')
        await expect.poll(() => mock.counts().heldDocuments).toBeGreaterThan(0)
        await expect(page.getByText('Unattributed legacy title')).toHaveCount(0)
        await expect(page.getByText('Loading notebooks…')).toBeVisible()
        const cover = page.waitForRequest(r => r.url().endsWith(THUMB))
        docsGate.resolve()
        expect((await cover).headers()['if-none-match']).toBeUndefined()
        await expect(page.getByRole('link', { name: /Notebook alpha/ }).locator('img')).toBeVisible()
    } finally {
        docsGate.resolve()
        await fixture.close()
    }
})

test('an old in-flight first library request cannot clear or seed the next account’s view', async ({ page, context }) => {
    const fixture = await relay('clerk')
    const oldRequest = Promise.withResolvers<void>()
    try {
        const mock = await clerkFixture(context, fixture)
        mock.setGates(undefined, oldRequest.promise, 'alpha')
        await page.goto(fixture.origin + '/library')
        await expect.poll(() => mock.counts().heldDocuments).toBeGreaterThan(0)
        const oldCompleted = page.waitForResponse(r => r.url().endsWith('/api/documents') &&
            r.request().headers().authorization === 'Bearer ' + fixture.alpha)
        mock.setProvider('beta')
        await page.evaluate(({ issuer, provider, relay }) => {
            localStorage.setItem(`weft-clerk-active/${encodeURIComponent(relay)}/${encodeURIComponent(provider)}`,
                JSON.stringify(['clerk', issuer, 'beta']))
            const fixtureWindow = window as Window & {
                fixtureLibraryClerk: { selectFixtureAccount(owner: string): void }
            }
            fixtureWindow.fixtureLibraryClerk.selectFixtureAccount('beta')
        }, { issuer: fixture.issuer, provider: PROVIDER, relay: fixture.origin })
        const beta = page.getByRole('link', { name: /Notebook beta/ })
        await expect(beta).toBeVisible()
        oldRequest.resolve()
        const oldResponse = await oldCompleted
        expect(oldResponse.ok()).toBe(true)
        await oldResponse.finished()
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        await expect(beta).toBeVisible()
        await expect(page.getByText('beta@example.invalid', { exact: true })).toBeVisible()
        await expect(page.getByRole('link', { name: /Notebook alpha/ })).toHaveCount(0)
        await expect(page.getByText('Sign in to see your notebooks')).toHaveCount(0)
        expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('weft-docs-cache/'))
            .map(k => localStorage.getItem(k)).some(raw => raw?.includes('Notebook alpha')))).toBe(false)
    } finally {
        oldRequest.resolve()
        await fixture.close()
    }
})

test('password self-host reload keeps its warm cover without waiting for the relay', async ({ page, context }) => {
    const fixture = await relay('password')
    let rekeyed: Awaited<ReturnType<typeof relay>> | undefined
    const docsGate = Promise.withResolvers<void>()
    let hold = false
    let heldDocuments = 0
    const cover304 = observeCoverRevalidation(context, fixture.origin)
    try {
        const login = await fetch(fixture.origin + '/api/login', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'test-only-library-password' }),
        })
        expect(login.ok).toBe(true)
        const { token } = await login.json()
        await context.route('**/*', async route => {
            const url = new URL(route.request().url())
            if (url.origin !== fixture.origin) return route.abort()
            if (url.pathname === '/api/documents' && hold) { heldDocuments++; await docsGate.promise }
            return route.continue()
        })
        const cover = page.getByRole('link', { name: /Notebook self/ }).locator('img')
        const sessionKey = 'weft-selfhost-jwt/' + encodeURIComponent(fixture.origin)
        await page.goto(fixture.origin + '/api/health')
        await page.evaluate(({ sessionKey, token }) => {
            localStorage.setItem('weft-clerk-pk', '')
            localStorage.setItem(sessionKey, token)
        }, { sessionKey, token })
        await page.goto(fixture.origin + '/library')
        await expect(cover).toBeVisible()
        const before = cover304()
        hold = true
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect.poll(() => heldDocuments).toBeGreaterThan(0)
        await expect(cover).toBeVisible()
        await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
        await expect.poll(cover304).toBeGreaterThan(before)

        docsGate.resolve()
        rekeyed = await relay('password')
        const wrongLogin = await fetch(rekeyed.origin + '/api/login', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'test-only-library-password' }),
        })
        expect(wrongLogin.ok).toBe(true)
        // A real JWT issued under another key exercises actual relay refusal,
        // equivalent to seeing an old JWT after rotating the relay secret.
        await page.evaluate(({ sessionKey, token }) => localStorage.setItem(sessionKey, token),
            { sessionKey, token: (await wrongLogin.json()).token })
        const refusal = page.waitForResponse(r => r.url().endsWith('/api/documents') && r.status() === 401)
        await page.reload()
        await refusal
        await expect(page.getByText('Sign in to see your notebooks')).toBeVisible()
        await expect(page.getByRole('button', { name: /Go to sign in/ })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Sign out' })).toHaveCount(0)
        await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' })))
        await expect(page.getByRole('button', { name: /Go to sign in/ })).toBeVisible()
        await expect(cover).toHaveCount(0)
        expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('weft-docs-cache/')))).toBe(false)
    } finally {
        docsGate.resolve()
        await rekeyed?.close()
        await fixture.close()
    }
})
