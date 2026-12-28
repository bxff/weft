// Serve exactly the release files, under a different site than the 127.0.0.1
// library. There is no relay, login, notebook endpoint or fallback page.
import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { once } from 'node:events'

export async function editorSite(markers) {
    const website = new URL('../../web/build/', import.meta.url)
    const kit = await realpath(new URL('../../web/node_modules/@sveltejs/kit/package.json', import.meta.url))
    const sirv = createRequire(kit)('sirv')
    const serve = sirv(await realpath(website), { extensions: ['html'] })
    const headers = await readFile(new URL('_headers', website), 'utf8')
    const policy = headers.match(/\/mac-editor\n((?:  .+\n?)+)/)[1].trim().split('\n')
    // Visiting the site online must not be what saves this route for
    // offline use. The worker can install after the first frame is gone.
    const shell = await readFile(new URL('mac-editor.html', website), 'utf8')
    const manifest = JSON.parse(await readFile(new URL('_app/offline-notebook.json', website), 'utf8'))
    const assets = Array.from(shell.matchAll(/href="(\/_app\/immutable\/[^"]+)"/g), match => match[1])
    assert(assets.length)
    for (const asset of assets) assert(manifest.assets.includes(asset), 'Not staged for offline use: ' + asset)
    const invalid = []
    let requests = 0, offline = false, missed = 0
    const server = createServer((req, res) => {
        const { pathname, search } = new URL(req.url, 'http://localhost')
        const values = JSON.stringify([req.url, req.headers])
        if (req.method !== 'GET' || search || req.headers.authorization || req.headers.cookie ||
            req.headers['content-length'] || req.headers['transfer-encoding'] ||
            req.headers.referer?.includes('127.0.0.1') || markers.some(value => values.includes(value)) ||
            !/^\/(?:mac-editor$|library(?:\.html)?$|_app\/|fonts\/|icons\/|service-worker\.js$|weft\.(svg|webmanifest)$)/.test(pathname)) {
            invalid.push([req.method, pathname])
            res.writeHead(403).end()
            return
        }
        if (pathname === '/mac-editor') {
            requests++
            for (const line of policy) {
                const [name, ...value] = line.trim().split(': ')
                res.setHeader(name, value.join(': '))
            }
        }
        if (offline) {
            missed++
            res.writeHead(503).end()
            return
        }
        serve(req, res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return {
        origin: 'http://localhost:' + server.address().port,
        offline(value) { offline = value },
        get requests() { return requests },
        get missed() { return missed },
        async close() {
            const closed = once(server, 'close')
            server.close()
            server.closeAllConnections()
            await closed
            assert.deepEqual(invalid, [], 'Unexpected request to the static editor server')
        },
    }
}
