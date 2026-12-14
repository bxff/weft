import { Database } from 'bun:sqlite'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { init } from '../../device/revisions/client'
import { Templates } from '../../device/target/revisions/weft_revisions.js'
import { catalogue, checkAccount, directory, file, tabletOriginals, type Reader } from './catalogue'
import { digest, Invalid, json } from './history'
import { prepare } from './library'

const snapshotHint = 'Use a standalone SQLite snapshot. See VACUUM INTO in tools/migrate/README.md.'

// Keep the original op bytes, retired pages and drafts available for offline
// inspection. Never copy login, token, configuration or device state tables.
const tables = [
    'documents', 'sync_exclusions', 'web_opens', 'templates', 'files', 'pages', 'overlays', 'assets', 'thumbnails',
    'page_ops', 'page_snapshots', 'page_floors', 'page_legacy_snapshot_recovery',
    'page_asset_lineage', 'page_native_ink_reanchors', 'document_imports', 'duplicate_recoveries',
]
type ReadOp = (row: { op: Uint8Array; rawLength: number | null }) => Uint8Array
function* originals(snapshot: string, user: string, readStoredOp: ReadOp, templates: Templates, archiveOnly?: string) {
    let photos = false, skipped = 0
    const db = new Database(snapshot, { readonly: true })
    try {
        let root: string | undefined
        for (const table of tables) {
            const rows = db.query<Record<string, unknown>, [string]>(`SELECT * FROM ${table} WHERE user_id = ?`)
            for (const row of rows.iterate(user)) {
                // Require a bare catalogue marker. Check every page, including
                // retired pages, recovery drafts, images and old checkpoints.
                if (archiveOnly && (row.doc === archiveOnly || row.source_doc === archiveOnly))
                    throw new Invalid('The selected Trash item has saved data. Keep it in the library.')
                delete row.user_id
                // A retired page or a newer checkpoint can hide a damaged packed operation.
                if (table === 'page_ops' && 'stored_op' in row) {
                    if (!(row.stored_op instanceof Uint8Array)) throw new Invalid('Damaged backup data')
                    row.op = readStoredOp({ op: row.stored_op, rawLength: row.op_raw_len as number | null })
                    delete row.stored_op
                    delete row.op_raw_len
                }
                if (table === 'files' || table === 'page_snapshots') {
                    root ??= directory(snapshot + '-files')
                    const name = win32.basename(String(row.path))
                    const path = /^[a-f0-9]{64}$/.test(name) &&
                        file(root, table === 'files' ? name : join('snapshots', name))
                    if (!path) throw new Invalid('Missing source or checkpoint')
                    row.bytes = readFileSync(path)
                    delete row.path
                }
                const bytes = row.bytes
                if (bytes instanceof Uint8Array) {
                    const expected = table === 'pages' ? row.revision : row.sha256 ?? row.etag
                    if (row.size != null && row.size !== bytes.length || expected != null && expected !== digest(bytes))
                        throw new Invalid('Damaged backup data')
                    if (table === 'assets') photos = true
                    if (table === 'templates' && row.name !== 'Blank') {
                        const mime = String(row.mime).split(';')[0]
                        const kind = mime === 'application/json' ? 'template' : mime === 'image/svg+xml' ? 'svg' : mime === 'image/png' ? 'png' : ''
                        if (!templates.add(String(row.name), kind, bytes)) skipped++
                    }
                }
                for (const [key, value] of Object.entries(row))
                    if (value instanceof Uint8Array) row[key] = { base64: Buffer.from(value).toString('base64') }
                yield { kind: 2, bytes: json({ table, row }) }
            }
        }
        if (photos) console.error('The old relay kept one image per filename. Earlier pages can show a newer photo if the file was replaced.')
        if (skipped) console.error(`Kept ${skipped} unsupported or oversized templates in the local originals only.`)
    } finally { db.close() }
}

function env(name: string) {
    const value = process.env[name]
    if (!value) throw new Invalid('Set ' + name)
    return value
}

async function main() {
    const [command, extra] = Bun.argv.slice(2)
    const browser = command === '--prepare-browser-view'
    const upgrade = command === '--prepare-tablet-upgrade' ? {
        archive: process.env.WEFT_ARCHIVE_EMPTY_TRASH_PDF, pause: process.env.WEFT_PAUSE_RELAY_PDF,
    } : undefined
    if (upgrade) env('WEFT_TABLET')
    if (extra !== undefined || !upgrade && !browser && command !== '--prepare' && command !== '--extract-originals')
        throw new Invalid('Choose --prepare, --prepare-tablet-upgrade, --prepare-browser-view or --extract-originals')
    if (browser && process.env.WEFT_TABLET) throw new Invalid('Unset WEFT_TABLET for browser-only recovery')
    if (browser) console.error('Recovering the saved browser view. EPUBs become static PDFs. Keep the old backups and do not pair an existing tablet with this copy.')
    if (process.env.WEFT_API_KEY || process.env.WEFT_API_KEY_FILE) throw new Invalid('Unset WEFT_API_KEY and WEFT_API_KEY_FILE for offline conversion')
    const root = resolve(env('WEFT_LEGACY_ROOT'), 'apps/cloud/src')
    const load = (name: string) => import(pathToFileURL(join(root, name + '.ts')).href)
    const { readCapsule, writeCapsule } = await load('retention-capsule')
    const cache = resolve(env('WEFT_CACHE')), key = resolve(env('WEFT_KEY_FILE'))
    const archive = key + '.originals'
    const args = [cache, 'offline', 'account-originals-v1'] as const
    const verify = (descriptor: unknown) => {
        for (const frame of readCapsule(...args, descriptor))
            if (frame.kind !== 2) throw new Invalid('Unexpected archive record')
    }
    if (command === '--extract-originals') {
        const capsule = await Bun.file(archive).json()
        verify(capsule)
        const fd = openSync(env('WEFT_OUTPUT'), 'wx', 0o600)
        try {
            for (const frame of readCapsule(...args, capsule)) {
                writeFileSync(fd, frame.bytes)
                writeFileSync(fd, '\n')
            }
            fsyncSync(fd)
        } finally { closeSync(fd) }
        return
    }

    const snapshot = resolve(env('WEFT_SNAPSHOT')), user = env('WEFT_ACCOUNT')
    if (!lstatSync(snapshot).isFile() ||
        ['-journal', '-shm', '-wal'].some(ext => lstatSync(snapshot + ext, { throwIfNoEntry: false })))
        throw new Invalid(snapshotHint)
    const wasm = new URL('../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)
    await init({ module_or_path: await Bun.file(wasm).arrayBuffer() })
    const { CloudStore } = await load('store')
    const { readStoredOp } = await load('op-storage')
    const db: Reader & { close(): void } = new CloudStore(snapshot, { readOnly: true })
    try {
        checkAccount(db, user)
        const templates = Templates.open('', new Uint8Array())
        function* frames() {
            yield* originals(snapshot, user, readStoredOp, templates, upgrade?.archive)
            if (!process.env.WEFT_TABLET) return
            let count = 0
            for (const { bytes, ...row } of tabletOriginals(db, user, snapshot, process.env.WEFT_TABLET)) {
                count++
                yield { kind: 2, bytes: json({ table: 'tablet_files', row: { ...row, bytes: { base64: bytes.toString('base64') } } }) }
            }
            if (count) console.error(`Kept ${count} separate tablet files in the local originals. Review them before switching.`)
        }
        const items = catalogue(db, user, snapshot, process.env.WEFT_TABLET, browser, upgrade)
        console.log(await prepare(env('WEFT_RELAY'), cache, key, items, templates, () => {
            const capsule = writeCapsule(...args, frames())
            verify(capsule)
            return json(capsule)
        }))
    } finally { db.close() }
}

main().catch(e => {
    console.error(e instanceof Invalid ? e.message : e?.code === 'SQLITE_CANTOPEN' ? snapshotHint
        : 'Conversion failed. Check the release, snapshot and output paths.')
    process.exitCode = 1
})
