import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'

const origin = 'https://weft.page'
const manifestPath = '/_app/offline-notebook.json'
const env = '/_app/env.js'
const shell = '/app/shell/shell.html'
const browser = await chromium.launch({channel: 'chromium'})
try {
    const context = await browser.newContext()
    await context.route('**/*', route => {
        const request = route.request()
        const uri = new URL(request.url())
        return uri.origin === origin && request.method() === 'GET' ? route.continue() : route.abort()
    })
    const page = await context.newPage()
    const staticFailures = new Set()
    page.on('requestfailed', request => {
        const url = new URL(request.url())
        if (url.origin === origin && url.pathname.startsWith('/_app/immutable/')) staticFailures.add(url.pathname)
    })
    const stamp = await context.request.get(origin + '/library')
    assert.equal(stamp.status(), 200)
    console.log('Production library build', (await stamp.text()).match(/<meta name="weft-build" content="([a-f0-9]{40}):\/library"/)?.[1] ?? 'unknown')
    await page.goto(origin + manifestPath)
    const listing = await context.request.get(origin + manifestPath)
    assert.equal(listing.status(), 200)
    const manifest = await listing.json()
    assert.ok(Array.isArray(manifest.assets) && manifest.assets.length)
    const paths = [...new Set([env, ...manifest.assets])]
    assert.ok(paths.every(p => p === env || /^\/(?:_app\/immutable|fonts)\/[a-zA-Z0-9@._/+~-]+$/.test(p)), 'Unexpected public asset path')
    assert.ok(paths.length < 2048, 'Unexpected manifest size')
    console.log('Manifest', manifest.version, 'public assets', paths.length)

    const issues = []
    for (let offset = 0; offset < paths.length; offset += 5) {
        await Promise.all(paths.slice(offset, offset + 5).map(async path => {
            const res = await context.request.get(origin + path, {maxRedirects: 0, timeout: 15000})
            const headers = res.headers()
            const type = (headers['content-type'] ?? '').split(';')[0].trim()
            const hash = manifest.stableHashes?.[path]
            const status = res.status()
            const usable = /\.m?js$/.test(path) ? /^(text|application)\/(java|ecma)script$/.test(type)
                : path.endsWith('.css') ? type === 'text/css' : !!type && type !== 'text/html'
            const cacheable = !/no-store|private/i.test(headers['cache-control'] ?? '') &&
                !/(?:^|,\s*)(?:cookie|authorization|\*)(?:\s*,|$)/i.test(headers.vary ?? '')
            const matches = hash ? createHash('sha256').update(await res.body()).digest('hex') === hash : true
            if (status !== 200 || !usable || !cacheable || !matches) {
                issues.push({path, status, type, cacheControl: headers['cache-control'], vary: headers.vary, matches})
            }
            await res.dispose()
        }))
    }
    console.log('Static HTTP checks', JSON.stringify(issues))
    const finalState = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.register('/service-worker.js')
        const worker = registration.installing || registration.waiting || registration.active
        if (!worker) return 'no worker'
        if (worker.state === 'activated' || worker.state === 'redundant') return worker.state
        return await new Promise(resolve => {
            const timer = setTimeout(() => resolve('timeout at ' + worker.state), 90000)
            worker.addEventListener('statechange', () => {
                if (worker.state === 'activated' || worker.state === 'redundant') {
                    clearTimeout(timer)
                    resolve(worker.state)
                }
            })
        })
    })
    console.log('Clean worker', finalState)
    assert.equal(finalState, 'activated', 'Production worker did not finish installation')
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
    const inventory = await page.evaluate(async ({paths, shell}) => {
        const names = await caches.keys()
        const cacheName = names.find(name => name.startsWith('weft-shell:'))
        if (!cacheName) return {cacheName:null,missing:paths}
        const cache = await caches.open(cacheName)
        const keys = new Set((await cache.keys()).map(request => new URL(request.url).pathname))
        return {cacheName, missing:paths.filter(path => !keys.has(path)), staged:(await cache.match(shell))?.headers.get('x-weft-notebook-staged')}
    }, {paths,shell})
    console.log('Verified local public cache', JSON.stringify(inventory))
    assert.equal(inventory.staged, '1')
    assert.equal(inventory.missing.length, 0)
    await context.setOffline(true)
    const online = await page.evaluate(() => fetch('/robots.txt?connectivity-proof', {cache:'no-store'}).then(() => true, () => false))
    assert.equal(online, false, 'Browser network emulation did not take effect')
    const response = await page.goto(origin + '/app/public-offline-check/synthetic-page', {waitUntil:'domcontentloaded'})
    assert.equal(response.status(),200)
    assert.equal(response.fromServiceWorker(),true)
    const nodes = paths.filter(path => /^\/_app\/immutable\/nodes\/[^/]+\.js$/.test(path))
    const offlineImports = await page.evaluate(async (nodes) => {
        return await Promise.all(nodes.map(async path => {
            try { await import(path); return {path,ok:true} }
            catch (error) { return {path,ok:false,reason:String(error)} }
        }))
    }, nodes)
    console.log('Offline node modules', JSON.stringify(offlineImports))
    console.log('Failed static browser requests', JSON.stringify([...staticFailures]))
    assert.ok(nodes.length && offlineImports.every(row => row.ok))
    assert.equal(await page.getByRole('heading', {name:'500',exact:true}).count(), 0)
    assert.equal(issues.length,0)
    console.log('Fresh public shell, complete cache and offline module evaluation passed. No account or notebook data used.')
} finally {
    await browser.close()
}
