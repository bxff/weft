import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })
test('under origin quota pressure only idle, clean replicas are reclaimed from the active account', async ({ context, page }) => {
    test.skip(process.env.PUBLIC_GUARDED_SAVES !== '1', 'Requires the guarded browser build')
    const notebook = '11111111-1111-4111-a111-111111111111'
    const sheet = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
    const owner = 'e2e'
    // Keep Chromium's real IndexedDB byte accounting; inject a temporary low
    // browser-reported quota without filling the host disk.
    await context.addInitScript(() => {
        const estimate = StorageManager.prototype.estimate
        StorageManager.prototype.estimate = async function () {
            return { ...(await estimate.call(this)), quota: 625 * 1024 }
        }
    })
    // Seed from a bare same-origin document so the startup legacy sweep
    // cannot race fixture setup and resize its not-yet-complete index.
    const fixtureRoute = '/guarded-replica-test-origin'
    await context.route('**' + fixtureRoute, route => route.fulfill({ contentType: 'text/html', body: '<title>quota fixture</title>' }))
    await page.goto(fixtureRoute)
    const origin = new URL(page.url()).origin
    const scope = encodeURIComponent(JSON.stringify([origin, '', 'dev:e2e']))
    const selected = 'weft-guarded-v1/' + scope
    const inactive = 'weft-guarded-v1/' + encodeURIComponent(JSON.stringify([origin, '', 'dev:separate-synthetic-fixture']))
    await page.evaluate(async ({ owner, selected, inactive }) => {
        localStorage.setItem('weft-server-url', location.origin)
        localStorage.setItem('weft-dev-user', owner)
        localStorage.setItem('weft-clerk-pk', '')
        const bytes = (n: number) => {
            const result = new Uint8Array(n)
            for (let i = 0; i < result.length; i += 65536) crypto.getRandomValues(result.subarray(i, i + 65536))
            return result
        }
        const seed = (database: string, sizes: Record<string, number>, drafts: string[]) => new Promise<void>((resolve, reject) => {
            const req = indexedDB.open(database, 1)
            req.onupgradeneeded = () => req.result.createObjectStore('pages')
            req.onerror = () => reject(req.error)
            req.onsuccess = () => {
                const db = req.result, tx = db.transaction('pages', 'readwrite'), store = tx.objectStore('pages')
                const idx: Record<string, { bytes: number; at: number }> = {}
                for (const [key, size] of Object.entries(sizes)) {
                    idx[key] = { bytes: database === 'weft' ? 220 * 1024 * 1024 : size, at: 1 }
                    store.put(bytes(size), 'page/' + key + '/base')
                    store.put(new TextEncoder().encode('{}'), 'page/' + key + '/state')
                }
                for (const key of drafts) store.put(Uint8Array.of(87, 69, 70, 84), 'page/' + key + '/pending/author')
                store.put(new TextEncoder().encode(JSON.stringify(idx)), 'meta/replica-index')
                tx.oncomplete = () => { db.close(); resolve() }
                tx.onabort = () => { db.close(); reject(tx.error) }
            }
        })
        await seed('weft', { 'clean/p': 900 * 1024 }, [])
        await seed(selected, { 'clean/p': 900 * 1024, 'dirty/p': 35 * 1024, 'busy/p': 35 * 1024 }, ['dirty/p'])
        await seed(inactive, { 'clean/p': 32 * 1024 }, [])
    }, { owner, selected, inactive })
    const get = (database: string, key: string, raw = false) => page.evaluate(({ database, key, raw }) => new Promise<number | number[] | null>((resolve, reject) => {
        const req = indexedDB.open(database, 1)
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
            const db = req.result, tx = db.transaction('pages')
            const item = tx.objectStore('pages').get(key)
            tx.oncomplete = () => {
                db.close()
                resolve(raw && item.result instanceof Uint8Array ? [...item.result] : item.result?.byteLength ?? null)
            }
            tx.onabort = () => { db.close(); reject(tx.error) }
        }
    }), { database, key, raw })
    expect((await page.evaluate(() => navigator.storage.estimate())).usage).toBeGreaterThan(625 * 1024)
    const peer = await context.newPage()
    await peer.goto(fixtureRoute)
    const peerReady = await peer.evaluateHandle((scope) => new Promise<void>(resolve => {
        void navigator.locks.request('weft-page:guarded-v1/' + scope + '/busy/p/use', { mode: 'shared' }, () => {
            resolve()
            return new Promise(() => {})
        })
    }), scope)
    await page.goto('/app/' + notebook + '/' + sheet)
    await expect(page.locator('.tl-canvas')).toBeVisible()
    await expect.poll(() => get('weft', 'page/clean/p/base')).toBeNull()
    await expect.poll(() => get(selected, 'page/clean/p/base'), { timeout: 3000 }).toBeNull()
    expect(await get(selected, 'page/dirty/p/base')).toBe(35 * 1024)
    expect(await get(selected, 'page/dirty/p/pending/author', true)).toEqual([87, 69, 70, 84])
    expect(await get(selected, 'page/busy/p/base')).toBe(35 * 1024)
    expect(await get(inactive, 'page/clean/p/base')).toBe(32 * 1024)
    await peerReady.dispose()
    await peer.close()
})
