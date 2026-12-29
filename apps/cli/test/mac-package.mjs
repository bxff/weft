// Run from package-smoke with the installed package under a fresh home.
// This file never starts a desktop application or touches the real library.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { request } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { index } from './mac-index.ts'
import { checkEditor } from './mac-static.mjs'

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
    const session = await startMac(home, true)
    const { server, url } = session
    const { origin, hostname, hash } = new URL(url)
    assert.equal(hostname, '127.0.0.1')
    assert.match(hash, /^#[0-9a-f]{64}$/)
    const headers = { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' }
    const call = (action, body = {}, override = {}) => fetch(origin + '/api/' + action, {
        method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify(body),
    })
    try {
        await checkEditor(session)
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
        const guided = await call('send', { ...id, ...opened, confirm: 'send-and-open' })
        assert.equal(guided.status, 409)
        assert.match((await guided.json()).error, /read-only/)
        for (const action of ['save', 'archive', 'send']) {
            const response = await call(action, { ...id, ...opened, confirm: 'send-page' })
            assert.equal(response.status, 409)
            assert.match((await response.json()).error, /read-only/)
        }
    } finally {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    }
    await launcherSession(dist, home, doc, page)

    // Real packed API and native guard, confined to the throwaway account.
    const files = [doc + '.metadata', doc + '.content']
    await json(files[0], { type: 'DocumentType', visibleName: 'Renamed', lastModified: '2', version: 2 })
    const layout = JSON.parse(await readFile(join(root, files[1]), 'utf8'))
    layout.cPages.lastOpened = { value: page, timestamp: '1:2' }
    await json(files[1], layout)
    await index(root, files)
    const running = await startMac(home, false)
    try {
        const { origin, hash } = new URL(running.url)
        const post = (action, data) => fetch(origin + '/api/' + action, {
            method: 'POST', body: JSON.stringify(data),
            headers: { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' },
        })
        const id = { profile: (await (await post('profiles', {})).json()).ids[0], doc, page }
        const opened = await (await post('page', id)).json()
        assert.equal(opened.state, 'draft')
        assert.equal(opened.indexed, true)
        const send = { ...id, version: opened.version, base: opened.base, confirm: 'send-page' }
        assert.equal((await post('send', { ...send, base: 'old' })).status, 409)
        assert.equal((await post('send', { ...send, confirm: '' })).status, 409)
        // Replaying a stale send must fail before touching a real application.
        const stale = await post('send', { ...send, confirm: 'send-and-open', version: 'old' })
        assert.equal(stale.status, 409)
        assert.match((await stale.json()).error, /changed in another window/)
        // A closed Mac app must reach the real native swap. Accepting either
        // status here hid a bridge that always reported the app as running.
        const mac = process.platform === 'darwin'
        const desktopOpen = mac && spawnSync('/usr/bin/pgrep', ['-x', 'reMarkable']).status === 0
        const result = await post('send', send)
        const name = join(doc, page + '.rm')
        if (!mac || desktopOpen) {
            assert.equal(result.status, 409)
            const { error } = await result.json()
            if (process.platform === 'darwin') assert.match(error, /Quit the reMarkable desktop app/)
            else assert.match(error, /Cannot safely access/)
            await assert.rejects(readFile(join(root, name)), { code: 'ENOENT' })
            assert.equal((await (await post('page', id)).json()).state, 'draft')
        } else {
            assert.equal(result.status, 200)
            assert.equal(await readFile(join(root, name), 'base64'), opened.ink)
            assert.equal((await (await post('page', id)).json()).state, 'waiting')
            await index(root, [...files, name])
            assert.equal((await (await post('page', id)).json()).state, 'received')
        }
        await twoOpenings(post, root, id.profile)
    } finally { await running.stop() }
}

// Terminal interrupt and hangup must drain active saves and close idle sockets.
async function launcherSession(dist, home, doc, page) {
    const ink = await readFile(new URL('../../../fixtures/ferrari-bridge-real-page.rm', import.meta.url), 'base64')
    const launch = () => spawn(process.execPath, ['--input-type=module', '-e',
        "import { serveMac } from './mac.js'; await serveMac(process.env.HOME, false, console.log)",
    ], {
        cwd: dist, env: { HOME: home, PATH: '' }, timeout: 10_000,
    })
    for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM']) {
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
            if (signal === 'SIGINT') {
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
                child.kill(signal)
                await released
                save.end(body)
                const [response] = await reply
                response.resume()
                assert.equal(response.statusCode, 200)
            } else {
                assert.equal(opened.state, 'draft')
                assert.equal(opened.ink, ink)
                child.kill(signal)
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

// Opening newer desktop bytes in a second tab is not a write. A stale
// writer cannot displace the first writer, even after a cache eviction.
async function twoOpenings(post, root, profile) {
    const doc = randomUUID()
    const pages = Array.from({ length: 13 }, () => randomUUID())
    const incoming = await readFile(new URL('../../../fixtures/ferrari-bridge-real-page.rm', import.meta.url))
    const metadata = doc + '.metadata', content = doc + '.content'
    await mkdir(join(root, doc))
    await writeFile(join(root, metadata), JSON.stringify({ type: 'DocumentType', visibleName: 'Two windows' }))
    await writeFile(join(root, content), JSON.stringify({ formatVersion: 2, fileType: 'notebook', cPages: {
        pages: pages.map((id, i) => ({ id, idx: { value: 'a' + String.fromCharCode(97 + i) } })),
    } }))
    const files = [metadata, content]
    await index(root, files)
    const view = async page => {
        const address = { profile, doc, page }
        const response = await post('page', address)
        assert.equal(response.status, 200)
        const { base, version } = await response.json()
        return { ...address, base, version, ink: incoming.toString('base64'), overlay: '' }
    }
    async function install(page) {
        const name = join(doc, page + '.rm')
        files.push(name)
        await writeFile(join(root, name), incoming)
        await index(root, files)
    }
    const first = await view(pages[0])
    await install(first.page)
    const second = await view(first.page)
    assert.notEqual(second.base, first.base)
    assert.equal(first.version, second.version)
    assert.equal((await post('save', first)).status, 200, 'A new reader invalidated another tab')
    const stale = await post('save', second)
    assert.equal(stale.status, 409)
    assert.match((await stale.json()).error, /another window/)
    const old = await view(pages[1]), current = await view(pages[2])
    for (const page of pages.slice(3)) await view(page)
    await install(old.page)
    assert.equal((await post('save', old)).status, 409, 'Evicted ancestor was guessed')
    assert.equal((await post('save', current)).status, 200, 'Matching fresh read refused after eviction')
}
