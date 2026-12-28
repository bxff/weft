import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { macEditorHeaders } from '../apps/web/src/lib/mac-editor-headers.js'

test('smoke requires the right live route, SHA, entry references and JavaScript', async () => {
    const build = await mkdtemp(join(tmpdir(), 'weft-pages-smoke-'))
    const sha = 'a'.repeat(40)
    const entry = '/_app/immutable/entry/start.synthetic.js'
    const preload = '/_app/immutable/chunks/shared.js'
    const shell = `<html><head><link href="${preload}" rel="modulepreload"></head><body><script>import(".${entry}")</script></body></html>`
    const cli = fileURLToPath(new URL('./pages-smoke.mjs', import.meta.url))
    const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args])
    let home, library, editor, scenario
    const server = createServer((req, res) => {
        if (req.url === '/api/health') {
            if (scenario === 'restarting') {
                scenario = 'restarted'
                res.writeHead(502).end()
                return
            }
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ daemon: 'weft-cloud', authMode: 'clerk', encryptedOnly: true,
                protocol: scenario === 'legacy' ? undefined : scenario === 'incompatible' ? 4 : 3,
                libraryAccess: scenario === 'preview' ? undefined : true }))
        } else if (req.url === '/') {
            res.setHeader('content-type', 'text/html; charset=utf-8')
            res.end(home.replace(/name="weft-build" content="([^"]+)"/, "content=$1 name=weft-build"))
        } else if (req.url === '/mac-editor') {
            res.setHeader('content-type', 'text/html; charset=utf-8')
            if (scenario !== 'missing policy')
                for (const [name, value] of Object.entries(macEditorHeaders)) res.setHeader(name, value)
            res.end(scenario === 'wrong editor' ? library : editor)
        } else if (req.url === '/library') {
            res.setHeader('content-type', 'text/html; charset=utf-8')
            if (scenario === 'wrong route') res.end(home)
            else if (scenario === 'stale') res.end(library.replace(sha, 'b'.repeat(40)))
            else if (scenario === 'wrong entry') res.end(library.replace('start.synthetic.js', 'start.stale.js'))
            else res.end(library)
        } else if (req.url === `/_app/immutable/chunks/missing-${sha}.js` && scenario !== 'missing script') {
            res.writeHead(404).end()
        } else if (req.headers.origin === `http://${req.headers.host}` &&
            ((req.url === entry && scenario !== 'fallback asset') || (req.url === preload && scenario !== 'fallback chunk'))) {
            res.setHeader('content-type', 'application/javascript')
            res.end('export const start = true')
        } else {
            res.setHeader('content-type', 'text/html')
            res.end(home)
        }
    })
    try {
        await writeFile(join(build, 'index.html'), shell)
        await writeFile(join(build, 'library.html'), shell)
        await writeFile(join(build, 'mac-editor.html'), shell)
        const profile = join(build, 'fonts', 'native-profile')
        await mkdir(profile, { recursive: true })
        await writeFile(join(profile, 'synthetic.ttf'), 'simulated staged font')
        await assert.rejects(run('stamp', build, sha), /Public Pages build contains staged reMarkable font assets/)
        assert.equal(await readFile(join(build, 'index.html'), 'utf8'), shell)
        await rm(join(build, 'fonts'), { recursive: true })
        for (const file of ['index.html.br', 'index.html.gz', 'library.html.br', 'library.html.gz', 'mac-editor.html.br', 'mac-editor.html.gz', 'other.html.br']) {
            await writeFile(join(build, file), 'pre-stamp data')
        }
        await run('stamp', build, sha)
        assert.deepEqual((await readdir(build)).sort(), ['index.html', 'library.html', 'mac-editor.html', 'other.html.br'])
        home = await readFile(join(build, 'index.html'), 'utf8')
        library = await readFile(join(build, 'library.html'), 'utf8')
        editor = await readFile(join(build, 'mac-editor.html'), 'utf8')
        assert.notEqual(home, library)
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
        const relay = () => run('relay', `http://127.0.0.1:${server.address().port}`, '--hosted')
        const rollout = () => run('rollout', `http://127.0.0.1:${server.address().port}`)
        scenario = 'restarting'
        await relay()
        assert.equal(scenario, 'restarted')
        assert.equal((await rollout()).stdout.trim(), 'ready')
        for (scenario of ['preview', 'legacy', 'incompatible']) {
            await assert.rejects(relay(), /Upgrade the relay/)
            if (scenario === 'legacy') assert.equal((await rollout()).stdout.trim(), 'incompatible')
            else await assert.rejects(rollout(), /Upgrade the relay/)
        }
        const verify = () => run('verify', build, sha, `http://127.0.0.1:${server.address().port}`, '--once')
        assert.match((await verify()).stdout, /loaded 2 startup modules/)
        for (const [failure, message] of [
            ['missing policy', /Missing Mac editor isolation headers/],
            ['wrong editor', /Wrong deployment or shell at \/mac-editor/],
            ['missing script', /Expected 404 for missing scripts/],
            ['wrong route', /Wrong deployment or shell at \/library/],
            ['stale', /Wrong deployment or shell at \/library/],
            ['wrong entry', /Wrong app entry references at \/library/],
            ['fallback chunk', /Unexpected status\/type at \/_app\/immutable\/chunks/],
            ['fallback asset', /Unexpected status\/type at \/_app/],
        ]) {
            scenario = failure
            await assert.rejects(verify(), message)
        }
    } finally {
        server.close()
        await rm(build, { recursive: true, force: true })
    }
})
