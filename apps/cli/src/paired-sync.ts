import { Database } from 'bun:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { mergePairedPage } from '../../../packages/rm-format/src/paired-page'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const maxPage = 32 * 1024 * 1024
const stateCap = 256 * 1024 * 1024
const freeReserve = 64n * 1024n * 1024n
const stateFull = 'Paired page journal is at capacity. Export retained versions before making space.'
const dir = '/home/root/weft'
const binary = dir + '/paired/rmsyncd'
const journal = dir + '/closed-page-exchange'
const live = '/home/root/.local/share/remarkable/xochitl'
type Version = { bytes: Uint8Array; hash: string }
type Native = Version & { replica: string; catalog: string }
type Cloud = Version & { revision: string; etag: string; authority: string }
type Entry = { base: string; catalog: string; replica: string; authority: string; scope: string }
type Intent = { id: string; stock: string; remote: string; target: string; etag: string; revision: string; sent: number }
type Ports = {
    readStock: (expectedReplica?: string, expectedCatalog?: string) => Promise<Native>
    installStock: (id: string, expected: string, target: Uint8Array, replica: string, catalog: string) => Promise<void>
    readCloud: () => Promise<Cloud>
    writeCloud: (intent: Intent, target: Uint8Array) => Promise<void>
}

function openPrivateDatabase(root: string, name: string, readOnly = false) {
    if (!readOnly) mkdirSync(root, { recursive: true, mode: 0o700 })
    const st = lstatSync(root)
    if (!st.isDirectory() || realpathSync(root) !== root || st.uid !== process.getuid?.() || (st.mode & 0o077)) {
        throw Error('Use a private state directory owned by the current user')
    }
    const file = join(root, name)
    const mode = readOnly ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT
    const fd = openSync(file, mode | constants.O_NOFOLLOW, 0o600)
    try {
        const info = fstatSync(fd)
        if (!info.isFile() || info.nlink !== 1 || info.uid !== st.uid || (info.mode & 0o077)) throw Error('Unsafe page journal')
    } finally { closeSync(fd) }
    return new Database(file, readOnly ? { readonly: true } : { readwrite: true })
}

export function limitPairedState(db: Database, maxBytes = stateCap) {
    const { page_size } = db.query<{page_size: number}, []>('PRAGMA page_size').get()!
    const limit = Math.floor(maxBytes / page_size)
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error(stateFull)
    const { max_page_count } = db.query<{max_page_count: number}, []>(`PRAGMA max_page_count=${limit}`).get()!
    if (max_page_count > limit) throw Error(stateFull)
}

function reserveStateSpace(db: Database, root: string, versions: Version[] = []) {
    const fs = statfsSync(root, { bigint: true })
    const { page_count } = db.query<{page_count: number}, []>('PRAGMA page_count').get()!
    const { page_size } = db.query<{page_size: number}, []>('PRAGMA page_size').get()!
    let additions = 0
    if (versions.length) {
        const present = db.query('SELECT 1 FROM bytes WHERE hash=?')
        for (const [digest, size] of new Map(versions.map(v => [v.hash, v.bytes.length]))) {
            if (!present.get(digest)) additions += size
        }
    }
    // A rollback journal can temporarily hold pages already on disk.
    if (fs.bavail * fs.bsize < freeReserve + BigInt(page_count * page_size + additions)) {
        throw Error('Insufficient free space for the paired page journal. Export retained versions before making space.')
    }
}

function openState(root: string) {
    const db = openPrivateDatabase(root, 'pages.sqlite')
    try {
        limitPairedState(db)
        reserveStateSpace(db, root)
        db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS bytes(hash TEXT PRIMARY KEY, body BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS enrolled(page TEXT PRIMARY KEY,scope TEXT NOT NULL,replica TEXT NOT NULL,authority TEXT NOT NULL,base TEXT NOT NULL,catalog TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending(page TEXT PRIMARY KEY,id TEXT NOT NULL,stock TEXT NOT NULL,remote TEXT NOT NULL,target TEXT NOT NULL,etag TEXT NOT NULL,revision TEXT NOT NULL,sent INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS interrupted(page TEXT NOT NULL,id TEXT PRIMARY KEY,base TEXT NOT NULL,stock TEXT NOT NULL,remote TEXT NOT NULL,target TEXT NOT NULL,reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS blocked(page TEXT PRIMARY KEY,reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS conflicts(page TEXT NOT NULL,base TEXT NOT NULL,stock TEXT NOT NULL,remote TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(page,base,stock,remote));`)
    } catch (error) {
        db.close()
        throw error
    }
    return db
}

function collectUnused(db: Database) {
    db.exec(`DELETE FROM bytes WHERE hash NOT IN (
        SELECT base FROM enrolled UNION SELECT stock FROM pending UNION SELECT remote FROM pending
        UNION SELECT target FROM pending UNION SELECT base FROM interrupted UNION SELECT stock FROM interrupted
        UNION SELECT remote FROM interrupted UNION SELECT target FROM interrupted UNION SELECT base FROM conflicts
        UNION SELECT stock FROM conflicts UNION SELECT remote FROM conflicts)`)
}

function loadBytes(db: Database, hash: string) {
    const row = db.query<{ body: Uint8Array }, [string]>('SELECT body FROM bytes WHERE hash=?').get(hash)
    if (!row || sha(row.body) !== hash) throw Error('Retained page failed its digest check')
    return row.body
}

function exportConflicts(db: Database, key: string, directory: string, load: (hash: string) => Uint8Array) {
    type Conflict = { base: string; stock: string; remote: string; reason: string }
    const rows = db.query<Conflict, [string]>('SELECT base, stock, remote, reason FROM conflicts WHERE page=? ORDER BY rowid').all(key)
    type Interrupted = Conflict & { id: string; target: string }
    const interrupted = db.query<Interrupted, [string]>('SELECT id, base, stock, remote, target, reason FROM interrupted WHERE page=? ORDER BY rowid').all(key)
    const pending = db.query<Omit<Interrupted, 'reason'>, [string]>(`SELECT p.id, e.base, p.stock, p.remote, p.target FROM pending p
        JOIN enrolled e ON e.page=p.page WHERE p.page=?`).get(key)
    if (!rows.length && !interrupted.length && !pending) throw Error('No retained conflicts for this page')
    // A fresh private directory prevents overwriting a previous export.
    mkdirSync(directory, { mode: 0o700 })
    const hashes = [...rows.flatMap(row => [row.base, row.stock, row.remote]), ...interrupted.flatMap(row => [row.base, row.stock, row.remote, row.target])]
    if (pending) hashes.push(pending.base, pending.stock, pending.remote, pending.target)
    for (const hash of new Set(hashes)) {
        writeFileSync(join(directory, hash + '.rm'), load(hash), { mode: 0o600, flag: 'wx' })
    }
    writeFileSync(join(directory, 'versions.json'), JSON.stringify({ page: key, versions: rows, interrupted, pending }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    return { status: 'exported', directory, conflicts: rows.length, interrupted: interrupted.length }
}

// One systemd window owns the exchange on a tablet. The durable intent also
// fixes the predecessor and request ID across timeout, power loss, and retry.
export async function syncClosedPage(opts: {
    state: string; doc: string; page: string; scope: string; enroll: boolean; ports: Ports
}) {
    const { doc, page, ports, scope } = opts
    if (!uuid.test(doc) || !uuid.test(page)) throw Error('Expected lowercase document and page UUIDs')
    const key = doc + '/' + page
    // A second connection holds the process lock while the journal commits
    // individual intents and receipts. SQLite releases it on process death.
    const lock = openPrivateDatabase(opts.state, 'exchange.lock')
    try {
        lock.exec('BEGIN IMMEDIATE')
        return await run()
    } catch (error) {
        if ((error as {code?: string})?.code === 'SQLITE_FULL') throw Error(stateFull)
        throw error
    } finally {
        lock.close()
    }

    async function run() {
        const db = openState(opts.state)
        const save = (v: Version) => db.query('INSERT OR IGNORE INTO bytes VALUES(?,?)').run(v.hash, v.bytes)
        const load = (hash: string) => loadBytes(db, hash)
        try {
            const entry = db.query<Entry,[string]>('SELECT * FROM enrolled WHERE page=?').get(key)
            const stock = await ports.readStock(entry?.replica, opts.enroll ? undefined : entry?.catalog)
            const cloud = await ports.readCloud()
            let intent = db.query<Intent,[string]>('SELECT * FROM pending WHERE page=?').get(key)
            const archive = (old: Intent, base: string, reason: string) => {
                db.query('INSERT INTO interrupted VALUES(?,?,?,?,?,?,?)').run(key, old.id, base, old.stock, old.remote, old.target, reason)
                db.query('DELETE FROM pending WHERE page=? AND id=?').run(key, old.id)
            }
            if (!entry || opts.enroll) {
                if (!opts.enroll) throw Error('Enroll this page while both copies match')
                if (stock.hash !== cloud.hash) throw Error('Enrollment requires identical native pages')
                if (entry && (entry.scope !== scope || entry.replica !== stock.replica)) throw Error('This journal belongs to another pairing')
                if (intent?.sent && cloud.hash !== intent.target &&
                    (entry?.authority !== cloud.authority || cloud.etag === intent.etag)) {
                    throw Error('A relay write is still pending. Export the versions or retry the exchange')
                }
                if (mergePairedPage(stock.bytes, stock.bytes, stock.bytes).status !== 'merged') throw Error('Unsupported native page')
                reserveStateSpace(db, opts.state, [stock])
                db.transaction(() => {
                    if (intent && entry) archive(intent, entry.base, 'Re-enrolled after confirming matching copies')
                    save(stock)
                    db.query('INSERT INTO enrolled VALUES(?,?,?,?,?,?) ON CONFLICT(page) DO UPDATE SET authority=excluded.authority,base=excluded.base,catalog=excluded.catalog')
                        .run(key, scope, stock.replica, cloud.authority, stock.hash, stock.catalog)
                    db.query('DELETE FROM blocked WHERE page=?').run(key)
                    collectUnused(db)
                })()
                return { status: 'enrolled', sha256: stock.hash }
            }
            if (entry.scope !== scope || entry.replica !== stock.replica || entry.authority !== cloud.authority) {
                throw Error('Pairing or relay changed. Keep both versions and recheck enrollment')
            }
            const hold = (reason: string) => {
                reserveStateSpace(db, opts.state, [stock, cloud])
                db.transaction(() => {
                    save(stock); save(cloud)
                    db.query('INSERT OR IGNORE INTO blocked VALUES(?,?)').run(key, reason)
                    db.query('INSERT OR IGNORE INTO conflicts VALUES(?,?,?,?,?)').run(key, entry.base, stock.hash, cloud.hash, reason)
                })()
                return { status: 'held', reason }
            }
            if (!intent) {
                const blocked = db.query<{reason: string}, [string]>('SELECT reason FROM blocked WHERE page=?').get(key)
                if (blocked) return hold(blocked.reason)
                const merge = mergePairedPage(load(entry.base), stock.bytes, cloud.bytes)
                if (merge.status === 'held') return hold(merge.reason)
                const target = { bytes: merge.bytes, hash: sha(merge.bytes) }
                if (target.hash === entry.base && target.hash === stock.hash && target.hash === cloud.hash) {
                    return { status: 'current', sha256: target.hash }
                }
                intent = { id: randomUUID(), stock: stock.hash, remote: cloud.hash, target: target.hash, etag: cloud.etag, revision: cloud.revision, sent: 0 }
                const next = intent
                reserveStateSpace(db, opts.state, [stock, cloud, target])
                db.transaction(() => {
                    save(stock); save(cloud); save(target)
                    db.query('INSERT INTO pending VALUES(?,?,?,?,?,?,?,?)').run(key, next.id, next.stock, next.remote, next.target, next.etag, next.revision, next.sent)
                })()
            }
            const retire = (reason: string) => db.transaction(() => {
                const result = hold(reason)
                archive(intent, entry.base, reason)
                return result
            })()
            const cloudAdvanced = cloud.hash !== intent.remote || cloud.etag !== intent.etag
            if (cloud.hash !== intent.target && cloudAdvanced) {
                // The old conditional PUT can no longer match the relay.
                return retire('Weft changed during a pending exchange')
            }
            if (stock.hash !== intent.stock && stock.hash !== intent.target) {
                if (intent.sent && cloud.hash !== intent.target && !cloudAdvanced) {
                    // The first PUT might still arrive, but the native predecessor
                    // has moved. Keep that ambiguity without sending the old bytes.
                    return hold('Tablet changed while a prior relay write may still arrive')
                }
                return retire('Tablet changed during a pending exchange')
            }
            const bytes = load(intent.target)
            reserveStateSpace(db, opts.state)
            if (cloud.hash !== intent.target) {
                db.query('UPDATE pending SET sent=1 WHERE page=? AND id=?').run(key, intent.id)
                try {
                    await ports.writeCloud(intent, bytes)
                } catch (error) {
                    if (error instanceof RelayRefusal && [412, 422].includes(error.status)) return retire('The relay refused the pending edit')
                    throw error
                }
            }
            const accepted = await ports.readCloud()
            if (accepted.authority !== entry.authority || accepted.hash !== intent.target) throw Error('Weft has not confirmed the intended bytes')
            if (stock.hash !== intent.target) await ports.installStock(intent.id, intent.stock, bytes, entry.replica, entry.catalog)
            const current = await ports.readStock(entry.replica, entry.catalog)
            if (current.replica !== entry.replica || current.hash !== intent.target) throw Error('Tablet has not confirmed the intended bytes')
            db.transaction(() => {
                const removed = db.query('DELETE FROM pending WHERE page=? AND id=?').run(key, intent!.id)
                if (removed.changes !== 1) throw Error('The pending exchange changed')
                db.query('UPDATE enrolled SET base=? WHERE page=?').run(intent!.target, key)
                collectUnused(db)
            })()
            return { status: 'exchanged', sha256: intent.target }
        } finally { db.close() }
    }
}

class RelayRefusal extends Error {
    constructor(readonly status: number) {
        super('Weft refused the exchange (HTTP ' + status + ')')
    }
}

async function readPage(response: Response) {
    if (!response.body) throw Error('Empty native page response')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) return Buffer.concat(chunks, size)
            size += value.length
            if (size > maxPage) throw Error('Weft page exceeds the native page limit')
            chunks.push(value)
        }
    } finally { await reader.cancel() }
}

export async function pairedPageCommand(args: string[]) {
    const { values } = parseArgs({ args, options: {
        document: {type:'string'}, page: {type:'string'}, enroll: {type:'boolean'}, 'export-conflicts': {type:'string'}, help: {type:'boolean'},
        'cloud-config': {type:'string'}, state: {type:'string'},
        'native-dir': {type:'string'}, journal: {type:'string'}, rmsyncd: {type:'string'},
    } })
    if (values.help) { console.log('weft sync-closed-page --document UUID --page UUID [--enroll | --export-conflicts NEW_DIRECTORY]'); return }
    const { document: doc, page } = values
    if (!doc || !page || !uuid.test(doc) || !uuid.test(page)) throw Error('Expected lowercase document and page UUIDs')
    if (values.enroll && values['export-conflicts']) throw Error('Choose enrollment or conflict export')
    const state = resolve(values.state ?? dir + '/paired/state')
    if (values['export-conflicts']) {
        const db = openPrivateDatabase(state, 'pages.sqlite', true)
        try {
            const report = db.transaction(() =>
                exportConflicts(db, doc + '/' + page, resolve(values['export-conflicts']!), hash => loadBytes(db, hash)))()
            console.log(JSON.stringify(report))
        } finally { db.close() }
        return
    }
    const config = JSON.parse(readFileSync(values['cloud-config'] ?? dir + '/cloud.json', 'utf8'))
    const url = new URL(config.url)
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)))) {
        throw Error('Expected an HTTPS relay origin or local test relay')
    }
    if (typeof config.token !== 'string' || !config.token) throw Error('Missing device credential')
    const endpoint = url.origin + '/api/documents/' + doc + '/pages/' + page + '/rm'
    const headers = {'x-device-token': config.token, 'x-weft-rm-condition': '1'}
    const request = async (init: RequestInit = {}) => {
        const r = await fetch(init.method === 'PUT' ? endpoint + '-conditional' : endpoint, {...init, headers: {...headers, ...init.headers}, redirect:'error', signal:AbortSignal.timeout(12000)})
        if (!r.ok) throw new RelayRefusal(r.status)
        return r
    }
    const nativeDir = values['native-dir'] ?? live
    const tool = [values.rmsyncd ?? binary, '--exchange-closed-page', values.journal ?? journal, '--xochitl-dir', nativeDir]
    const argv = nativeDir === live ? ['/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect','--service-type=exec',
        '--unit=weft-closed-page-exchange.service', '--property=RuntimeMaxSec=20s', '--property=TimeoutStopSec=5s',
        '--property=KillMode=control-group', ...tool] : tool
    const exchange = async (op: Record<string,unknown>) => {
        const child = Bun.spawn(argv, {stdin: new Blob([JSON.stringify({doc,page,...op})]),stdout:'pipe',stderr:'inherit'})
        const [reply,code] = await Promise.all([new Response(child.stdout).text(),child.exited])
        if (code !== 0) throw Error('Tablet page exchange refused (exit ' + code + ')')
        return JSON.parse(reply)
    }
    const result = await syncClosedPage({
        state, doc, page, enroll: !!values.enroll,
        scope: sha(JSON.stringify([url.origin, config.token])),
        ports: {
            async readStock(expectedReplica, expectedCatalogSha256) {
                const r = await exchange({op:'read', expectedReplica, expectedCatalogSha256})
                if (r.status === 'catalog-changed') throw Error('The tablet page catalogue changed. Check both pages before re-enrollment')
                if (!/^[0-9a-f]{64}$/.test(r.catalogSha256) || (expectedCatalogSha256 && r.catalogSha256 !== expectedCatalogSha256)) throw Error('Invalid tablet catalogue receipt')
                if (r.status !== 'read' || typeof r.pageBase64 !== 'string' || !/^[0-9a-f]{64}$/.test(r.replica) || (expectedReplica && r.replica !== expectedReplica)) throw Error('Invalid tablet read receipt')
                const bytes = Buffer.from(r.pageBase64,'base64')
                if (sha(bytes) !== r.sha256) throw Error('Tablet page digest changed')
                return {bytes,hash:r.sha256,replica:r.replica,catalog:r.catalogSha256}
            },
            async installStock(requestId,expectedSha256,bytes,expectedReplica,expectedCatalogSha256) {
                const r = await exchange({op:'replace',requestId,expectedSha256,expectedReplica,expectedCatalogSha256,pageBase64:Buffer.from(bytes).toString('base64')})
                if (r.status !== 'installed' || r.catalogSha256 !== expectedCatalogSha256 || r.replica !== expectedReplica || r.sha256 !== sha(bytes)) throw Error('Tablet refused the pending replacement')
            },
            async readCloud() {
                const r = await request()
                const etag = r.headers.get('etag'), revision = r.headers.get('x-rm-revision'), authority = r.headers.get('x-weft-snapshot-authority')
                if (r.headers.get('x-weft-rm-condition') !== '1' || !etag || !/^"[a-f0-9]{64}"$/.test(etag) || !revision || !authority) throw Error('Relay lacks conditional page exchange')
                const bytes = await readPage(r)
                return {etag,revision,authority,bytes,hash:sha(bytes)}
            },
            async writeCloud(intent,bytes) {
                const r = await request({method:'PUT',headers:{'if-match':intent.etag,'x-base-revision':intent.revision,
                    'x-client-id':'weft-paired-page','content-type':'application/octet-stream'},body:Buffer.from(bytes)})
                const receipt = await r.json()
                if (r.headers.get('x-weft-rm-condition') !== '1' || receipt.nativeSha256 !== sha(bytes)) {
                    throw Error('Weft returned an invalid native write receipt')
                }
            },
        },
    })
    console.log(JSON.stringify(result))
    if (result.status === 'held') process.exitCode = 1
}
