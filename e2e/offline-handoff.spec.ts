import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const DOC = '11111111-1111-4111-a111-111111111111'
const SHEET = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const AUTH = 'Bearer dev:e2e'
const BUILD = join(process.cwd(), 'apps/web/build')
const manifestUrl = '/_app/offline-notebook.json'
const environment = '/_app/env.js'
const worker = '/service-worker.js'
const shell = '/app/shell/shell.html'
const cleanShell = '/app/shell/shell'
const note = `/app/${DOC}/${SHEET}`

/** Two real browser asset generations from the production build. Reversioning
 * one hashed entry makes it unavailable from the first cache. The dedicated
 * local origin swaps releases without rewriting the user's notebook/API data. */
test('offline release handoff stages the next editor before retiring the visited one', async ({ context, page, baseURL }) => {
    const manifest = JSON.parse(await readFile(join(BUILD, manifestUrl), 'utf8')) as { version: string; assets: string[]; stableHashes: Record<string, string> }
    const oldEntry = manifest.assets.find(path => path.startsWith('/_app/immutable/entry/start.'))!
    const nextEntry = oldEntry.replace(/(start\.)[^.]+(\.js)$/, '$1handoff-next$2')
    expect(nextEntry).not.toBe(oldEntry)
    const nextVersion = `${manifest.version}-next`
    const laterVersion = `${manifest.version}-later`
    const laterEntry = nextEntry.replace('handoff-next', 'handoff-later')
    const versions = [manifest.version, nextVersion, laterVersion]
    const entries = [oldEntry, nextEntry, laterEntry]
    const [builtWorker, builtShell, start, env] = await Promise.all(
        [worker, shell, oldEntry, environment].map(path => readFile(join(BUILD, path), 'utf8')),
    )
    const envFor = (version: string) => env + `\n// ${version}`
    let deployment = 0
    let rejectEntry = true
    let rejectRollbackEnvironment = false
    let requestedNextEntry = 0
    let rejectedRollbackEnvironment = 0
    let serving = true
    let rejectNavigation = false
    let rejectedNavigations = 0
    const server = createServer(async (request, response) => {
        // Chromium's page network emulation need not block a worker's
        // own network client. Cut the fixture's wire as well.
        if (!serving) return void response.destroy()
        try {
            const url = new URL(request.url!, 'http://localhost')
            const path = url.pathname
            const version = versions[deployment]!
            const deployedEntry = entries[deployment]!
            response.setHeader('cache-control', 'no-cache')
            const respond = (type: string, data: string | Uint8Array) => {
                response.setHeader('content-type', type)
                response.end(data)
            }
            if (path === worker) {
                return respond('text/javascript', builtWorker
                    .replaceAll(manifest.version, version).replaceAll(oldEntry, deployedEntry))
            }
            if (path === environment) {
                if (deployment === 0 && rejectRollbackEnvironment) {
                    rejectedRollbackEnvironment++
                    response.statusCode = 503
                    return response.end('rollback environment not deployed yet')
                }
                return respond('text/javascript', envFor(version))
            }
            if (path === manifestUrl) {
                const assets = manifest.assets.map(path => path === oldEntry ? deployedEntry : path)
                const stableHashes = {
                    ...manifest.stableHashes,
                    [environment]: createHash('sha256').update(envFor(version)).digest('hex'),
                }
                return respond('application/json', JSON.stringify({ version, assets, stableHashes }))
            }
            if (path === shell) {
                response.writeHead(308, { Location: cleanShell })
                return response.end()
            }
            if (path === note && rejectNavigation) {
                rejectedNavigations++
                response.statusCode = 503
                return response.end('deployment in progress')
            }
            if (path === note || path === cleanShell) {
                return respond('text/html', builtShell.replaceAll(oldEntry, deployedEntry))
            }
            if (path === nextEntry || path === laterEntry) {
                if (path === nextEntry) requestedNextEntry++
                if (path === nextEntry && rejectEntry) {
                    response.statusCode = 503
                    return response.end('not staged yet')
                }
                return respond('text/javascript', start + '\n// ' + deployedEntry)
            }
            if (path.startsWith('/api/')) {
                const headers: Record<string, string> = { authorization: AUTH }
                for (const name of ['x-if-snapshot-seq-gt', 'if-none-match']) {
                    const value = request.headers[name]
                    if (typeof value === 'string') headers[name] = value
                }
                const upstream = await fetch(baseURL! + url.pathname + url.search, { headers })
                response.statusCode = upstream.status
                for (const [name, value] of upstream.headers) {
                    if (name.startsWith('x-') || name === 'etag') response.setHeader(name, value)
                }
                return respond(upstream.headers.get('content-type') ?? 'application/octet-stream', new Uint8Array(await upstream.arrayBuffer()))
            }
            if (path === '/licenses/notebook.txt') return respond('text/plain', await readFile(join(BUILD, path)))
            if (/^\/(?:_app\/immutable\/|fonts\/)[\w./-]+$/.test(path) && !path.includes('..')) {
                return respond(path.endsWith('.css') ? 'text/css'
                    : /\.m?js$/.test(path) ? 'text/javascript'
                    : 'application/octet-stream', await readFile(join(BUILD, path)))
            }
            response.statusCode = 404
            response.end()
        } catch {
            response.statusCode = 404
            response.end()
        }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const status = (tab: Page) => tab.getByTestId('sync-status')
    const controller = (tab: Page) => tab.waitForFunction(() => !!navigator.serviceWorker.controller)
    const cacheVersions = (tab: Page) => tab.evaluate(async () => (await caches.keys()).map(key => key.split(':').at(-1)))
    const shapes = (tab: Page) => tab.locator('.tl-canvas .tl-shape').count()
    const clearHttp = async (tab: Page) => {
        const session = await context.newCDPSession(tab)
        await session.send('Network.clearBrowserCache')
        await session.detach()
    }
    const update = (tab: Page) => tab.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration()
        await registration!.update()
    })
    try {
        await context.addInitScript(origin => {
            localStorage.setItem('weft-server-url', origin)
            localStorage.setItem('weft-dev-user', 'e2e')
            localStorage.setItem('weft-clerk-pk', '')
        }, origin)
        await page.goto(origin + note)
        await expect(status(page)).toHaveText('synced')
        await controller(page)
        await expect.poll(() => shapes(page)).toBeGreaterThan(0)
        const initialShapes = await shapes(page)

        await expect.poll(() => page.evaluate(async () => {
            const [name] = await caches.keys()
            return (await (await caches.open(name!)).keys()).length
        })).toBeGreaterThan(25)
        expect(await cacheVersions(page)).toEqual([manifest.version])
        rejectNavigation = true
        await page.reload()
        expect(rejectedNavigations).toBeGreaterThan(0)
        await expect(status(page)).toHaveText('synced')
        await expect.poll(() => shapes(page)).toBe(initialShapes)
        rejectNavigation = false

        const partialVersion = await page.evaluate(async environment => {
            const [current] = await caches.keys()
            const abandoned = current! + '-aborted'
            await (await caches.open(abandoned)).put(environment, new Response('incomplete'))
            return abandoned.split(':').at(-1)!
        }, environment)

        deployment = 1
        await update(page)
        await expect.poll(() => requestedNextEntry).toBe(1)
        await expect.poll(() => page.evaluate(async () => {
            const registration = await navigator.serviceWorker.getRegistration()
            return !registration?.installing && !registration?.waiting
        })).toBe(true)
        expect(await cacheVersions(page)).toEqual([manifest.version, partialVersion])

        // The still-active first worker must serve current online environment,
        // but keep the old environment paired with its cached offline HTML.
        const releases = await page.evaluate(async ({ path, version }) => Promise.all([
            fetch(path).then(response => response.text()),
            fetch(path + '?weft-offline=' + version).then(response => response.text()),
        ]), { path: environment, version: manifest.version })
        expect(releases[0]).toContain('// ' + nextVersion)
        expect(releases[1]).toContain('// ' + manifest.version)
        expect(releases[1]).not.toContain('// ' + nextVersion)

        await clearHttp(page)
        await page.close()
        serving = false
        await context.setOffline(true)
        const oldOffline = await context.newPage()
        await oldOffline.goto(origin + note)
        await expect(status(oldOffline)).toHaveText('offline')
        await expect.poll(() => shapes(oldOffline)).toBe(initialShapes)

        rejectEntry = false
        serving = true
        await context.setOffline(false)
        await update(oldOffline)
        await expect.poll(() => oldOffline.evaluate(async () =>
            (await navigator.serviceWorker.getRegistration())?.waiting?.state,
        )).toBe('installed')
        expect(await cacheVersions(oldOffline)).toEqual([manifest.version, partialVersion, nextVersion])
        const stagedPaths = await oldOffline.evaluate(async () => {
            const name = (await caches.keys()).find(key => key.endsWith('-next'))!
            const cache = await caches.open(name)
            return (await cache.keys()).map(request => new URL(request.url).pathname)
        })
        expect(stagedPaths).toContain(nextEntry)

        // Model the next worker starting its install while this build waits
        // for its turn. Its newer CacheStorage entry must survive activation.
        const futureVersion = await oldOffline.evaluate(async () => {
            const current = (await caches.keys()).find(key => key.endsWith('-next'))!
            const future = current + '-future'
            await caches.open(future)
            return future.split(':').at(-1)!
        })

        // No new-version editor has ever opened. Its first visit is offline,
        // after closing the old tabs and clearing the ordinary HTTP cache.
        await clearHttp(oldOffline)
        await oldOffline.close()
        expect(requestedNextEntry).toBeGreaterThanOrEqual(2)
        serving = false
        await context.setOffline(true)
        const fresh = await context.newPage()
        await fresh.goto(origin + note)
        await expect(status(fresh)).toHaveText('offline')
        await expect.poll(() => shapes(fresh)).toBe(initialShapes)
        const generations = [manifest.version, nextVersion, futureVersion]
        await expect.poll(() => cacheVersions(fresh)).toEqual(generations)

        // Roll back to the same artifact (and old cache key), not a rebuild.
        // An interrupted reinstall must not discard its working offline copy.
        deployment = 0
        rejectRollbackEnvironment = true
        serving = true
        await context.setOffline(false)
        await update(fresh)
        await expect.poll(() => rejectedRollbackEnvironment).toBeGreaterThan(0)
        await expect.poll(() => fresh.evaluate(async () => {
            const registration = await navigator.serviceWorker.getRegistration()
            return !registration?.installing && !registration?.waiting
        })).toBe(true)
        expect(await cacheVersions(fresh)).toEqual(generations)

        rejectRollbackEnvironment = false
        await update(fresh)
        await expect.poll(() => fresh.evaluate(async () =>
            (await navigator.serviceWorker.getRegistration())?.waiting?.state,
        )).toBe('installed')
        await clearHttp(fresh)
        await fresh.close()
        serving = false
        await context.setOffline(true)
        const rolledBack = await context.newPage()
        const reopened = await rolledBack.goto(origin + note)
        expect(await reopened?.text()).toContain('?weft-offline=' + manifest.version + '"')
        await expect(status(rolledBack)).toHaveText('offline')
        await expect.poll(() => shapes(rolledBack)).toBe(initialShapes)

        // Deploy again after rollback. The active predecessor is the now
        // reactivated original, not the earlier next build's newer cache key.
        deployment = 2
        serving = true
        await context.setOffline(false)
        await update(rolledBack)
        await expect.poll(() => rolledBack.evaluate(async () =>
            (await navigator.serviceWorker.getRegistration())?.waiting?.state,
        )).toBe('installed')
        await clearHttp(rolledBack)
        await rolledBack.close()
        serving = false
        await context.setOffline(true)
        const later = await context.newPage()
        await later.goto(origin + note)
        await expect(status(later)).toHaveText('offline')
        await expect.poll(() => shapes(later)).toBe(initialShapes)
        await expect.poll(() => cacheVersions(later)).toEqual([manifest.version, laterVersion])
        await later.close()
    } finally {
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
    }
})
