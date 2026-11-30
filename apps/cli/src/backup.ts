import { createWriteStream } from 'node:fs'
import { mkdir, open, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { get, type IncomingMessage } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { openPromise } from 'yauzl'

const USB_ORIGIN = 'http://10.11.99.1'
const USB_IMPORT_LIMIT = 100_000_000
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const CONNECT_HELP =
    'Connect and unlock your tablet, then turn on USB web interface in Settings › General settings › Storage.'
const LOCAL_HELP = 'Download any cloud-only notebooks onto the tablet first. Keep the tablet awake and avoid editing during backup.'

type StockItem = {
    id: string
    kind: 'folder' | 'document'
    fileType: string | null
    sourcePath: string[]
    localPath: string
    tabletBytes: number | null
    revision: string | number | null
    modified: string | null
}

type SavedDocument = {
    document: StockItem
    archiveBytes?: number
    overUsbImportLimit?: boolean
    error?: string
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown error'
}

function outOfSpace(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOSPC'
}

function bytes(n: number | bigint): string {
    return `${new Intl.NumberFormat('en').format(n)} bytes`
}

function display(path: string[]): string {
    // Escape terminal control sequences and make ambiguous names (such as "Math/1") visible.
    return path.map((segment) => JSON.stringify(segment).replace(/[\u007f-\u009f\p{Cf}]/gu, (char) =>
        `\\u{${char.codePointAt(0)!.toString(16)}}`)).join(' / ')
}

function byteEstimate(value: unknown): number | null {
    if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value)
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function safeName(name: string): string {
    const safe = name.normalize('NFC').replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_')
    // Keep room for the ID suffix and extension under the 255-byte leaf limit,
    // even on filesystems that store characters in decomposed form.
    let leaf = ''
    let length = 0
    for (const char of safe) {
        length += Buffer.byteLength(char.normalize('NFD'))
        if (length > 180) break
        leaf += char
    }
    const cleaned = leaf.trim().replace(/[. ]+$/, '')
    if (!cleaned) return 'Untitled'
    return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned
}

function showSizes(items: StockItem[]): bigint {
    const known = items.filter((item) => item.tabletBytes !== null)
    const unknown = items.length - known.length
    const total = known.reduce((sum, item) => sum + BigInt(item.tabletBytes!), 0n)
    console.log(known.length
        ? `Reported on-device size: ${bytes(total)}${unknown ? ` (size unknown for ${unknown} file(s))` : ''}. Archive sizes may differ.`
        : 'On-device sizes were not reported. Archive sizes are known after download.')
    return total
}

async function showAvailableSpace(output: string, reported: bigint): Promise<bigint | null> {
    // The destination must be new. The parent is on the filesystem where it will be created.
    console.log(`Backup destination: ${output}`)
    let available: bigint
    try {
        const stats = await statfs(dirname(output), { bigint: true })
        available = stats.bavail * stats.bsize
        if (available < 0n || stats.bsize <= 0n) throw Error('Invalid filesystem stats')
    } catch {
        console.warn('Could not check available space on the destination drive. Check it before making the backup.')
        return null
    }
    console.log(`Available on the destination drive: ${bytes(available)}.`)
    if (available < reported) {
        console.warn('The drive has less free space than the tablet reports. Archive sizes may differ; consider a drive with more space.')
    }
    return available
}

function readUsb(origin: string, path: string): Promise<IncomingMessage> {
    // Only fixed-origin GETs, no proxy, cookies, discovery or redirects.
    return new Promise((resolveResponse, reject) => {
        const req = get(origin + path, { agent: false, headers: { 'Accept-Encoding': 'identity' } }, (response) => {
            if (response.statusCode !== 200) {
                response.destroy()
                reject(Error(`USB interface returned HTTP ${response.statusCode}`))
                return
            }
            resolveResponse(response)
        })
        const connectTimer = setTimeout(() => req.destroy(Error('Could not connect to the stock USB interface')), 10_000)
        req.on('error', reject)
        req.on('response', () => clearTimeout(connectTimer))
        req.on('close', () => clearTimeout(connectTimer))
        req.on('socket', (socket) => socket.once('connect', () => clearTimeout(connectTimer)))
        req.setTimeout(30_000, () => req.destroy(Error('USB transfer timed out (30 seconds without data)')))
    })
}

async function inventory(origin: string): Promise<StockItem[]> {
    const result: StockItem[] = []
    const seen = new Set<string>()
    const pending: Array<{ id: string; path: string[]; local: string }> = [{ id: '', path: [], local: 'library' }]
    for (let i = 0; i < pending.length; i++) {
        const folder = pending[i]!
        try {
            const response = await readUsb(origin, `/documents/${folder.id}`)
            const chunks: Buffer[] = []
            let length = 0
            for await (const chunk of response) {
                length += chunk.length
                if (length > 32 * 1024 * 1024) throw Error('USB folder listing is unexpectedly large')
                chunks.push(chunk)
            }
            const rows: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (!Array.isArray(rows)) throw Error('USB interface did not return a folder listing')
            const used = new Set<string>()
            for (const row of rows) {
                const name = row?.VisibleName ?? row?.VissibleName
                if (!row || typeof row.ID !== 'string' || !UUID.test(row.ID) || typeof name !== 'string' ||
                    (row.Type !== 'CollectionType' && row.Type !== 'DocumentType')) {
                    throw Error('USB interface returned an unrecognized library entry')
                }
                const id = row.ID.toLowerCase()
                if (seen.has(id) || (typeof row.Parent === 'string' && row.Parent.toLowerCase() !== folder.id)) {
                    throw Error('The folder listing changed or returned the same item twice')
                }
                seen.add(id)
                const kind = row.Type === 'CollectionType' ? 'folder' : 'document'
                const sourcePath = [...folder.path, name]
                const leaf = safeName(name)
                const ext = kind === 'document' ? '.rmdoc' : ''
                let local = leaf + ext
                for (let n = 0; used.has(local.normalize('NFKC').toLowerCase()); n++) {
                    local = `${leaf} [${id}${n ? `-${n}` : ''}]${ext}`
                }
                used.add(local.normalize('NFKC').toLowerCase())
                const localPath = `${folder.local}/${local}`
                result.push({
                    id, kind, sourcePath, localPath,
                    fileType: typeof row.fileType === 'string' ? row.fileType : null,
                    tabletBytes: byteEstimate(row.sizeInBytes),
                    revision: typeof row.Version === 'number' || typeof row.Version === 'string' ? row.Version : null,
                    modified: typeof row.ModifiedClient === 'string' ? row.ModifiedClient : null,
                })
                if (kind === 'folder') pending.push({ id, path: sourcePath, local: localPath })
            }
        } catch (error) {
            const name = folder.path.length ? display(folder.path) : 'My files'
            throw Error(`Could not list ${name}: ${describe(error)}. ${CONNECT_HELP}`)
        }
    }
    return result
}

function fingerprint(items: StockItem[]): string {
    return JSON.stringify(items.map(({ id, kind, fileType, sourcePath, revision, modified, tabletBytes }) =>
        JSON.stringify([id, kind, fileType, sourcePath, revision, modified, tabletBytes])).sort())
}

async function verifyArchive(filename: string, document: StockItem): Promise<void> {
    const zip = await openPromise(filename, { autoClose: false })
    const entries = new Map<string, number>()
    const metadataName = `${document.id}.metadata`
    const contentName = `${document.id}.content`
    let metadata: Record<string, unknown> | undefined
    let content: Record<string, unknown> | undefined
    try {
        for await (const entry of zip.eachEntry()) {
            if (entries.has(entry.fileName)) throw Error('Archive contains duplicate entries')
            entries.set(entry.fileName, entry.uncompressedSize)
            const isHeader = entry.fileName === contentName || entry.fileName === metadataName
            if (isHeader && entry.uncompressedSize > 16 * 1024 * 1024) throw Error('Native document metadata is unexpectedly large')
            let checksum = 0
            const chunks: Buffer[] = []
            const stream = await zip.openReadStreamPromise(entry)
            for await (const chunk of stream) {
                checksum = crc32(chunk, checksum)
                if (isHeader) chunks.push(chunk)
            }
            if (checksum !== entry.crc32) throw Error('Archive checksum did not match')
            if (isHeader) {
                const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid native document metadata')
                if (entry.fileName === contentName) content = parsed as Record<string, unknown>
                else metadata = parsed as Record<string, unknown>
            }
        }
    } finally {
        zip.close()
    }
    if (metadata?.type !== 'DocumentType' || !content) throw Error('Archive is missing native document metadata or content')

    // Some firmware does not include fileType in the folder listing. Use the
    // archive itself as well, so a PDF can't pass without its original bytes.
    const fileType = content.fileType ?? document.fileType
    if (document.fileType && content.fileType && document.fileType !== content.fileType) {
        throw Error('Archive document type does not match the tablet listing')
    }
    if ((fileType === 'pdf' || fileType === 'epub') && !entries.get(`${document.id}.${fileType}`)) {
        throw Error('Archive is missing the original document')
    }
}

async function exportDocument(origin: string, output: string, document: StockItem): Promise<number> {
    const destination = join(output, document.localPath)
    const temporary = join(output, `.${document.id}.partial`)
    try {
        const response = await readUsb(origin, `/download/${document.id}/rmdoc`)
        await pipeline(response, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
        if (!response.complete) throw Error('USB response was interrupted')
        await verifyArchive(temporary, document)
        const file = await open(temporary, 'r+')
        let measured: number
        try {
            measured = (await file.stat()).size
            await file.sync()
        } finally {
            await file.close()
        }
        await rename(temporary, destination)
        return measured
    } finally {
        await rm(temporary, { force: true })
    }
}

type BackupResult = 'scan' | 'skipped' | 'complete' | 'incomplete'

/** An explicit PC command, independent from installing Weft or contacting any relay. */
export async function backupLibrary(options: {
    output?: string
    dryRun?: boolean
    confirm?: () => Promise<boolean>
}, origin = USB_ORIGIN): Promise<BackupResult> {
    if (!options.dryRun && !options.output) throw Error('Usage: weft backup --output NEW_FOLDER (or weft backup --dry-run)')
    if (options.output === '') throw Error('Choose a new destination folder with --output')
    console.log(CONNECT_HELP)
    console.log(LOCAL_HELP)
    const items = await inventory(origin)
    const documents = items.filter((item) => item.kind === 'document')
    const folders = items.filter((item) => item.kind === 'folder')
    console.log(`Found ${documents.length} file(s) in ${folders.length} folder(s) under My files.`)
    const reported = showSizes(documents)
    if (!documents.length) throw Error('No documents found. Nothing was backed up. Verify the tablet’s My files before resetting.')
    const output = options.output ? resolve(options.output) : null
    const available = output ? await showAvailableSpace(output, reported) : null
    if (options.dryRun) {
        for (const document of documents) {
            console.log(`  ${display(document.sourcePath)}: ${document.tabletBytes === null ? 'unknown size' : bytes(document.tabletBytes) + ' on tablet'}`)
        }
        console.log('Scan only: no archives downloaded. Do not reset based on this scan.')
        return 'scan'
    }

    if (available === 0n) throw Error('No free space on the destination drive. Nothing was backed up. Do not enable Developer Mode.')
    if (options.confirm && !await options.confirm()) {
        console.warn('Backup skipped. No files were saved. Do not enable Developer Mode without a verified backup.')
        return 'skipped'
    }

    try {
        return await saveBackup(origin, output!, items, documents, folders)
    } catch (error) {
        if (!outOfSpace(error)) throw error
        console.error('The destination ran out of space. Backup incomplete; any completed archives were left in place. Do not enable Developer Mode.')
        return 'incomplete'
    }
}

async function saveBackup(origin: string, output: string, items: StockItem[], documents: StockItem[], folders: StockItem[]): Promise<BackupResult> {
    try {
        await mkdir(output, { mode: 0o700 })
    } catch (error) {
        if (outOfSpace(error)) throw error
        throw Error(`Could not create ${output}. Choose a new folder under an existing directory: ${describe(error)}`)
    }
    const scannedAt = new Date().toISOString()
    const report = join(output, 'manifest.json')
    await writeFile(report, JSON.stringify({ downloadComplete: false, scannedAt, status: 'interrupted or still running' }) + '\n', { mode: 0o600, flag: 'wx' })
    for (const folder of folders) await mkdir(join(output, folder.localPath), { recursive: true, mode: 0o700 })
    await mkdir(join(output, 'library'), { recursive: true, mode: 0o700 })
    let total = 0
    let saved = 0
    let overLimit = 0
    const results: SavedDocument[] = []
    for (const [index, document] of documents.entries()) {
        const prefix = `[${index + 1}/${documents.length}] ${display(document.sourcePath)}`
        try {
            const archiveBytes = await exportDocument(origin, output, document)
            const overUsbImportLimit = archiveBytes > USB_IMPORT_LIMIT
            results.push({ document, archiveBytes, overUsbImportLimit })
            total += archiveBytes
            saved++
            if (overUsbImportLimit) overLimit++
            console.log(`${prefix}: saved ${bytes(archiveBytes)}${overUsbImportLimit ? ' (over the documented 100 MB USB import limit)' : ''}.`)
        } catch (error) {
            results.push({ document, error: describe(error) })
            console.error(`${prefix}: NOT backed up: ${describe(error)}`)
            if (outOfSpace(error)) {
                console.error('The destination ran out of space. Stopped downloading; any completed archives were left in place.')
                for (const remaining of documents.slice(index + 1)) {
                    results.push({ document: remaining, error: 'Not attempted: the destination ran out of space.' })
                }
                break
            }
        }
    }
    let verificationError: string | undefined
    if (saved === documents.length) {
        try {
            if (fingerprint(items) !== fingerprint(await inventory(origin))) {
                verificationError = 'The library listing changed during backup. Run again without editing or moving files.'
            }
        } catch (error) {
            verificationError = `Could not verify the final library listing: ${describe(error)}`
        }
    }
    const downloadComplete = saved === documents.length && !verificationError
    const partialReport = join(output, '.manifest.partial')
    try {
        await writeFile(partialReport, JSON.stringify({
            downloadComplete, scannedAt, totalArchiveBytes: total, saved, overUsbImportLimit: overLimit, verificationError, folders, documents: results,
        }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
        await rename(partialReport, report)
    } finally {
        await rm(partialReport, { force: true }).catch(() => {})
    }
    console.log(`Saved ${saved} of ${documents.length} file(s), ${bytes(total)}, to ${output}.`)
    console.log(`Report: ${report}`)
    if (verificationError) console.error(verificationError)
    if (!downloadComplete) console.error('Backup incomplete. Do not enable Developer Mode until missing or changed files are protected.')
    if (overLimit) console.warn(`${overLimit} archive(s) exceed the documented 100 MB USB import limit. Do not reset until you’ve verified a separate restore path for each of them.`)
    console.log('This is a document backup, not a tablet image. Before resetting, re-import a copy over USB and check that it is editable.')
    return downloadComplete ? 'complete' : 'incomplete'
}
