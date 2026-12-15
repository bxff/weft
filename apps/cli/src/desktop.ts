import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
    backupAvailableSpace, saveStockBackup, scanStockLibrary, usbImportBlocker, verifyStockBackup,
    type BackupReport, type SavedDocument, type StockItem,
} from './backup'
import html from './desktop/index.html' with { type: 'text' }
import script from './desktop/wizard.js' with { type: 'text' }
import styles from './desktop/style.css' with { type: 'text' }

export function startBackupWizard(stockOrigin?: string) {
    const session = randomBytes(32).toString('hex')
    const initialOutput = join(homedir(), `Weft tablet backup ${new Date().toISOString().replace(/[:.]/g, '-')}`)
    let output = initialOutput
    let inventory: StockItem[] = []
    let progress: SavedDocument[] = []
    let available: string | null = null
    let report: BackupReport | undefined
    let freshBackup = false
    let error: string | undefined
    let active: AbortController | undefined
    let phase: 'scan' | 'backup' | 'verify' | undefined
    let closing = false

    const getState = () => ({
        output, inventory, available, report, freshBackup, error, progress, phase,
        blocker: report && usbImportBlocker(report),
    })
    const begin = (name: NonNullable<typeof phase>, run: (signal: AbortSignal) => Promise<void>) => {
        active = new AbortController()
        const signal = active.signal
        phase = name
        error = undefined
        void run(signal).catch((cause: unknown) => {
            error = signal.aborted ? 'Canceled. Completed archives remain on this computer.'
                : cause instanceof Error ? cause.message : 'The local operation failed.'
        }).finally(() => { active = phase = undefined })
    }

    const headers = {
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'cross-origin-resource-policy': 'same-origin',
    }
    const json = (value: object, status = 200) => Response.json(value, { status, headers })
    const asset = (content: string, type: string) => new Response(content, {
        headers: { ...headers, 'content-type': type + '; charset=utf-8' },
    })
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0, maxRequestBodySize: 16 * 1024,
        async fetch(request, server) {
            const host = `127.0.0.1:${server.port}`
            if (request.headers.get('host') !== host) return json({ error: 'Open the local wizard address.' }, 403)
            const path = new URL(request.url).pathname
            if (request.method === 'GET') {
                if (path === '/') return asset(html.replace('__WEFT_WIZARD_SESSION__', session), 'text/html')
                if (path === '/style.css') return asset(styles, 'text/css')
                if (path === '/wizard.js') return asset(script, 'text/javascript')
            }
            const provided = request.headers.get('x-weft-wizard-session') ?? ''
            if (request.method !== 'POST' || request.headers.get('origin') !== `http://${host}` ||
                !/^[a-f0-9]{64}$/.test(provided) || !timingSafeEqual(Buffer.from(provided), Buffer.from(session))) {
                return json({ error: 'Open the local wizard to make this request.' }, 403)
            }
            if (closing) return json({ error: 'The local wizard is closing.' }, 409)
            if (path === '/state') return json(getState())
            if (path === '/cancel') {
                active?.abort()
                return json(getState())
            }
            if (active) return json({ error: 'Wait for the current operation or cancel it.' }, 409)
            if (path === '/quit') {
                closing = true
                setTimeout(() => server.stop(), 50)
                return json({ closed: true })
            }
            if (path === '/backup') {
                if (!inventory.some(item => item.kind === 'document') || report) {
                    return json({ error: 'Scan for readable documents before saving a new backup.' }, 409)
                }
                if (available === '0') return json({ error: 'The destination drive has no free space.' }, 409)
                progress = []
                begin('backup', async signal => {
                    report = await saveStockBackup({
                        output, items: inventory, signal, progress: result => { progress.push(result) },
                    }, stockOrigin)
                    freshBackup = report.downloadComplete
                })
                return json(getState(), 202)
            }
            if (path === '/scan' || path === '/verify') {
                let destination: unknown
                try { ({ output: destination } = await request.json()) } catch {}
                if (closing || active) return json({ error: 'The local wizard cannot start a second operation.' }, 409)
                if (typeof destination !== 'string' || !isAbsolute(destination) || destination.includes('\0')) {
                    return json({ error: 'Enter the full path to a backup folder on this computer.' }, 400)
                }
                output = destination
                inventory = []
                progress = []
                report = undefined
                freshBackup = false
                available = null
                if (path === '/scan') begin('scan', async signal => {
                    available = (await backupAvailableSpace(output))?.toString() ?? null
                    inventory = await scanStockLibrary(stockOrigin, signal)
                })
                else begin('verify', async signal => { report = await verifyStockBackup(output, signal) })
                return json(getState(), 202)
            }
            return json({ error: 'Unknown local operation.' }, 404)
        },
    })
    return server
}

if (import.meta.main) {
    const { values } = parseArgs({ args: process.argv.slice(2), options: { 'no-open': { type: 'boolean' } } })
    const server = startBackupWizard()
    const url = server.url.href
    console.log(`Weft tablet backup: ${url}`)
    if (!values['no-open']) {
        const command = process.platform === 'darwin' ? ['open', url]
            : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
            : ['xdg-open', url]
        spawn(command[0]!, command.slice(1), { stdio: 'ignore' }).on('error', () => {})
    }
}
