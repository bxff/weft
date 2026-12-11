import { expect, test, type Page } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RmDocument, createRootText, insertText, writeBlocks } from '../packages/rm-format/src'
import { encodeSnapshot } from '../packages/sync-engine/src/snapshot'
import { startTestRelay } from './test-relay'

test.skip(process.env.PUBLIC_CLERK_SCOPED_NOTEBOOKS !== '1' || process.env.PUBLIC_GUARDED_SAVES === '1',
    'Requires the Clerk scoped notebook build with ordinary saves')

const provider = 'pk_test_scoped_notebook'
const issuer = 'https://scoped-notebook.example.invalid'
const original = 'scoped-notebook-original'
const replacement = 'scoped-notebook-replacement'
const nativeText = (page: Page) => page.locator('.tl-shape[data-shape-type="device-text"]')
const oldRelay = process.env.WEFT_SCOPED_NOTEBOOK_OLD_RELAY
const ordinaryRelayEnv = { WEFT_ENABLE_GUARDED_SAVES: '0', WEFT_EXPERIMENTAL_NATIVE_TEXT_CONVERGENCE: '0' }

async function mockClerk(page: Page, relay: string, initialOwner: string | null) {
    await page.addInitScript(({ relay, provider, issuer, initialOwner }) => {
        const w = window as any
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', provider)
        let owner = localStorage.getItem('scoped-notebook-fixture-owner') ?? initialOwner
        let release!: () => void
        const tokenReady = new Promise<void>(resolve => { release = resolve })
        w.releaseNotebookToken = release
        const listeners = new Set<() => void>()
        w.selectNotebookOwner = (next: string, nextProvider = provider) => {
            owner = next
            localStorage.setItem('scoped-notebook-fixture-owner', next)
            localStorage.setItem('weft-clerk-pk', nextProvider)
            localStorage.setItem(`weft-clerk-active/${encodeURIComponent(relay)}/${encodeURIComponent(nextProvider)}`,
                JSON.stringify(['clerk', issuer, next]))
            if (nextProvider !== provider) {
                window.dispatchEvent(new StorageEvent('storage', { key: 'weft-clerk-pk', newValue: nextProvider }))
            }
            listeners.forEach(listener => listener())
        }
        w.__WEFT_CLERK_MOCK__ = {
            get user() { return owner ? { id: owner } : null },
            get session() {
                if (!owner) return null
                const sub = owner
                return { id: 'session_' + sub, async getToken() {
                    w.notebookTokenRequested = true
                    if (location.search !== '?reopen') await tokenReady
                    w.notebookTokenReturned = true
                    const claims = { iss: issuer, sub, exp: Date.now() / 1000 + 3600 }
                    return 'fixture.' + btoa(JSON.stringify(claims)) + '.signature'
                } }
            },
            openSignIn() {},
            addListener(listener: () => void) {
                listeners.add(listener)
                return () => listeners.delete(listener)
            },
        }
    }, { relay, provider, issuer, initialOwner })
}

async function legacyDraft(page: Page, key: string, value?: string) {
    return page.evaluate(({ key, value }) => new Promise<string | null>((resolve, reject) => {
        const open = indexedDB.open('weft', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('pages')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction('pages', value === undefined ? 'readonly' : 'readwrite')
            const store = tx.objectStore('pages')
            const result = value === undefined ? store.get(key) : store.put(new TextEncoder().encode(value), key)
            tx.onabort = () => { db.close(); reject(tx.error) }
            tx.oncomplete = () => {
                db.close()
                resolve(value === undefined && result.result ? new TextDecoder().decode(result.result) : null)
            }
        }
    }), { key, value })
}

for (const mode of ['recoverable', 'legacy'] as const) test(`an ordinary Clerk notebook keeps its journal and requests in the selected account (${mode})`, async ({ page, context, baseURL }) => {
    test.skip(mode === 'legacy' && !oldRelay, 'Requires a relay checkout from before recoverable snapshot receipts')
    const relay = await startTestRelay(ordinaryRelayEnv, { sourceRoot: mode === 'legacy' ? oldRelay : undefined })
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const path = `/app/${doc}/${sheet}`
    const endpoint = `/api/documents/${doc}/pages/${sheet}`
    const legacyKey = `page/${doc}/${sheet}/pending/${crypto.randomUUID()}`
    const legacy = JSON.stringify([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Old unassigned draft' }] }])
    const resource = mode === 'recoverable' ? '/snapshot-batch' : '/snapshot'
    const method = mode === 'recoverable' ? 'POST' : 'PUT'
    const writes: string[][] = []
    await context.route(relay.origin + '/api/**', route => {
        const request = route.request()
        const headers = request.headers()
        if (!headers.authorization?.startsWith('Bearer fixture.')) return route.continue()
        const { sub } = JSON.parse(Buffer.from(headers.authorization.split('.')[1]!, 'base64url').toString())
        const pathname = new URL(request.url()).pathname
        if (pathname.startsWith(endpoint) && request.method() !== 'GET') {
            writes.push([sub, request.method(), pathname.slice(endpoint.length)])
        }
        return route.continue({ headers: { ...headers, authorization: 'Bearer dev:' + sub } })
    })
    await mockClerk(page, relay.origin, original)
    const select = (owner: string) => page.evaluate(owner => (window as any).selectNotebookOwner(owner), owner)
    try {
        const capabilities = await page.request.get(relay.origin + endpoint + '/snapshot', {
            headers: { authorization: `Bearer dev:${original}` },
        })
        expect(capabilities.status()).toBe(204)
        expect(capabilities.headers()['x-weft-recoverable-snapshot']).toBe(mode === 'recoverable' ? '1' : undefined)
        await page.goto('/api/health')
        await legacyDraft(page, legacyKey, legacy)
        await page.goto(path)
        await page.waitForFunction(() => (window as any).notebookTokenRequested)
        await expect(page.getByRole('status').filter({ hasText: 'Checking notebook account' })).toBeVisible()
        await expect(page.locator('.tl-canvas')).toHaveCount(0)
        await page.evaluate(() => (window as any).releaseNotebookToken())
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect(nativeText(page)).toHaveCount(0)

        const sent = page.waitForResponse(response => response.url() === relay.origin + endpoint + resource &&
            response.request().method() === method)
        await page.evaluate(async () => {
            const w = window as any
            w.originalNotebookTransport = w.__weftController.opts.transport
            await w.__weftController.editRootText({ create: {}, inserts: [{ afterKey: null, text: 'Scoped ordinary edit' }] })
        })
        const saved = await sent
        expect(saved.ok()).toBe(true)
        expect(saved.request().headers()['x-weft-native-text-convergence']).toBe(mode === 'recoverable' ? 'recoverable' : undefined)
        await expect(nativeText(page)).toHaveText('Scoped ordinary edit')
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        expect(writes).toEqual([[original, method, resource]])
        expect(await legacyDraft(page, legacyKey)).toBe(legacy)

        await select(replacement)
        await expect(page.getByRole('button', { name: 'Reload to reopen' })).toBeVisible()
        await expect(nativeText(page)).toBeHidden()
        await select(original)
        expect(await page.evaluate(({ doc, sheet }) => (window as any).originalNotebookTransport.getSnapshot(doc, sheet)
            .then(() => 'sent', () => 'revoked'), { doc, sheet })).toBe('revoked')
        await select(replacement)
        await page.goto(path + '?reopen')
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect(nativeText(page)).toHaveCount(0)
        expect(await legacyDraft(page, legacyKey)).toBe(legacy)
        expect(writes).toEqual([[original, method, resource]])

        await page.evaluate(relay => {
            localStorage.setItem('weft-server-url', relay)
            window.dispatchEvent(new Event('weft-relay-changed'))
        }, baseURL!)
        await expect(page.getByRole('button', { name: 'Reload to reopen' })).toBeVisible()
    } finally {
        await relay.stopAndWait()
    }
})

for (const mode of ['layer', 'typed', 'recoverable text'] as const) test(`a verified scoped ${mode} save reuses its exact receipt after a lost response`, async ({ page, context }) => {
    test.skip(process.env.PUBLIC_SCOPED_EXACT_SAVES !== '1', 'Requires the scoped exact-save build')
    const text = mode !== 'layer'
    const temp = text ? await mkdtemp(join(tmpdir(), 'weft-text-receipt-')) : undefined
    const db = temp ? join(temp, 'relay.db') : undefined
    const relayEnv = { WEFT_ENABLE_GUARDED_SAVES: mode === 'recoverable text' ? '0' : '1', WEFT_GUARDED_SAVES_ACCOUNT: original,
        WEFT_EXPERIMENTAL_NATIVE_TEXT_CONVERGENCE: mode === 'typed' ? '1' : '0' }
    let relay: Awaited<ReturnType<typeof startTestRelay>> | undefined
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const path = `/app/${doc}/${sheet}`
    const endpoint = `/api/documents/${doc}/pages/${sheet}`
    const legacyKey = `page/${doc}/${sheet}/pending/${crypto.randomUUID()}`
    const legacy = JSON.stringify([{ type: 'create-layer', label: 'Old unassigned layer' }])
    const reads: string[] = []
    const writes: string[] = []
    const attempts: Array<{ id: string | undefined, authority: string | undefined,
        strictText: string | undefined, baseRevision: string | undefined, body: string | undefined }> = []
    let committed = false
    let seedSnapshot: number | undefined
    let firstSnapshot: number | undefined
    let replay: number | undefined
    try {
        relay = await startTestRelay(relayEnv, { db })
        if (text) {
            const author = crypto.randomUUID()
            const rm = RmDocument.empty(author)
            createRootText(rm, {})
            insertText(rm, null, 'Original typed text', { authorUuid: author })
            const snapshot = await page.request.put(relay.origin + endpoint + '/snapshot', {
                headers: { authorization: 'Bearer dev:' + original },
                data: Buffer.from(encodeSnapshot(rm.serialize(), { shapes: [] })),
            })
            expect(snapshot.ok()).toBe(true)
            seedSnapshot = (await snapshot.json()).seq
        }
        await context.route(relay.origin + '/api/**', async route => {
            const request = route.request()
            const headers = request.headers()
            if (!headers.authorization?.startsWith('Bearer fixture.')) return route.continue()
            const { sub } = JSON.parse(Buffer.from(headers.authorization.split('.')[1]!, 'base64url').toString())
            const pathname = new URL(request.url()).pathname
            const authorized = { ...headers, authorization: 'Bearer dev:' + sub }
            if (pathname === '/api/ws-ticket') return route.abort()
            if (!pathname.startsWith(endpoint + '/')) return route.continue({ headers: authorized })
            const resource = pathname.slice(endpoint.length)
            if (request.method() === 'GET') {
                reads.push(resource)
                return route.continue({ headers: authorized })
            }
            writes.push(request.method() + ' ' + resource)
            if (resource !== '/snapshot-batch') return route.continue({ headers: authorized })
            attempts.push({
                id: headers['x-snapshot-publication-id'],
                authority: headers['x-weft-save-epoch'],
                strictText: headers['x-weft-native-text-convergence'],
                baseRevision: headers['x-base-revision'],
                body: request.postDataBuffer()?.toString('base64'),
            })
            if (committed && new URL(request.frame().url()).search !== '?reopen') return route.abort()
            const response = await route.fetch({ headers: authorized })
            const { seq } = await response.json() as { seq?: number }
            if (!committed) {
                committed = response.ok()
                firstSnapshot = seq
                return route.abort()
            }
            replay = seq
            return route.fulfill({ response })
        })
        await mockClerk(page, relay.origin, original)
        await page.goto('/api/health')
        await legacyDraft(page, legacyKey, legacy)
        await page.goto(path)
        await page.waitForFunction(() => (window as any).notebookTokenRequested)
        await page.evaluate(() => (window as any).releaseNotebookToken())
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await page.waitForFunction((mode) => {
            const session = (window as any).__weftController?.session
            if (mode === 'typed') return !!session?.exactTypedSaveBasis
            if (mode === 'recoverable text') return !session?.exactTypedSaveBasis && !!session?.currentOrdinarySnapshotBasis()
            return session?.canStageExactLayer === true
        }, mode)
        expect(reads).toEqual(['/snapshot', '/ops'])

        if (text) {
            await expect(nativeText(page)).toContainText('Original typed text')
            await page.evaluate(() => (window as any).__weftController.commitDeviceText({
                type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original typed text plus' }] }],
            }))
        } else {
            await page.evaluate(() => (window as any).__weftController.createLayer('Exact layer'))
        }
        await expect.poll(() => committed).toBe(true)
        expect(firstSnapshot).toBeGreaterThan(0)
        expect(attempts[0]?.id).toBeTruthy()
        expect(attempts[0]?.authority).toBeTruthy()
        expect(attempts[0]?.body).toBeTruthy()
        expect(attempts[0]?.strictText).toBe(mode === 'typed' ? '1' : mode === 'recoverable text' ? 'recoverable' : undefined)
        expect(attempts[0]?.baseRevision).toBe(mode === 'recoverable text' ? `ops:0+${seedSnapshot}` : undefined)

        if (text) {
            const port = relay.port
            await relay.stopAndWait()
            relay = await startTestRelay({ ...relayEnv, WEFT_ENABLE_GUARDED_SAVES: '0' }, { db, port })
        }
        await page.goto(path + '?reopen')
        await expect.poll(() => replay).toBe(firstSnapshot)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        expect(attempts.length).toBeGreaterThanOrEqual(2)
        expect(attempts).toEqual(Array(attempts.length).fill(attempts[0]))
        expect(writes).toEqual(Array(attempts.length).fill('POST /snapshot-batch'))
        if (text) {
            await expect(nativeText(page)).toHaveText('Original typed text plus')
        } else {
            expect(await page.evaluate(() => (window as any).__weftController.listLayers()
                .filter((layer: { label: string }) => layer.label === 'Exact layer').length)).toBe(1)
        }
        expect(await legacyDraft(page, legacyKey)).toBe(legacy)
    } finally {
        await relay?.stopAndWait()
        if (temp) await rm(temp, { recursive: true, force: true })
    }
})

test('a rendered native draft keeps its original author identity after exact admission disappears', async ({ page, context }) => {
    test.skip(process.env.PUBLIC_SCOPED_EXACT_SAVES !== '1', 'Requires the scoped exact-save build')
    const relayEnv = { WEFT_ENABLE_GUARDED_SAVES: '1', WEFT_GUARDED_SAVES_ACCOUNT: original,
        WEFT_EXPERIMENTAL_NATIVE_TEXT_CONVERGENCE: '1' }
    let relay = await startTestRelay(relayEnv)
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const path = `/app/${doc}/${sheet}`
    const endpoint = `${relay.origin}/api/documents/${doc}/pages/${sheet}`
    const originalAuthor = crypto.randomUUID(), replacementAuthor = crypto.randomUUID()
    const text = 'Original text'
    const draft = ' text'
    const native = (author: string) => {
        const rm = RmDocument.empty(author)
        createRootText(rm, {})
        insertText(rm, null, text, { authorUuid: author })
        return rm
    }
    const before = native(originalAuthor), after = native(replacementAuthor)
    const rootBytes = writeBlocks([before.rootTextBlock!])
    expect(writeBlocks([after.rootTextBlock!])).toEqual(rootBytes)
    const seed = async (rm: RmDocument) => {
        const response = await page.request.put(endpoint + '/snapshot', {
            headers: { authorization: 'Bearer dev:' + original },
            data: Buffer.from(encodeSnapshot(rm.serialize(), { shapes: [] })),
        })
        expect(response.ok()).toBe(true)
    }
    const writes: string[] = []
    try {
        await seed(before)
        await context.route(relay.origin + '/api/**', route => {
            const request = route.request()
            const headers = request.headers()
            if (!headers.authorization?.startsWith('Bearer fixture.')) return route.continue()
            const { sub } = JSON.parse(Buffer.from(headers.authorization.split('.')[1]!, 'base64url').toString())
            if (new URL(request.url()).pathname === '/api/ws-ticket') return route.abort()
            if (request.url().startsWith(endpoint + '/') && request.method() !== 'GET') {
                writes.push(request.method() + ' ' + request.url().slice(endpoint.length))
            }
            return route.continue({ headers: { ...headers, authorization: 'Bearer dev:' + sub } })
        })
        await mockClerk(page, relay.origin, original)
        await page.goto(path)
        await page.waitForFunction(() => (window as any).notebookTokenRequested)
        await page.evaluate(() => (window as any).releaseNotebookToken())
        await page.waitForFunction(() => !!(window as any).__weftController?.session?.exactTypedSaveBasis)
        await expect(nativeText(page)).toHaveText(text)
        const projectedBasis = await page.evaluate(() => (window as any).__weftController.projectedDeviceText.typedBasis)
        expect(projectedBasis).toBeTruthy()
        await page.evaluate(() => { (window as any).__weftEditor.setEditingShape('shape:device-text') })
        await expect(nativeText(page).locator('.ProseMirror')).toBeVisible()

        const port = relay.port
        await relay.stopAndWait()
        relay = await startTestRelay({ ...relayEnv, WEFT_ENABLE_GUARDED_SAVES: '0' }, { port })
        await seed(after)
        await page.evaluate(() => (window as any).__weftController.session.reconcile())
        expect(await page.evaluate(() => {
            const controller = (window as any).__weftController
            return { basis: controller.projectedDeviceText.typedBasis,
                currentBasis: controller.nativeTextSignature(), qualified: !!controller.session.exactTypedSaveBasis,
                authors: [...controller.session.document.authorTable().values()] }
        })).toMatchObject({ basis: projectedBasis, currentBasis: expect.not.stringMatching(projectedBasis),
            qualified: false, authors: expect.arrayContaining([replacementAuthor]) })

        await page.evaluate(text => (window as any).__weftController.commitDeviceText({
            type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        }), draft)
        const conflict = page.getByTestId('device-text-conflict')
        await expect(conflict.getByRole('textbox')).toHaveValue(draft, { timeout: 5000 })
        expect(writes).toEqual([])
        await page.goto(path + '?reopen')
        await expect(conflict.getByRole('textbox')).toHaveValue(draft)
        await expect(nativeText(page)).toHaveText(text)
        expect(writes).toEqual([])
    } finally {
        await relay.stopAndWait()
    }
})

for (const change of ['owner', 'provider'] as const) {
    test(`changing the Clerk ${change} before the initial token returns fences the notebook`, async ({ page, baseURL }) => {
        const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
        const requests: string[] = []
        page.on('request', request => {
            const path = new URL(request.url()).pathname
            if (path.startsWith(`/api/documents/${doc}/`)) requests.push(path)
        })
        await mockClerk(page, baseURL!, original)
        await page.goto(`/app/${doc}/${sheet}`)
        await page.waitForFunction(() => (window as any).notebookTokenRequested)
        await page.evaluate(({ change, original, replacement, provider }) => {
            const w = window as any
            if (change === 'owner') w.selectNotebookOwner(replacement)
            else w.selectNotebookOwner(original, provider + '_replacement')
            w.releaseNotebookToken()
        }, { change, original, replacement, provider })
        await page.waitForFunction(() => (window as any).notebookTokenReturned)
        await expect(page.getByRole('button', { name: 'Reload to reopen' })).toBeVisible()
        await expect(page.locator('.tl-canvas')).toHaveCount(0)
        expect(requests).toEqual([])
    })
}

test('a cold notebook opens when its first Clerk account is confirmed later', async ({ page, baseURL }) => {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const name = 'Confirmed notebook'
    const metadataReady = Promise.withResolvers<void>()
    const socketReady = Promise.withResolvers<void>()
    let metadataReads = 0
    await page.route(`${baseURL}/api/**`, async route => {
        const headers = route.request().headers()
        if (!headers.authorization?.startsWith('Bearer fixture.')) return route.continue()
        const { sub } = JSON.parse(Buffer.from(headers.authorization.split('.')[1]!, 'base64url').toString())
        const path = new URL(route.request().url()).pathname
        if (path === '/api/ws-ticket') {
            // Opening the socket checks for events missed while it was connecting.
            await socketReady.promise
        }
        if (path === '/api/documents') {
            metadataReads++
            await metadataReady.promise
            return route.fulfill({ json: { documents: [{ id: doc, name, parent: '', type: 'notebook',
                lastModified: 1, pages: [{ id: sheet, template: 'P Lines small' }] }] } })
        }
        return route.continue({ headers: { ...headers, authorization: 'Bearer dev:' + sub } })
    })
    await mockClerk(page, baseURL!, null)
    try {
        await page.goto(`/app/${doc}/${sheet}`)
        await expect(page.getByText('Sign in to open this notebook.')).toBeVisible()
        await expect(page.locator('.tl-canvas')).toHaveCount(0)
        expect(metadataReads).toBe(0)
        await page.evaluate(owner => {
            const w = window as any
            w.selectNotebookOwner(owner)
            w.releaseNotebookToken()
        }, replacement)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect(page.getByText('Sign in to open this notebook.')).toHaveCount(0)
        expect(await page.evaluate(() => (window as any).__weftController.opts.replica.account.owner)).toBe('clerk:' + replacement)
        metadataReady.resolve()
        await expect(page.getByText(name, { exact: true })).toBeVisible()
        await page.waitForFunction(() => (window as any).__weftController?.pageMeta.template === 'P Lines small')
        expect(metadataReads).toBe(1)
    } finally {
        metadataReady.resolve()
        socketReady.resolve()
    }
})

test('an interrupted ordinary snapshot remains downloadable after a rewind and reopen', async ({ page, context, request }) => {
    test.skip(!oldRelay, 'Requires a relay checkout from before recoverable snapshot receipts')
    const relay = await startTestRelay(ordinaryRelayEnv, { sourceRoot: oldRelay })
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const path = `/app/${doc}/${sheet}`
    const api = `${relay.origin}/api/documents/${doc}/pages/${sheet}`
    let writes = 0
    const remap = (headers: Record<string, string>) => {
        if (!headers.authorization?.startsWith('Bearer fixture.')) return headers
        const { sub } = JSON.parse(Buffer.from(headers.authorization.split('.')[1]!, 'base64url').toString())
        return { ...headers, authorization: `Bearer dev:${sub}` }
    }
    await context.route(relay.origin + '/api/**', route =>
        route.continue({ headers: remap(route.request().headers()) }))
    await mockClerk(page, relay.origin, original)
    try {
        await page.goto(path)
        await page.waitForFunction(() => (window as any).notebookTokenRequested)
        await page.evaluate(() => (window as any).releaseNotebookToken())
        await expect(page.getByTestId('sync-status')).toHaveText('synced')

        const first = page.waitForResponse(response => response.url() === api + '/snapshot' && response.request().method() === 'PUT')
        await page.evaluate(() => (window as any).__weftController.editRootText({
            create: {}, inserts: [{ afterKey: null, text: 'Original checkpoint' }],
        }))
        const accepted = await first
        expect(accepted.ok()).toBe(true)
        const { seq } = await accepted.json()
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const recovery = page.getByRole('button', { name: 'Download snapshot draft' })
        await page.getByTestId('sync-toggle').click()
        await expect(page.getByTestId('sync-panel')).toBeVisible()
        await expect(recovery).toHaveCount(0)
        await page.getByTestId('sync-toggle').click()

        const lostReply = Promise.withResolvers<Buffer>()
        await page.route(api + '/snapshot', async route => {
            if (route.request().method() !== 'PUT') return route.fallback()
            writes++
            const payload = route.request().postDataBuffer()!
            const response = await route.fetch({ headers: remap(route.request().headers()) })
            expect(response.ok()).toBe(true)
            await response.dispose()
            await route.abort('connectionreset')
            lostReply.resolve(payload)
        })
        await page.evaluate(() => (window as any).__weftController.session.apply([
            { type: 'create-layer', label: 'Layer from interrupted save' },
        ]))
        const saved = await lostReply.promise
        const rewind = await request.post(api + '/revert', {
            headers: { authorization: `Bearer dev:${original}` },
            data: { toSnapshot: seq },
        })
        expect(rewind.ok()).toBe(true)

        await page.goto(path + '?reopen')
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect(page.getByText('Snapshot draft saved locally', { exact: true })).toBeVisible()
        await page.getByTestId('sync-toggle').click()
        await expect(recovery).toBeVisible()
        const downloaded = page.waitForEvent('download')
        await recovery.click()
        const file = await downloaded
        expect(await readFile((await file.path())!)).toEqual(saved)
        expect(await page.evaluate(() => (window as any).__weftController.session.document.layers()
            .map((layer: { label: string }) => layer.label))).not.toContain('Layer from interrupted save')
        expect(writes).toBe(1)

        const id = file.suggestedFilename().slice(sheet.length + 1, -'.weft-snapshot'.length)
        await page.evaluate(id => {
            const w = window as any
            const controller = w.__weftController
            const storage = controller.session.storage
            const get = storage.get.bind(storage)
            storage.get = async (key: string) => {
                const bytes = await get(key)
                if (!key.endsWith('/' + id)) return bytes
                storage.get = get
                await new Promise<void>(resolve => { w.finishSnapshotDraftRead = resolve })
                return bytes
            }
            w.snapshotDraftRead = controller.exportLocalSnapshotDraft(id)
        }, id)
        await page.waitForFunction(() => !!(window as any).finishSnapshotDraftRead)
        await page.evaluate(owner => (window as any).selectNotebookOwner(owner), replacement)
        expect(await page.evaluate(async () => {
            const w = window as any
            w.finishSnapshotDraftRead()
            return await w.snapshotDraftRead === null
        })).toBe(true)
        await page.goto(path + '?reopen')
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await page.getByTestId('sync-toggle').click()
        await expect(page.getByTestId('sync-panel')).toBeVisible()
        await expect(recovery).toHaveCount(0)
        expect(writes).toBe(1)
    } finally {
        await relay.stopAndWait()
    }
})

test('the strict local snapshot transaction keeps the pending edit if retirement aborts', async ({ page, baseURL }) => {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const snapshot = `/api/documents/${doc}/pages/${sheet}/snapshot`
    const writes: string[] = []
    page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path === snapshot && request.method() === 'PUT') writes.push('snapshot')
        if (path === snapshot + '-batch' && request.method() === 'POST') writes.push('snapshot-batch')
    })
    await page.route(`${baseURL}/api/**`, route => {
        const headers = route.request().headers()
        if (headers.authorization?.startsWith('Bearer fixture.')) headers.authorization = `Bearer dev:${original}`
        return route.continue({ headers })
    })
    await mockClerk(page, baseURL!, original)
    await page.goto(`/app/${doc}/${sheet}`)
    await page.waitForFunction(() => (window as any).notebookTokenRequested)
    await page.evaluate(() => (window as any).releaseNotebookToken())
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.evaluate(async () => {
        const w = window as any
        const session = w.__weftController.session
        const key = session.pendingKey()
        const { put, delete: remove } = IDBObjectStore.prototype
        IDBObjectStore.prototype.put = function (value, id) {
            if (typeof id === 'string' && id.startsWith('snapshot-draft-v1/')) w.snapshotDraftPut = true
            return put.call(this, value, id)
        }
        IDBObjectStore.prototype.delete = function (id) {
            if (id === key && this.transaction.durability === 'strict' && w.snapshotDraftPut) {
                w.snapshotSealFailed = true
                throw new Error('Fixture aborts retirement inside a strict transaction')
            }
            return remove.call(this, id)
        }
        w.resumeSnapshotSeal = () => {
            IDBObjectStore.prototype.put = put
            IDBObjectStore.prototype.delete = remove
        }
        // Layer creation uses the current relay's exact receipt path. Use a
        // visibility change to exercise the ordinary snapshot draft transaction.
        const layer = session.document.layers()[0]
        if (!layer?.visible) throw new Error('Expected a visible default layer')
        const { part1, part2 } = layer.nodeId
        const authorUuid = session.document.authorTable().get(part1)?.toLowerCase() ?? null
        await session.apply([{ type: 'set-layer-visible', layer: { authorUuid, clock: part2 }, visible: false }])
    })
    await page.waitForFunction(() => (window as any).snapshotSealFailed)
    expect(await page.evaluate(async () => {
        const session = (window as any).__weftController.session
        return { raw: !!await session.storage.get(session.pendingKey()), drafts: await session.localSnapshotDraftIds() }
    })).toEqual({ raw: true, drafts: [] })
    expect(writes).toEqual([])
    await page.evaluate(async () => {
        const w = window as any
        w.resumeSnapshotSeal()
        await w.__weftController.session.reconcile()
    })
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    expect(writes).toEqual(['snapshot'])
    expect(await page.evaluate(() => (window as any).__weftController.session.document.layers()[0]?.visible)).toBe(false)
})

for (const mode of ['development', 'self-host password']) {
    test(`the Clerk notebook pilot leaves ${mode} sessions on the legacy journal`, async ({ page, baseURL, request }) => {
        const password = 'scoped-notebook-fixture-password'
        const host = mode === 'self-host password' ? await startTestRelay({ WEFT_PASSWORD: password }) : undefined
        const relay = host?.origin ?? baseURL!
        try {
            let token: string | undefined
            if (host) {
                const login = await request.post(relay + '/api/login', { data: { password } })
                expect(login.ok()).toBe(true)
                token = (await login.json()).token
                expect(token).toBeTruthy()
            }
            await page.addInitScript(({ relay, token }) => {
                localStorage.setItem('weft-server-url', relay)
                localStorage.setItem('weft-clerk-pk', '')
                if (token) localStorage.setItem(`weft-selfhost-jwt/${encodeURIComponent(relay)}`, token)
                else localStorage.setItem('weft-dev-user', 'scoped-notebook-dev-control')
            }, { relay, token })
            await page.goto(`/app/${crypto.randomUUID()}/${crypto.randomUUID()}`)
            await expect(page.getByTestId('sync-status')).toHaveText('synced')
            expect(await page.evaluate(async () => (await indexedDB.databases()).some(db => db.name?.startsWith('weft-guarded-v1/')))).toBe(false)
        } finally {
            await host?.stopAndWait()
        }
    })
}
