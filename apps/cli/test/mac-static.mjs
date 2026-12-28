// Exercise both actual packaged listeners. The editor only has static
// public files and cannot be used as an alternative origin for the API.
import assert from 'node:assert/strict'
import { request } from 'node:http'

export async function checkEditor(session) {
    const { editorOrigin, url } = session
    const { origin, hash } = new URL(url)
    assert.match(editorOrigin, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.notEqual(editorOrigin, origin)
    const main = await fetch(origin)
    const frame = await fetch(editorOrigin + '/mac-editor')
    for (const [response, peer, policy] of [
        [main, editorOrigin, "frame-ancestors 'none'; frame-src " + editorOrigin + '/mac-editor'],
        [frame, origin, "frame-src 'none'; frame-ancestors " + origin],
    ]) {
        assert.equal(response.status, 200)
        const csp = response.headers.get('content-security-policy')
        assert(csp.endsWith(policy))
        assert.match(csp, /default-src 'none'; connect-src 'self' blob: data:; script-src 'self' 'wasm-unsafe-eval';/)
        assert(!csp.includes('https:') && !csp.includes('*'))
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
        assert.equal(response.headers.get('cache-control'), 'no-store')
        const html = await response.text()
        assert(html.includes('name="weft-peer" content="' + peer + '"'))
        assert(!html.includes(hash.slice(1)) && !html.includes('weft.page'))
        for (const [, path] of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) {
            const asset = await fetch(new URL(path, response.url))
            assert.equal(asset.status, 200, path)
            assert((await asset.arrayBuffer()).byteLength > 0)
        }
    }
    const rejected = await new Promise((resolve, reject) => {
        request(editorOrigin + '/mac-editor', { headers: { host: new URL(origin).host } }, res => {
            res.resume()
            resolve(res.statusCode)
        }).on('error', reject).end()
    })
    assert.equal(rejected, 403)
    for (const path of ['/', '/mac.js', '/service-worker.js', '/index.html', '/api/profiles']) {
        assert.equal((await fetch(editorOrigin + path)).status, 404, path)
    }
    const headers = { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' }
    const denied = await fetch(editorOrigin + '/api/profiles', { method: 'POST', body: '{}', headers })
    assert.equal(denied.status, 404)
    assert(!denied.headers.has('access-control-allow-origin'))
    const cross = await fetch(origin + '/api/profiles', { method: 'POST', body: '{}', headers: { ...headers, origin: editorOrigin } })
    assert.equal(cross.status, 403)
    assert(!cross.headers.has('access-control-allow-origin'))
    assert.equal((await fetch(origin + '/mac-editor')).status, 404)
    for (const path of ['/weft_revisions_bg.wasm', '/fonts/rm/NotoSans-Bold.woff2', '/translations/ja.json']) {
        const asset = await fetch(editorOrigin + path)
        assert.equal(asset.status, 200, path)
        assert((await asset.arrayBuffer()).byteLength > 0)
    }
}
