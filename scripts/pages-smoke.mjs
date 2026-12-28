import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const routes = [['/', 'index.html'], ['/library', 'library.html'], ['/mac-editor', 'mac-editor.html']]
const marker = (sha, route) => `<meta name="weft-build" content="${sha}:${route}">`

function hasMarker(html, sha, route) {
    const value = (tag, attribute) => {
        const m = new RegExp(`\\s${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
        return m?.[1] ?? m?.[2] ?? m?.[3]
    }
    return [...html.matchAll(/<meta\b[^>]*>/gi)].some(([tag]) =>
        value(tag, 'name') === 'weft-build' && value(tag, 'content') === `${sha}:${route}`,
    )
}

function entries(html, url) {
    const paths = [...html.matchAll(/["']((?:\/|\.\/|\.\.\/)?_app\/immutable\/(?:entry|chunks|nodes)\/[\w.-]+\.js)["']/g)]
        .map(([, path]) => new URL(path, url))
    return [...new Set(paths.filter((path) => path.origin === url.origin).map((path) => path.pathname))].sort()
}

function fetchAsset(url) {
    // Module requests and plain GETs can use different CDN cache entries.
    const headers = url.pathname.endsWith('.js') ? { origin: url.origin } : undefined
    return fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8_000) })
}

async function request(url, mime, retries = 0) {
    const res = await fetchAsset(url)
    if (res.status !== 200 || !mime.test(res.headers.get('content-type') ?? '')) {
        await res.body?.cancel()
        // Pages and the relay deploy concurrently. The proxy can answer
        // while the new relay is verifying its first backup.
        if (retries && [502, 503, 504].includes(res.status)) {
            await delay(2_000)
            return request(url, mime, retries - 1)
        }
        throw new Error(`Unexpected status/type at ${url.pathname}: ${res.status} ${res.headers.get('content-type')}`)
    }
    if (url.pathname === '/mac-editor' && (
        !res.headers.get('content-security-policy')?.includes('frame-ancestors http://127.0.0.1:*') ||
        !res.headers.get('content-security-policy')?.includes("connect-src 'self' blob: data:") ||
        res.headers.get('referrer-policy') !== 'no-referrer'
    )) {
        await res.body?.cancel()
        throw new Error('Missing Mac editor isolation headers')
    }
    const contents = await res.text()
    if (!contents.trim()) throw new Error(`Empty response at ${url.pathname}`)
    return contents
}

if (process.argv[2] === 'relay' || process.argv[2] === 'rollout') {
    const rollout = process.argv[2] === 'rollout'
    const url = new URL(process.argv[3].replace(/\/+$/, '') + '/api/health')
    const health = JSON.parse(await request(url, /application\/json/, 12))
    const modes = rollout || process.argv[4] === '--hosted' ? ['clerk'] : ['clerk', 'password']
    // The previous hosted release reports libraryAccess but no protocol.
    // Only automatic rollouts may pause here. Publishing always requires v3.
    const waiting = rollout && !Object.hasOwn(health, 'protocol')
    if (health.daemon !== 'weft-cloud' || (!waiting && health.protocol !== 3) || health.encryptedOnly !== true ||
        health.libraryAccess !== true || !modes.includes(health.authMode)) {
        throw new Error('Upgrade the relay to encrypted sync protocol 3 before publishing the editor.')
    }
    if (rollout) console.log(waiting ? 'incompatible' : 'ready')
    process.exit(0)
}

const [mode, build, sha, origin = 'https://weft.page', once] = process.argv.slice(2)
if ((once !== undefined && once !== '--once') || !['stamp', 'verify'].includes(mode) || !build || !/^[0-9a-f]{40}$/.test(sha ?? '')) {
    throw new Error('Usage: node scripts/pages-smoke.mjs <stamp|verify> BUILD_DIR DEPLOY_SHA [ORIGIN] [--once]')
}

if (mode === 'stamp') {
    const fonts = await readdir(join(build, 'fonts')).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
    })
    if (fonts.includes('native-profile')) {
        throw new Error('Public Pages build contains staged reMarkable font assets')
    }
}

const shells = await Promise.all(routes.map(async ([route, file]) => {
    const url = new URL(route, origin)
    const path = join(build, file)
    const html = await readFile(path, 'utf8')
    const paths = entries(html, url)
    if (!paths.some(path => path.includes('/entry/')) || !html.includes('</head>')) throw new Error(`Missing build shell at ${route}`)
    if (mode === 'stamp') {
        await writeFile(path, html.replace('</head>', `${marker(sha, route)}\n</head>`))
        // Svelte's precompressed shells predate the stamp. Pages can compress
        // the stamped HTML itself; leave all other precompressed assets intact.
        await Promise.all(['br', 'gz'].map(ext => rm(`${path}.${ext}`, { force: true })))
    } else if (!hasMarker(html, sha, route)) {
        throw new Error(`Missing expected deployment marker in the local shell at ${route}`)
    }
    return { route, url, paths }
}))

if (mode === 'verify') {
    let lastError
    const attempts = once ? 1 : 12
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const modules = new Set()
            for (const { route, url, paths } of shells) {
                const html = await request(url, /^text\/html(?:;|$)/i)
                if (!hasMarker(html, sha, route)) throw new Error(`Wrong deployment or shell at ${route}`)
                const live = entries(html, url)
                if (JSON.stringify(live) !== JSON.stringify(paths)) throw new Error(`Wrong app entry references at ${route}`)
                for (const path of live) modules.add(path)
            }
            // An edge still serving the old fallback can cache HTML at new script URLs.
            const missing = await fetchAsset(new URL(`/_app/immutable/chunks/missing-${sha}.js`, origin))
            await missing.body?.cancel()
            if (missing.status !== 404) throw new Error(`Expected 404 for missing scripts, got ${missing.status}`)
            await Promise.all([...modules].map(path => request(new URL(path, origin), /^(?:text|application)\/(?:x-)?(?:javascript|ecmascript)(?:;|$)/i)))
            console.log(`Verified /, /library and /mac-editor on ${sha} and loaded ${modules.size} startup modules`)
            lastError = undefined
            break
        } catch (error) {
            lastError = error
            if (attempt + 1 < attempts) await delay(5000)
        }
    }
    if (lastError) throw lastError
}
