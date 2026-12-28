// Run from package-smoke with the installed package under a fresh home.
// This file never starts a desktop application or touches the real library.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { request } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function macPackage(consumer) {
    const dist = join(consumer, 'node_modules/@bxff/weft/dist')
    const { startMac } = await import(pathToFileURL(join(dist, 'mac.js')).href)
    const home = join(consumer, 'demo')
    const root = join(home, 'Library/Containers/com.remarkable.desktop/Data/Library/Application Support/remarkable/desktop')
    await mkdir(root, { recursive: true })
    const doc = randomUUID(), page = randomUUID()
    const json = (name, data) => writeFile(join(root, name), JSON.stringify(data))
    await json(doc + '.metadata', { type: 'DocumentType', visibleName: 'Draft' })
    await json(doc + '.content', { formatVersion: 2, fileType: 'notebook', cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } })
    const { server, url } = await startMac(home, true)
    const { origin, hostname, hash } = new URL(url)
    assert.equal(hostname, '127.0.0.1')
    assert.match(hash, /^#[0-9a-f]{64}$/)
    const headers = { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' }
    const call = (action, body = {}, override = {}) => fetch(origin + '/api/' + action, {
        method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify(body),
    })
    try {
        const index = await fetch(origin)
        assert.equal(index.status, 200)
        assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/)
        assert.equal(index.headers.get('cache-control'), 'no-store')
        const html = await index.text()
        assert.ok(!html.includes(hash.slice(1)))
        const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(m => m[1])
        assert.ok(assets.some(name => name.endsWith('.js')))
        assert.ok(assets.some(name => name.endsWith('.css')))
        for (const name of [...assets, '/weft_revisions_bg.wasm', '/fonts/JetBrainsMono.woff2']) {
            const res = await fetch(origin + name)
            assert.equal(res.status, 200, name)
            assert.ok((await res.arrayBuffer()).byteLength > 0)
        }
        assert.equal((await fetch(origin + '/cli.js')).status, 404)
        const otherHost = await new Promise((resolve, reject) => {
            request(origin, { headers: { host: 'different.example' } }, res => {
                res.resume()
                resolve(res.statusCode)
            }).on('error', reject).end()
        })
        assert.equal(otherHost, 403)
        for (const override of [{ origin: 'null' }, { origin: 'https://other.example' }, { authorization: '' }]) {
            const res = await call('profiles', {}, override)
            assert.equal(res.status, 403)
            assert.ok(!res.headers.has('access-control-allow-origin'))
            assert.ok(!(await res.text()).includes(home))
        }
        const { ids, readOnly } = await (await call('profiles')).json()
        assert.equal(readOnly, true)
        assert.equal(ids.length, 1)
        const profile = ids[0]
        assert.equal((await call('library', { profile: root })).status, 409)
        assert.equal((await (await call('library', { profile })).json())[0].id, doc)
        const id = { profile, doc, page }
        const opened = await (await call('page', id)).json()
        assert.equal(opened.state, 'original')
        assert.equal((await call('document', { ...id, doc: '..' })).status, 409)
        assert.equal((await call('asset', { ...id, name: '../something.png' })).status, 409)
        for (const action of ['save', 'archive', 'send']) {
            const response = await call(action, { ...id, ...opened, confirm: 'send-page' })
            assert.equal(response.status, 409)
            assert.match((await response.json()).error, /read-only/)
        }
    } finally {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    }
    await launcherSession(consumer, dist, home, doc, page)
}

// Exercise the Finder launcher's process boundary in Linux CI, too. Only the
// native app itself needs AppKit. Losing its input pipe must close the server.
async function launcherSession(consumer, dist, home, doc, page) {
    const cwd = join(consumer, 'Try Weft.app/Contents/Resources')
    await mkdir(cwd, { recursive: true })
    await cp(new URL('../mac/session.mjs', import.meta.url), join(cwd, 'session.mjs'))
    await cp(join(dist, 'mac.js'), join(cwd, 'mac.mjs'))
    await cp(join(dist, 'weft_revisions_bg.wasm'), join(cwd, 'weft_revisions_bg.wasm'))
    await cp(join(dist, 'mac'), join(cwd, 'mac'), { recursive: true })
    const ink = await readFile(new URL('../../../fixtures/ferrari-bridge-real-page.rm', import.meta.url), 'base64')
    const launch = () => spawn(process.execPath, ['session.mjs'], {
        cwd, env: { HOME: home, PATH: '' }, timeout: 10_000,
    })
    for (const method of ['end', 'destroy']) {
        const child = launch()
        const closed = once(child, 'close')
        const lines = createInterface({ input: child.stdout })
        let spare, save
        try {
            const [address] = await Promise.race([once(lines, 'line'), closed])
            const { hostname, origin, hash } = new URL(address)
            assert.equal(hostname, '127.0.0.1')
            assert.match(hash, /^#[a-f0-9]{64}$/)
            const headers = { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' }
            const call = async (action, data) => {
                const response = await fetch(origin + '/api/' + action, {
                    method: 'POST', headers, body: JSON.stringify(data),
                })
                assert.equal(response.status, 200)
                return response.json()
            }
            const { ids, readOnly } = await call('profiles', {})
            assert.equal(readOnly, false)
            assert.equal(ids.length, 1)
            const id = { profile: ids[0], doc, page }
            const opened = await call('page', id)
            // Edge can open a connection without sending a single HTTP request.
            // server.close() alone waits indefinitely for that connection.
            spare = connect(+new URL(origin).port, hostname)
            await once(spare, 'connect')
            if (method === 'end') {
                // Start a real save. Hold its body until closing the spare socket
                // proves the launcher has already begun to shut down.
                assert.equal(opened.state, 'original')
                const body = JSON.stringify({ ...id, base: opened.base, version: opened.version, ink, overlay: '' })
                save = request(origin + '/api/save', {
                    method: 'POST',
                    headers: { ...headers, expect: '100-continue', 'content-length': Buffer.byteLength(body), connection: 'close' },
                })
                const ready = once(save, 'continue')
                const reply = once(save, 'response')
                save.flushHeaders()
                await ready
                const released = once(spare, 'close')
                child.stdin.end()
                await released
                save.end(body)
                const [response] = await reply
                response.resume()
                assert.equal(response.statusCode, 200)
            } else {
                assert.equal(opened.state, 'draft')
                assert.equal(opened.ink, ink)
                child.stdin.destroy()
            }
            assert.deepEqual(await closed, [0, null])
            await assert.rejects(fetch(origin))
        } finally {
            save?.destroy()
            spare?.destroy()
            lines.close()
            if (child.exitCode === null) child.kill()
        }
    }
}
