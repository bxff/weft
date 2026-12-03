import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brotliCompressSync } from 'node:zlib'
import { libraryProxy } from './pages-library-proxy.mjs'

const front = 'https://app.example'
const relay = 'https://relay.example'
const assets = { ASSETS: { fetch: () => new Response('static asset') } }

test('same-origin manifest forwards only the bearer to a fixed destination and never caches the result', async () => {
    const proxy = libraryProxy(relay, async (target, init) => {
        assert.equal(target.href, relay + '/api/documents')
        assert.equal(init.redirect, 'manual')
        assert.equal(init.cache, 'no-store')
        assert.deepEqual(init.headers, {
            authorization: 'Bearer fixture',
            accept: 'application/json',
            'cache-control': 'no-store',
            'accept-encoding': 'identity',
        })
        return Response.json({ documents: [{ id: 'fixture' }] }, { headers: {
            'access-control-allow-origin': '*', 'cache-control': 'public, max-age=3600',
            'set-cookie': 'private-fixture=unused',
        } })
    })
    const request = new Request(front + '/api/documents?url=https://elsewhere.example', { headers: {
        authorization: 'Bearer fixture', cookie: 'private-fixture=unused', 'sec-fetch-site': 'same-origin',
    } })
    const response = await proxy.fetch(request, assets)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('access-control-allow-origin'), null)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.deepEqual(await response.json(), { documents: [{ id: 'fixture' }] })
})

test('a private catalogue validator makes a round trip through the hosted gateway', async () => {
    const etag = 'W/"fixture-revision"'
    const proxy = libraryProxy(relay, (_, { headers }) => headers['if-none-match'] === etag
        ? new Response(null, { status: 304, headers: { etag } })
        : Response.json({ documents: [] }, { headers: { etag } }))
    const request = headers => proxy.fetch(new Request(front + '/api/documents', { headers: {
        authorization: 'Bearer fixture', ...headers,
    } }), assets)
    const first = await request({})
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('etag'), etag)
    const next = await request({ 'if-none-match': etag })
    assert.equal(next.status, 304)
    assert.equal(next.headers.get('etag'), etag)
    assert.equal(next.headers.get('cache-control'), 'private, no-store')
    assert.equal(await next.text(), '')
})

test('outside the exact authenticated GET, no credentials or writes reach the upstream', async () => {
    const proxy = libraryProxy(relay, () => assert.fail('Unexpected upstream request'))
    const request = (path, init) => proxy.fetch(new Request(front + path, init), assets)
    assert.equal(await (await request('/library')).text(), 'static asset')
    assert.equal(await (await request('/api/documents/id')).text(), 'static asset')
    assert.equal((await request('/api/documents')).status, 401)
    assert.equal((await request('/api/documents', { method: 'PUT' })).status, 405)
    assert.equal((await request('/api/documents', { headers: {
        origin: 'https://other.example', authorization: 'Bearer fixture',
    } })).status, 403)
})

test('unexpected HTML and redirects never reach the application origin; relay 401 stays 401', async () => {
    const request = new Request(front + '/api/documents', { headers: { authorization: 'Bearer fixture' } })
    for (const upstream of [
        new Response('<html><body>synthetic</body></html>', { headers: { 'content-type': 'text/html' } }),
        Response.redirect('https://other.example'),
    ]) {
        const result = await libraryProxy(relay, () => upstream).fetch(request, assets)
        assert.equal(result.status, 502)
        assert.equal(result.headers.get('location'), null)
    }
    const authError = await libraryProxy(relay, () => Response.json({ error: 'unauthorized' }, { status: 401 })).fetch(request, assets)
    assert.equal(authError.status, 401)
})

const pageRead = '/api/page-read/test-doc/test-page/'
const signed = { authorization: 'Bearer fixture', 'sec-fetch-site': 'same-origin' }

test('checkpoint gateway preserves an encoded stream and its sync proof without forwarding cookies', async () => {
    const bytes = brotliCompressSync(Buffer.from('checkpoint bytes'))
    const proof = {
        'x-snapshot-seq': '4', 'x-snapshot-op-seq': '2', 'x-snapshot-revert': '1',
        'x-snapshot-complete': '1', 'x-weft-snapshot-authority': 'fixture',
        'x-weft-guarded-save': '1', 'x-weft-native-text-convergence': '1',
        'x-weft-snapshot-recovery': '1', 'x-weft-recoverable-snapshot': '1',
    }
    const proxy = libraryProxy(relay, async (target, init) => {
        assert.equal(target.href, relay + '/api/documents/test-doc/pages/test-page/snapshot')
        assert.equal(init.redirect, 'manual')
        assert.equal(init.cache, 'no-store')
        assert.deepEqual(init.headers, {
            authorization: 'Bearer fixture', 'cache-control': 'no-store',
            'accept-encoding': 'br, gzip', 'x-if-snapshot-seq-gt': '3',
        })
        return new Response(bytes, { headers: {
            'content-type': 'application/octet-stream', 'content-encoding': 'br',
            'cache-control': 'public, max-age=3600', 'set-cookie': 'fixture=unused',
            'access-control-allow-origin': '*', ...proof,
        } })
    }, true)
    const response = await proxy.fetch(new Request(front + pageRead + 'snapshot', { headers: {
        ...signed, 'accept-encoding': 'br, gzip', 'x-if-snapshot-seq-gt': '3', cookie: 'fixture=unused',
    } }), assets)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-encoding'), 'br')
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
    for (const [name, value] of Object.entries(proof)) assert.equal(response.headers.get(name), value)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
})

test('checkpoint and operation gateway preserve empty, unchanged, and truncated replies', async () => {
    for (const status of [204, 304, 410]) {
        const kind = status === 410 ? 'ops' : 'snapshot'
        const proxy = libraryProxy(relay, async (target) => {
            assert.equal(target.pathname, '/api/documents/test-doc/pages/test-page/' + kind)
            assert.equal(target.search, kind === 'ops' ? '?since=9' : '')
            const headers = { 'x-weft-snapshot-authority': 'fixture' }
            return status === 410 ? Response.json({ floorSeq: 10 }, { status, headers })
                : new Response(null, { status, headers })
        }, true)
        const response = await proxy.fetch(new Request(front + pageRead + (
            kind === 'ops' ? kind + '?since=9' : kind
        ), { headers: { ...signed, 'x-if-snapshot-seq-gt': '4' } }), assets)
        assert.equal(response.status, status)
        assert.equal(response.headers.get('x-weft-snapshot-authority'), 'fixture')
        if (kind === 'ops') assert.deepEqual(await response.json(), { floorSeq: 10 })
        else assert.equal(await response.text(), '')
    }
})

test('page gateway rejects unsigned, cross-origin, write and unexpected cursor requests', async () => {
    const proxy = libraryProxy(relay, () => assert.fail('Unexpected upstream request'), true)
    const open = (route, init) => proxy.fetch(new Request(front + pageRead + route, init), assets)
    assert.equal((await open('snapshot')).status, 401)
    assert.equal((await open('snapshot', { headers: { ...signed, origin: 'https://other.example' } })).status, 403)
    assert.equal((await open('snapshot', { method: 'PUT', headers: signed })).status, 405)
    assert.equal((await open('snapshot?guarded-text-aliases=4', { headers: signed })).status, 400)
    assert.equal((await open('ops?since=5&since=6', { headers: signed })).status, 400)
    assert.equal((await open('ops?since=5&destination=other', { headers: signed })).status, 400)
    assert.equal(await (await open('snapshot-batch', { headers: signed })).text(), 'static asset')
    const disabled = libraryProxy(relay, () => assert.fail('Gateway is off'))
    assert.equal(await (await disabled.fetch(new Request(front + pageRead + 'snapshot', { headers: signed }), assets)).text(), 'static asset')
})

test('page gateway rejects a redirect or an unexpected success body', async () => {
    const request = new Request(front + pageRead + 'snapshot', { headers: signed })
    for (const upstream of [Response.redirect('https://other.example'),
        new Response('<script>fixture</script>', { headers: { 'content-type': 'text/html' } })]) {
        const response = await libraryProxy(relay, () => upstream, true).fetch(request, assets)
        assert.equal(response.status, 502)
        assert.equal(response.headers.get('location'), null)
    }
})
