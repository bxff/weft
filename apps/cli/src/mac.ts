import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { initSync } from '../../../device/target/revisions/weft_revisions.js'
import { catalogue, libraries, LibraryError, readAsset, readPaper, uuid } from './mac-library'
import { archiveSheet, check, maxDraftBytes, openSheet, saveSheet, sendSheet } from './mac-drafts'

const cli = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../dist/' : './', import.meta.url))
const types: Record<string, string> = {
    '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
    '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff': 'font/woff',
    '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain',
}
const limit = 'This request is too large for the Mac companion.'
const denied = 'Run the Terminal command again to reopen Weft.'
const csp = [
    "default-src 'none'", "connect-src 'self' blob: data:", "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data: blob:",
    "frame-src https://weft.page/mac-editor http://localhost:*/mac-editor http://127.0.0.1:*/mac-editor",
    "worker-src 'self' blob:", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'",
].join('; ')

async function payload(req: IncomingMessage, max: number) {
    check(req.headers['content-type'] === 'application/json')
    check(Number(req.headers['content-length'] ?? 0) <= max, limit)
    const parts: Buffer[] = []
    let length = 0
    for await (const chunk of req) {
        length += chunk.length
        check(length <= max, limit)
        parts.push(chunk)
    }
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'))
    check(value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, string>
}

// WebKit scopes the embedded editor cache to the top-level origin, port
// included. Remember only the OS-assigned port. A fresh key protects each run.
async function localPort(home: string) {
    const dir = join(home, 'Library/Caches/page.weft.mac')
    const path = join(dir, 'port')
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        if (await realpath(dir) !== dir) return {}
        const stat = await lstat(path).catch(() => undefined)
        if (!stat) return { path }
        if (stat.isFile() && stat.size <= 5) {
            const port = Number(await readFile(path, 'utf8'))
            if (Number.isInteger(port) && port >= 1024 && port <= 65535) return { port }
        }
    } catch { /* An unavailable cache should never prevent a local launch. */ }
    return {}
}

export async function startMac(home: string, readOnly: boolean) {
    home = await realpath(home)
    const web = join(cli, 'mac')
    await readFile(join(web, 'index.html'))
    initSync({ module: await readFile(join(cli, 'weft_revisions_bg.wasm')) })
    const key = randomBytes(32).toString('hex')
    const roots = new Map<string, string>()
    const opened = new Map<string, string>()
    async function api(action: string, req: IncomingMessage) {
        const data = await payload(req, action === 'save' ? maxDraftBytes : 4096)
        if (action === 'profiles') {
            // No browser-provided filesystem paths. Reordering two accounts
            // must not redirect a browser already looking at the first one.
            const paths = await libraries(home)
            const ids = paths.map(path => createHash('sha256').update(key).update(path).digest('hex').slice(0, 20))
            roots.clear()
            paths.forEach((path, i) => roots.set(ids[i]!, path))
            return { ids, readOnly }
        }
        const { profile, doc, page, version } = data
        const root = roots.get(profile!)
        check(root, 'Choose a library on this Mac.')
        if (action === 'library') return catalogue(root)
        check(typeof doc === 'string' && uuid.test(doc))
        if (action === 'document') return { content: (await readPaper(root, doc)).content.toString('base64') }
        check(typeof page === 'string' && uuid.test(page))
        const sheet = { home, root, doc, page }
        const id = [profile, doc, page].join('/')
        if (action === 'page') {
            const result = await openSheet(sheet, readOnly)
            opened.set(id, result.base)
            return result
        }
        check(opened.has(id), 'Reopen the page first.')
        if (action === 'asset') {
            const bytes = await readAsset(root, doc, page, data.name!)
            if (data.name === 'pdf') {
                check(createHash('sha256').update(bytes).digest('hex') === data.pdfHash,
                    'The PDF changed. Refresh the page before drawing.')
            }
            return bytes
        }
        check(!readOnly && typeof version === 'string', 'This session is read-only.')
        switch (action) {
            case 'save':
                check(data.base === opened.get(id), 'The page changed. Refresh before saving.')
                return saveSheet(sheet, version, { base: data.base!, ink: data.ink!, overlay: data.overlay! })
            case 'archive':
                await archiveSheet(sheet, version)
                return {}
            case 'send':
                check(data.confirm === 'send-page', 'Confirm the page before sending it.')
                await sendSheet(sheet, version)
                return {}
            default: throw new LibraryError('Unknown action.')
        }
    }

    let host: string
    const unopened = new Set<Socket>()
    const pending = new Set<Promise<unknown>>()
    const server = createServer(async (req, res) => {
        unopened.delete(req.socket)
        if (!server.listening) {
            return res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/json' })
                .end(JSON.stringify({ error: denied }))
        }
        const path = req.url ?? ''
        res.setHeader('Content-Security-Policy', csp)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Referrer-Policy', 'no-referrer')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
        if (!host || req.headers.host !== host) return res.writeHead(403).end()
        if (req.method === 'POST' && path.startsWith('/api/')) {
            res.setHeader('Content-Type', 'application/json')
            if (req.headers.origin !== 'http://' + host || req.headers.authorization !== 'Bearer ' + key) {
                return res.writeHead(403).end(JSON.stringify({ error: denied }))
            }
            const operation = api(path.slice(5), req)
            pending.add(operation)
            try {
                const result = await operation
                if (Buffer.isBuffer(result)) {
                    res.setHeader('Content-Type', 'application/octet-stream')
                    return res.end(result)
                }
                res.end(JSON.stringify(result))
            } catch (error) {
                const message = error instanceof LibraryError ? error.message :
                    'Couldn’t finish this operation on the Mac. Check the files and refresh.'
                res.writeHead(409).end(JSON.stringify({ error: message }))
            } finally {
                pending.delete(operation)
            }
            return
        }
        const file = path === '/' ? 'index.html' : path.slice(1)
        const type = types[extname(file)]
        if (req.method !== 'GET' || !type || !/^(?:[\w-]+\/)*[\w.-]+\.[a-z0-9]+$/i.test(file)) {
            return res.writeHead(404).end()
        }
        try {
            const bytes = await readFile(join(file === 'weft_revisions_bg.wasm' ? cli : web, file))
            res.writeHead(200, { 'Content-Type': type }).end(bytes)
        } catch { res.writeHead(404).end() }
    })
    server.on('connection', socket => {
        unopened.add(socket)
        socket.once('close', () => unopened.delete(socket))
    })
    async function stop() {
        const closed = new Promise<void>(resolve => server.close(() => resolve()))
        // A speculative browser connection has no HTTP request for Node to drain.
        for (const socket of unopened) socket.destroy()
        await closed
        // A tab can disconnect mid-save. Let the disk operation finish anyway.
        await Promise.allSettled(pending)
    }
    const preferred = await localPort(home)
    const port = await new Promise<number>((resolve, reject) => {
        server.once('error', error => {
            if (!preferred.port || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') return reject(error)
            server.once('error', reject)
            server.listen(0, '127.0.0.1')
        })
        server.once('listening', () => {
            const address = server.address()
            if (!address || typeof address === 'string') return reject(new Error('Could not open localhost.'))
            host = '127.0.0.1:' + address.port
            resolve(address.port)
        })
        server.listen(preferred.port ?? 0, '127.0.0.1')
    })
    if (preferred.path) {
        await writeFile(preferred.path, String(port), { flag: 'wx', mode: 0o600 }).catch(() => {})
    }
    return { server, stop, url: 'http://' + host! + '/#' + key }
}

export async function runMac(args: string[]) {
    const { values } = parseArgs({ args, options: {
        'no-open': { type: 'boolean' }, 'read-only': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } })
    if (values.help) {
        console.log([
            'Usage: weft mac [--read-only] [--no-open]', '',
            'Open the notebooks downloaded by the reMarkable desktop app on this Mac.',
            'No tablet installation, Developer Mode or Weft account required.',
            'Edits stay in local drafts. To send a supported page, quit reMarkable first.',
            'Reopen reMarkable and choose Settings → Cloud → Check sync. Refresh Weft to check pickup.',
            '', '--read-only  View pages without editing or sending.',
            '--no-open    Print the private address without launching a browser.',
            'Ctrl+C       Stop the local server.',
        ].join('\n'))
        return
    }
    if (process.platform !== 'darwin') throw Error('weft mac requires macOS and the reMarkable desktop app.')
    console.log('Try Weft for macOS' + (values['read-only'] ? ' · Read only' : '') + '\n')
    await serveMac(homedir(), !!values['read-only'], url => {
        const show = () => console.log('Private link · Keep this address on this Mac\n' + url + '\n')
        if (values['no-open']) show()
        else execFile('/usr/bin/open', [url], error => { if (error) show() })
        console.log('Weft is running locally. Keep Terminal open while you edit.')
        console.log('Press Ctrl+C to stop.')
    })
}

export async function serveMac(home: string, readOnly: boolean, opened: (url: string) => void) {
    const { stop, url } = await startMac(home, readOnly)
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    try {
        await new Promise<void>(resolve => {
            function quit() {
                for (const signal of signals) process.off(signal, quit)
                resolve()
            }
            for (const signal of signals) process.once(signal, quit)
            opened(url)
        })
    } finally {
        await stop()
    }
}
