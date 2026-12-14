/// <reference lib="webworker" />
import { base, build, files, version } from '$service-worker'
import { legacyPlace } from './lib/library-link'

const worker = self as unknown as ServiceWorkerGlobalScope
const cachePrefix = `weft-shell:${worker.registration.scope}:`
const cacheName = cachePrefix + version
const shell = `${base}/library.html`
const cleanShell = `${base}/library`
const environment = `${base}/_app/env.js`
const offlineEnvironmentQuery = `?weft-offline=${encodeURIComponent(version)}`
const manifestPath = `${base}/_app/offline-notebook.json`
const stagedHeader = 'x-weft-notebook-staged'
const activationHeader = 'x-weft-notebook-activated'
const entryPaths = ['start', 'app'].map(name => build.find(path => path.startsWith(`${base}/_app/immutable/entry/${name}.`)))
const immutable = new Set(build.filter((path) => path.startsWith(`${base}/_app/immutable/`)))
const fonts = files.filter((path) => path.startsWith(`${base}/fonts/`) && /\.(?:[ot]tf|woff2?)$/.test(path))
const notesModuleDirectory = `${base}/fonts/native-profile/`
const notesModules = new Set(files.filter(path => path.startsWith(notesModuleDirectory) &&
    /^[a-f0-9]{64}\/notes-[a-f0-9]{64}\.wasm$/.test(path.slice(notesModuleDirectory.length))))
const publicAssets = new Set([environment, ...immutable, ...fonts])

// Vite emits the ink workers after SvelteKit collects its build list.
// Each worker must match its manifest digest before offline use.
const rendererWorkerDirectory = `${base}/_app/immutable/workers/`
function isRendererWorker(path: string): boolean {
    return path.startsWith(rendererWorkerDirectory) &&
        /^(?:paper-pro|ink-band)\.worker-[\w-]+\.js$/.test(path.slice(rendererWorkerDirectory.length))
}

async function fetchPublicFile(path: string, alreadyRequested = false, refresh = false): Promise<Response> {
    const cache = refresh ? 'reload' : alreadyRequested || immutable.has(path) ? 'force-cache'
        : path === shell || path === environment ? 'reload' : 'default'
    const options: RequestInit = { credentials: 'omit', redirect: 'error', cache }
    let response: Response
    try {
        response = await fetch(path, options)
    } catch (error) {
        if (path !== shell) throw error
        // Pages redirects .html URLs. Fetch the known same-origin clean URL
        // directly so the cached response itself isn't a redirected response.
        response = await fetch(cleanShell, options)
    }
    const type = response.headers.get('content-type')?.split(';')[0]?.trim()
    const usable = path === shell ? type === 'text/html'
        : /\.m?js$/.test(path) ? /^(?:text|application)\/(?:java|ecma)script$/.test(type ?? '')
        : path.endsWith('.css') ? type === 'text/css' : !!type && type !== 'text/html'
    const sensitive = /(?:no-store|private)/i.test(response.headers.get('cache-control') ?? '') ||
        /(?:^|,\s*)(?:cookie|authorization|\*)(?:\s*,|$)/i.test(response.headers.get('vary') ?? '')
    if (!response.ok || !usable || sensitive) {
        throw new Error(`Unavailable public editor asset: ${path}`)
    }
    return response
}

async function notebookManifest(): Promise<{ assets: string[]; stableHashes: Record<string, string> }> {
    const response = await fetch(manifestPath, { credentials: 'omit', redirect: 'error', cache: 'reload' })
    if (!response.ok) throw new Error('Missing offline notebook manifest')
    const manifest = await response.json() as {
        version?: unknown
        assets?: unknown
        stableHashes?: Record<string, string>
    }
    const { assets, stableHashes } = manifest
    if (manifest.version !== version || !Array.isArray(assets) ||
        !entryPaths.every(path => !!path && assets.includes(path)) ||
        !assets.every((path): path is string => typeof path === 'string' && path !== environment &&
            (publicAssets.has(path) || isRendererWorker(path) || notesModules.has(path))) ||
        ![environment, ...assets.filter(path => !immutable.has(path) || isRendererWorker(path))]
            .every(path => /^[a-f0-9]{64}$/.test(stableHashes?.[path] ?? ''))) {
        throw new Error('The offline notebook manifest is not for this build')
    }
    return { assets: [...new Set(assets)], stableHashes: stableHashes! }
}

async function matchesBuild(response: Response, hash: string): Promise<boolean> {
    const bytes = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer())
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('') === hash
}

async function stageAsset(cache: Cache, path: string, hash?: string, previousName?: string): Promise<void> {
    // The predecessor can be retired while this release stages. Looking up
    // its name must not recreate an empty cache after that happens.
    const old = previousName ? await caches.match(path, { cacheName: previousName }) : undefined
    // Reuse immutable URLs. A stable filename is safe only when its bytes
    // match, even if the response was freshly downloaded during a rollout.
    const response = old && (!hash || await matchesBuild(old, hash)) ? old : await fetchPublicFile(path, false, !!hash)
    if (hash && response !== old && !await matchesBuild(response, hash)) {
        throw new Error(`Offline notebook asset is not from this build: ${path}`)
    }
    await cache.put(path, response)
}

worker.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const html = await fetchPublicFile(shell)
        const source = await html.clone().text()
        if (!entryPaths.every(entry => entry && source.includes(entry.slice(entry.lastIndexOf('/') + 1)))) {
            throw new Error('The notebook shell and editor assets are from different builds')
        }
        const { assets, stableHashes } = await notebookManifest()
        const keys = await caches.keys()
        const previousName = keys.find(key => key !== cacheName && key.startsWith(cachePrefix))
        const wasPresent = keys.includes(cacheName)
        const cache = await caches.open(cacheName)
        try {
            await stageAsset(cache, environment, stableHashes[environment])
            // Resource Timing can omit earlier loads on the first visit.
            // Complete the verified editor cache before publishing its shell.
            for (let i = 0; i < assets.length; i += 4) {
                await Promise.all(assets.slice(i, i + 4).map(path => stageAsset(cache, path, stableHashes[path], previousName)))
            }
            // A cached shell must keep its own environment even if the
            // network is available by the time its modules are requested.
            const headers = new Headers(html.headers)
            for (const name of ['content-encoding', 'content-length', 'etag', stagedHeader, activationHeader]) headers.delete(name)
            const priorShell = wasPresent ? await cache.match(shell) : undefined
            const priorActivation = priorShell?.headers.get(activationHeader)
            if (priorActivation) headers.set(activationHeader, priorActivation)
            headers.set(stagedHeader, '1')
            const pinned = source.replaceAll(`"${environment}"`, `"${environment}${offlineEnvironmentQuery}"`)
            await cache.put(shell, new Response(pinned, { headers }))
        } catch (error) {
            // Reinstalling a previously served artifact must not destroy
            // its existing offline files when this attempt is interrupted.
            if (!wasPresent) await caches.delete(cacheName).catch(() => {})
            throw error
        }
    })())
})

async function isUsablePredecessor(cacheName: string): Promise<boolean> {
    const lookup = (path: string) => caches.match(path, { cacheName })
    const html = await lookup(shell)
    if (!html || !await lookup(environment)) return false
    if (html.headers.get(stagedHeader) === '1') return true
    // Before staging existed, the browser warmed a visited editor itself.
    // Do not retain a downloaded shell that never finished its boot preloads.
    const source = await html.text()
    const preloads = Array.from(source.matchAll(/href="([^"]+)"/g), match => match[1]!)
        .filter(path => path.startsWith(`${base}/_app/immutable/`))
    return ['start', 'app'].every(entry => preloads.some(path =>
        path.startsWith(`${base}/_app/immutable/entry/${entry}.`))) &&
        (await Promise.all(preloads.map(lookup))).every(Boolean)
}

worker.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        // CacheStorage keys are in creation order. While this worker was
        // waiting, a still newer worker may have started staging its cache.
        // Retire predecessors only, never that newer worker's files.
        const keys = (await caches.keys()).filter(key => key.startsWith(cachePrefix))
        const current = keys.indexOf(cacheName)
        if (current !== -1) {
            const shells = await Promise.all(keys.map(cacheName => caches.match(shell, { cacheName })))
            const activationOrder = shells.map(response => Number(response?.headers.get(activationHeader)) || 0)
            const currentShell = shells[current]
            if (currentShell) {
                const headers = new Headers(currentShell.headers)
                headers.set(activationHeader, String(Math.max(...activationOrder) + 1))
                await (await caches.open(cacheName)).put(shell, new Response(currentShell.body, { headers }))
            }

            // After a rollback the immediately prior active artifact need
            // not be the last one physically created. For completed caches,
            // prefer its durable activation order. Pre-staging caches use
            // creation order, and later in-progress caches remain untouched.
            const predecessors = keys.slice(0, current).map((key, index) => ({ key, order: activationOrder[index]! })).reverse()
                .sort((a, b) => b.order - a.order)
            let keptUsable = false
            for (const { key } of predecessors) {
                if (!keptUsable && await isUsablePredecessor(key)) keptUsable = true
                else await caches.delete(key)
            }
        }
        await worker.clients.claim()
    })())
})

async function cached(path: string): Promise<Response | undefined> {
    return (await caches.open(cacheName)).match(path)
}

// Write a public asset at most once even if the first visit report and a
// controlled fetch coincide. The caller can still consume the response.
const loading = new Map<string, Promise<Response>>()
async function cacheAsset(path: string, alreadyRequested = false): Promise<Response> {
    let pending = loading.get(path)
    if (!pending) {
        pending = (async () => {
            const cache = await caches.open(cacheName)
            const prior = await cache.match(path)
            if (prior) return prior
            const response = await fetchPublicFile(path, alreadyRequested)
            await cache.put(path, response.clone()).catch(() => {})
            return response
        })()
        loading.set(path, pending)
        void pending.finally(() => loading.delete(path)).catch(() => {})
    }
    return (await pending).clone()
}

let warmQueue = Promise.resolve()
worker.addEventListener('message', (event) => {
    const message = event.data as { type?: unknown; paths?: unknown } | null
    if (message?.type !== 'cache-notebook-assets' || !Array.isArray(message.paths)) return
    const paths = [...new Set(message.paths.filter((path): path is string =>
        typeof path === 'string' && publicAssets.has(path),
    ))]
    // Warm the public resources fetched before the first worker took control.
    // Reuse HTTP-cache bytes downloaded by that visit when available.
    warmQueue = warmQueue.then(async () => {
        for (let offset = 0; offset < paths.length; offset += 3) {
            await Promise.allSettled(paths.slice(offset, offset + 3).map(path => cacheAsset(path, true)))
        }
    })
    event.waitUntil(warmQueue)
})

worker.addEventListener('fetch', (event) => {
    const { request } = event
    const url = new URL(request.url)
    if (request.method !== 'GET' || url.origin !== worker.location.origin) return

    if (request.mode === 'navigate' && (url.pathname.startsWith('/app/') || url.pathname === cleanShell)) {
        const hash = legacyPlace(url)
        if (hash) return event.respondWith(Response.redirect(new URL(cleanShell + hash, url)))
    }
    const start = url.pathname === base + '/'
    if (request.mode === 'navigate' && (start || url.pathname === cleanShell || url.pathname === cleanShell + '/')) {
        event.respondWith((async () => {
            // Keep the online home page. When the installed app starts
            // offline, boot the cached shell at its real SvelteKit route.
            const fallback = async () => {
                const html = await cached(shell)
                return start && html ? Response.redirect(new URL(cleanShell, url)) : html
            }
            try {
                const response = await fetch(request)
                // A relay or proxy may still answer during a release outage.
                if (response.status !== 404 && response.status < 500) return response
                return (await fallback()) ?? response
            } catch {
                return (await fallback()) ?? Response.error()
            }
        })())
    } else if (url.pathname === environment && url.search === offlineEnvironmentQuery) {
        event.respondWith(cached(environment).then(response => response ?? Response.error()))
    } else if (!url.search && url.pathname === environment) {
        // An online navigation may load a newer HTML build while the old
        // worker is still active. Never inject that old worker's environment
        // into the new page, or replace the old cache's own offline copy.
        event.respondWith(fetchPublicFile(environment).catch(async () => (await cached(environment)) ?? Response.error()))
    } else if (!url.search && (isRendererWorker(url.pathname) || notesModules.has(url.pathname))) {
        // Only the install manifest may cache the verified renderer binaries.
        event.respondWith(cached(url.pathname).then(response => response ?? fetch(request)))
    } else if (!url.search && publicAssets.has(url.pathname)) {
        event.respondWith(cacheAsset(url.pathname).catch(() => fetch(request)))
    }
})
