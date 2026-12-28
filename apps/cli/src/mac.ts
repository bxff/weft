import { document_pages } from '../../../device/target/revisions/weft_revisions.js'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { initSync } from '../../../device/target/revisions/weft_revisions.js'
import { catalogue, libraries, LibraryError, readAsset, readPaper, uuid, type MacPaper } from './mac-library'
import { archiveSheet, check, detachedDraft, maxDraftBytes, openSheet, saveSheet, sendSheet } from './mac-drafts'

const cli = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../dist/' : './', import.meta.url))
const types: Record<string, string> = {
    '.json': 'application/json', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
    '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff': 'font/woff',
    '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain',
}
const limit = 'This request is too large for the Mac companion.'
const denied = 'Run the Terminal command again to reopen Weft.'
const policy = [
    "default-src 'none'", "connect-src 'self' blob: data:", "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data: blob:",
    "worker-src 'self' blob:", "form-action 'none'", "base-uri 'none'",
].join('; ')

function headers(res: ServerResponse, frames: string) {
    res.setHeader('Content-Security-Policy', policy + '; ' + frames)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
}

// Only the two static trees and their common revision engine are public.
// The per-run origin is substituted in HTML, never taken from a request.
async function assets(name: 'mac' | 'mac-editor') {
    const dir = join(cli, name)
    const shell = await readFile(join(dir, 'index.html'), 'utf8')
    if (!shell.includes('__WEFT_PEER_ORIGIN__')) throw Error('Reinstall Try Weft to restore the local editor.')
    return async (req: IncomingMessage, res: ServerResponse, peer: string) => {
        const path = req.url ?? ''
        if (req.method !== 'GET') return res.writeHead(404).end()
        if (path === (name === 'mac' ? '/' : '/mac-editor')) {
            return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
                .end(shell.replace('__WEFT_PEER_ORIGIN__', 'http://' + peer))
        }
        const file = path.slice(1)
        const type = types[extname(file)]
        if (!type || !/^\/(?:[\w-]+\/)*[\w.-]+\.[a-z0-9]+$/i.test(path)) return res.writeHead(404).end()
        try {
            const bytes = await readFile(join(file === 'weft_revisions_bg.wasm' ? cli : dir, file))
            if (file.startsWith('assets/')) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
            res.writeHead(200, { 'Content-Type': type }).end(bytes)
        } catch { res.writeHead(404).end() }
    }
}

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

// Keep the previous library address if available. A new key protects each launch.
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
    const libraryAssets = await assets('mac')
    const editorAssets = await assets('mac-editor')
    initSync({ module: await readFile(join(cli, 'weft_revisions_bg.wasm')) })
    const key = randomBytes(32).toString('hex')
    const roots = new Map<string, string>()
    const opened = new Map<string, { base: string; photos?: Map<string, string>; pdfHash?: string }>()
    // First save can arrive after desktop sync has already changed the
    // drawing. Keep the exact page this tab saw, never a browser-supplied
    // predecessor. Fall back to a fresh matching read after eviction.
    const recent = new Map<string, MacPaper>()
    function openedAt<T>(map: Map<string, T>, id: string) {
        const value = map.get(id)
        if (value) {
            map.delete(id)
            map.set(id, value)
        }
        return value
    }
    function remember(id: string, base: string, paper: MacPaper) {
        opened.delete(id)
        opened.set(id, { base, photos: paper.native?.photos, pdfHash: paper.pdfHash })
        if (opened.size > 256) opened.delete(opened.keys().next().value!)
        if (readOnly) return
        recent.delete(id)
        recent.set(id, paper)
        if (recent.size > 8) recent.delete(recent.keys().next().value!)
        let bytes = 0
        for (const [key, item] of [...recent].reverse()) {
            bytes += item.ink.length + item.content.length
            if (bytes > 72 * 1024 * 1024) recent.delete(key)
        }
    }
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
        // A newer reader does not invalidate another tab's first edit.
        // The persisted version still serializes competing writes.
        const opening = (base: string) => [profile, doc, page, base].join('/')
        if (action === 'page') {
            let paper!: MacPaper
            let result: Awaited<ReturnType<typeof openSheet>>
            try {
                result = await openSheet(sheet, readOnly, value => { paper = value })
            } catch (error) {
                // A sheet may still be listed after its local ink was evicted.
                // Never grant an opening receipt for a detached preview.
                if (paper || !(error instanceof LibraryError)) throw error
                const draft = await detachedDraft(sheet)
                if (!draft) throw error
                const { content } = await readPaper(root, doc)
                if (!document_pages(content).includes(page)) throw error
                return { ...draft, state: 'detached', content: content.toString('base64') }
            }
            remember(opening(result.base), result.base, paper)
            return result
        }
        check(typeof data.base === 'string', 'Reopen the page first.')
        const id = opening(data.base)
        const current = openedAt(opened, id)
        check(current, 'Reopen the page first.')
        if (action === 'asset') {
            const pdf = data.name === 'pdf'
            const expected = pdf ? current.pdfHash : current.photos?.get(data.name!)
            check(expected && (pdf ? expected === data.pdfHash : data.base === current.base),
                'The page changed. Refresh before loading its background.')
            const bytes = await readAsset(root, doc, page, data.name!)
            check(createHash('sha256').update(bytes).digest('hex') === expected,
                'The background changed. Refresh the page before drawing.')
            return bytes
        }
        check(!readOnly && typeof version === 'string', 'This session is read-only.')
        switch (action) {
            case 'save':
                check(data.base === current.base, 'The page changed. Refresh before saving.')
                return saveSheet(sheet, version, { base: data.base!, ink: data.ink!, overlay: data.overlay! }, openedAt(recent, id))
            case 'archive':
                check(data.base === current.base, 'Refresh before archiving the draft.')
                await archiveSheet(sheet, version, current.base)
                return {}
            case 'send':
                check(data.confirm === 'send-page', 'Confirm the page before sending it.')
                check(data.base === current.base, 'Refresh before sending this page.')
                await sendSheet(sheet, version, undefined, current.base)
                return {}
            default: throw new LibraryError('Unknown action.')
        }
    }

    let host: string, editorHost: string
    // The editor gets no API handler, launch key, library paths or CORS grant.
    const editor = createServer((req, res) => {
        if (!host || !editorHost || req.headers.host !== editorHost) return res.writeHead(403).end()
        headers(res, "frame-src 'none'; frame-ancestors http://" + host)
        return editorAssets(req, res, host)
    })
    const unopened = new Set<Socket>()
    const pending = new Set<Promise<unknown>>()
    const server = createServer(async (req, res) => {
        unopened.delete(req.socket)
        if (!server.listening) {
            return res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/json' })
                .end(JSON.stringify({ error: denied }))
        }
        const path = req.url ?? ''
        if (!host || !editorHost || req.headers.host !== host) return res.writeHead(403).end()
        headers(res, "frame-ancestors 'none'; frame-src http://" + editorHost + '/mac-editor')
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
        return libraryAssets(req, res, editorHost)
    })
    server.on('connection', socket => {
        unopened.add(socket)
        socket.once('close', () => unopened.delete(socket))
    })
    server.once('close', () => {
        editor.close()
        editor.closeAllConnections()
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
    try {
        editorHost = await new Promise<string>((resolve, reject) => {
            editor.once('error', reject)
            editor.listen(0, '127.0.0.1', () => {
                const address = editor.address()
                if (!address || typeof address === 'string') return reject(Error('Could not open local editor.'))
                resolve('127.0.0.1:' + address.port)
            })
        })
    } catch (error) {
        await stop()
        throw error
    }
    if (preferred.path) {
        await writeFile(preferred.path, String(port), { flag: 'wx', mode: 0o600 }).catch(() => {})
    }
    return { server, stop, editorOrigin: 'http://' + editorHost, url: 'http://' + host! + '/#' + key }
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
