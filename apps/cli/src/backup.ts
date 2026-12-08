import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { get, type IncomingMessage } from 'node:http'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { addAbortSignal, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { openPromise } from 'yauzl'
import { BlockType, HEADER_V6 } from '../../../packages/rm-format/src'
import { MAX_PAGE, referencedImages } from './native-capture'

const USB_ORIGIN = 'http://10.11.99.1'
const USB_IMPORT_LIMIT = 100_000_000
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const CONNECT_HELP =
    'Connect and unlock your tablet, then turn on USB web interface in Settings › General settings › Storage.'
const LOCAL_HELP = 'Download any cloud-only notebooks onto the tablet first. Keep the tablet awake and avoid editing during backup.'

export type StockItem = {
    id: string
    kind: 'folder' | 'document'
    fileType: string | null
    sourcePath: string[]
    localPath: string
    tabletBytes: number | null
    revision: string | number | null
    modified: string | null
}

export type SavedDocument = {
    document: StockItem
    archiveBytes?: number
    archiveSha256?: string
    archiveType?: string
    archiveIssue?: string
    overUsbImportLimit?: boolean
    error?: string
}

export type BackupReport = {
    downloadComplete: boolean
    scannedAt: string
    totalArchiveBytes: number
    saved: number
    overUsbImportLimit: number
    verificationError?: string
    folders: StockItem[]
    documents: SavedDocument[]
}

type BackupLog = Pick<Console, 'log' | 'warn' | 'error'>
const silentLog: BackupLog = { log() {}, warn() {}, error() {} }

function describe(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown error'
}

function outOfSpace(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOSPC'
}

export function bytes(n: number | bigint): string {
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

export async function backupAvailableSpace(output: string): Promise<bigint | null> {
    try {
        const stats = await statfs(dirname(resolve(output)), { bigint: true })
        const available = stats.bavail * stats.bsize
        return available >= 0n && stats.bsize > 0n ? available : null
    } catch {
        return null
    }
}

async function showAvailableSpace(output: string, reported: bigint): Promise<bigint | null> {
    // The destination must be new. The parent is on the filesystem where it will be created.
    console.log(`Backup destination: ${output}`)
    const available = await backupAvailableSpace(output)
    if (available === null) {
        console.warn('Could not check available space on the destination drive. Check it before making the backup.')
        return null
    }
    console.log(`Available on the destination drive: ${bytes(available)}.`)
    if (available < reported) {
        console.warn('The drive has less free space than the tablet reports. Archive sizes may differ; consider a drive with more space.')
    }
    return available
}

function readUsb(origin: string, path: string, signal?: AbortSignal): Promise<IncomingMessage> {
    // Only fixed-origin GETs, no proxy, cookies, discovery or redirects.
    return new Promise((resolveResponse, reject) => {
        const req = get(origin + path, { agent: false, signal, headers: { 'Accept-Encoding': 'identity' } }, (response) => {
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

export async function scanStockLibrary(origin = USB_ORIGIN, signal?: AbortSignal): Promise<StockItem[]> {
    const result: StockItem[] = []
    const seen = new Set<string>()
    const pending: Array<{ id: string; path: string[]; local: string }> = [{ id: '', path: [], local: 'library' }]
    for (let i = 0; i < pending.length; i++) {
        const folder = pending[i]!
        try {
            const response = await readUsb(origin, `/documents/${folder.id}`, signal)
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

// Read only frame headers while checksumming a page. Ordinary ink pages
// can be arbitrarily large and need no second pass.
class ImageProbe {
    private header = Buffer.alloc(HEADER_V6.length)
    private filled = 0
    private remaining = 0
    private state: 'prefix' | 'blocks' | 'other' | 'image' | 'invalid' = 'prefix'

    write(chunk: Buffer) {
        let offset = 0
        while (offset < chunk.length && (this.state === 'prefix' || this.state === 'blocks')) {
            const skip = Math.min(this.remaining, chunk.length - offset)
            this.remaining -= skip
            offset += skip
            const take = Math.min(this.header.length - this.filled, chunk.length - offset)
            chunk.copy(this.header, this.filled, offset, offset + take)
            this.filled += take
            offset += take
            if (this.filled < this.header.length) continue
            this.filled = 0
            if (this.state === 'prefix') {
                this.state = this.header.equals(HEADER_V6) ? 'blocks' : 'other'
                this.header = Buffer.alloc(8)
            } else if (this.header[4] !== 0) {
                this.state = 'invalid'
            } else if (this.header[7] === BlockType.SceneImageItem) {
                this.state = 'image'
            } else {
                this.remaining = this.header.readUInt32LE()
            }
        }
    }

    finish() {
        const cutPrefix = this.state === 'prefix' && this.filled >= 'reMarkable .lines file, version=6'.length
            && this.header.subarray(0, this.filled).equals(HEADER_V6.subarray(0, this.filled))
        if (cutPrefix || this.state === 'invalid' || (this.state === 'blocks' && (this.remaining || this.filled))) {
            throw Error('Truncated native page')
        }
        return this.state === 'image'
    }
}

async function verifyArchive(filename: string, document: StockItem, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const zip = await openPromise(filename, { autoClose: false })
    const entries = new Map<string, number>()
    const images = new Set<string>()
    let archiveIssue: string | undefined
    const metadataName = `${document.id}.metadata`
    const contentName = `${document.id}.content`
    let metadata: Record<string, unknown> | undefined
    let content: Record<string, unknown> | undefined
    try {
        for await (const entry of zip.eachEntry()) {
            signal?.throwIfAborted()
            if (entries.has(entry.fileName)) throw Error('Archive contains duplicate entries')
            const mode = entry.versionMadeBy >>> 8 === 3 ? (entry.externalFileAttributes >>> 16) & 0o170000 : 0
            // Image names in the native registry are ASCII. A ZIP alias or
            // symlink cannot supply the image at that exact path.
            const regular = (mode === 0 || mode === 0o100000) && entry.fileNameRaw.equals(Buffer.from(entry.fileName))
            entries.set(entry.fileName, regular ? entry.uncompressedSize : 0)
            const isHeader = entry.fileName === contentName || entry.fileName === metadataName
            if (isHeader && entry.uncompressedSize > 16 * 1024 * 1024) throw Error('Native document metadata is unexpectedly large')
            const [doc, page, nested] = entry.fileName.split('/')
            const native = doc === document.id && nested === undefined && page?.endsWith('.rm')
            const probe = native ? new ImageProbe() : undefined
            let checksum = 0
            const chunks: Buffer[] = []
            const stream = await zip.openReadStreamPromise(entry)
            if (signal) addAbortSignal(signal, stream)
            for await (const chunk of stream) {
                checksum = crc32(chunk, checksum)
                if (isHeader) chunks.push(chunk)
                probe?.write(chunk)
            }
            if (checksum !== entry.crc32) throw Error('Archive checksum did not match')
            if (isHeader) {
                const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid native document metadata')
                if (entry.fileName === contentName) content = parsed as Record<string, unknown>
                else metadata = parsed as Record<string, unknown>
            } else if (probe) {
                try {
                    if (!regular) throw Error('Invalid native page entry')
                    if (!probe.finish()) continue
                    if (entry.uncompressedSize > MAX_PAGE) throw Error('Image page exceeds verification limit')
                    const page = await zip.openReadStreamPromise(entry)
                    if (signal) addAbortSignal(signal, page)
                    for await (const chunk of page) chunks.push(chunk)
                    for (const image of referencedImages(Buffer.concat(chunks), entry.fileName)) {
                        images.add(entry.fileName.slice(0, -3) + '/' + image)
                    }
                } catch (error) {
                    signal?.throwIfAborted()
                    archiveIssue ??= `Could not verify images in ${JSON.stringify(entry.fileName)}: ${describe(error)}`
                }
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
    for (const image of images) {
        if (!entries.get(image)) archiveIssue ??= `The archive is missing image ${JSON.stringify(image)}.`
    }
    return { archiveType: typeof fileType === 'string' ? fileType : 'unknown', archiveIssue }
}

async function exportDocument(origin: string, output: string, document: StockItem, signal?: AbortSignal) {
    const destination = join(output, document.localPath)
    const temporary = join(output, `.${document.id}.partial`)
    try {
        const response = await readUsb(origin, `/download/${document.id}/rmdoc`, signal)
        const hash = createHash('sha256')
        const checksum = new Transform({
            transform(chunk, _encoding, done) {
                hash.update(chunk)
                done(null, chunk)
            },
        })
        await pipeline(response, checksum, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal })
        if (!response.complete) throw Error('USB response was interrupted')
        const checked = await verifyArchive(temporary, document, signal)
        signal?.throwIfAborted()
        const file = await open(temporary, 'r+')
        let measured: number
        try {
            measured = (await file.stat()).size
            await file.sync()
        } finally {
            await file.close()
        }
        await rename(temporary, destination)
        return { archiveBytes: measured, ...checked, archiveSha256: hash.digest('hex') }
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
    const items = await scanStockLibrary(origin)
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
        const result = await saveStockBackup({ output: output!, items, log: console }, origin)
        return result.downloadComplete ? 'complete' : 'incomplete'
    } catch (error) {
        if (!outOfSpace(error)) throw error
        console.error('The destination ran out of space. Backup incomplete; any completed archives were left in place. Do not enable Developer Mode.')
        return 'incomplete'
    }
}

export async function saveStockBackup(options: {
    output: string
    items: StockItem[]
    signal?: AbortSignal
    progress?: (result: SavedDocument) => void
    log?: BackupLog
}, origin = USB_ORIGIN): Promise<BackupReport> {
    const { items, signal, progress, log = silentLog } = options
    const output = resolve(options.output)
    const documents = items.filter(item => item.kind === 'document')
    const folders = items.filter(item => item.kind === 'folder')
    if (!documents.length) throw Error('No documents found. Nothing was backed up.')
    signal?.throwIfAborted()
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
            const archive = await exportDocument(origin, output, document, signal)
            const { archiveBytes } = archive
            const overUsbImportLimit = archiveBytes > USB_IMPORT_LIMIT
            results.push({ document, ...archive, overUsbImportLimit })
            total += archiveBytes
            saved++
            if (overUsbImportLimit) overLimit++
            log.log(`${prefix}: saved ${bytes(archiveBytes)}${overUsbImportLimit ? ' (over the documented 100 MB USB import limit)' : ''}.`)
        } catch (error) {
            results.push({ document, error: describe(error) })
            log.error(`${prefix}: NOT backed up: ${describe(error)}`)
            if (outOfSpace(error) || signal?.aborted) {
                const reason = signal?.aborted ? 'the backup was canceled' : 'the destination ran out of space'
                log.error(signal?.aborted
                    ? 'Backup canceled. Completed archives were left in place.'
                    : 'The destination ran out of space. Stopped downloading; any completed archives were left in place.')
                progress?.(results.at(-1)!)
                for (const remaining of documents.slice(index + 1)) {
                    const result = { document: remaining, error: `Not attempted: ${reason}.` }
                    results.push(result)
                    progress?.(result)
                }
                break
            }
        }
        progress?.(results.at(-1)!)
    }
    let verificationError = results.find(entry => entry.archiveIssue)?.archiveIssue
    if (signal?.aborted) verificationError = 'The backup was canceled.'
    else if (saved === documents.length) {
        try {
            if (fingerprint(items) !== fingerprint(await scanStockLibrary(origin, signal))) {
                verificationError = 'The library listing changed during backup. Run again without editing or moving files.'
            }
        } catch (error) {
            verificationError = `Could not verify the final library listing: ${describe(error)}`
        }
    }
    if (signal?.aborted) verificationError = 'The backup was canceled.'
    const downloadComplete = saved === documents.length && !verificationError
    const manifest: BackupReport = {
        downloadComplete, scannedAt, totalArchiveBytes: total, saved, overUsbImportLimit: overLimit,
        verificationError, folders, documents: results,
    }
    const partialReport = join(output, '.manifest.partial')
    try {
        await writeFile(partialReport, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
        await rename(partialReport, report)
    } finally {
        await rm(partialReport, { force: true }).catch(() => {})
    }
    log.log(`Saved ${saved} of ${documents.length} file(s), ${bytes(total)}, to ${output}.`)
    log.log(`Report: ${report}`)
    if (verificationError) log.error(verificationError)
    if (!downloadComplete) log.error('Backup incomplete. Do not enable Developer Mode until missing or changed files are protected.')
    if (overLimit) log.warn(`${overLimit} archive(s) exceed the documented 100 MB USB import limit. Do not reset until you’ve verified a separate restore path for each of them.`)
    log.log('This backs up stock USB documents. Archive integrity does not verify an editable restore.')
    return manifest
}

/** Verify today's local archive bytes against the inventory saved by this backup. */
export async function verifyStockBackup(output: string, signal?: AbortSignal): Promise<BackupReport> {
    const root = await realpath(output)
    const manifestPath = join(root, 'manifest.json')
    if (await realpath(manifestPath) !== manifestPath || (await stat(manifestPath)).size > 32 * 1024 * 1024) {
        throw Error('The backup manifest cannot be verified')
    }
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BackupReport
    if (!Array.isArray(manifest?.documents) || !Array.isArray(manifest.folders)) throw Error('This backup has no complete inventory report')
    if (manifest.downloadComplete === true) {
        const archiveSizes = manifest.documents.map(result => result?.archiveBytes)
        if (manifest.verificationError != null || manifest.saved < 1 || manifest.saved !== archiveSizes.length ||
            manifest.documents.some(result => result?.error !== undefined) ||
            archiveSizes.some(size => !Number.isSafeInteger(size) || size! <= 0) ||
            !Number.isSafeInteger(manifest.totalArchiveBytes) ||
            manifest.totalArchiveBytes !== archiveSizes.reduce<number>((sum, size) => sum + size!, 0) ||
            manifest.overUsbImportLimit !== archiveSizes.filter(size => size! > USB_IMPORT_LIMIT).length) {
            throw Error('The completed backup manifest has inconsistent archive counts or sizes')
        }
    }
    const paths = new Set<string>()
    const ids = new Set<string>()
    const checkItem = (item: StockItem, kind: StockItem['kind']) => {
        if (!item || typeof item.id !== 'string' || !UUID.test(item.id) || item.kind !== kind ||
            !Array.isArray(item.sourcePath) || item.sourcePath.some(segment => typeof segment !== 'string') ||
            typeof item.localPath !== 'string' || !item.localPath.startsWith('library/') ||
            (kind === 'document' && !item.localPath.endsWith('.rmdoc')) ||
            item.localPath.split('/').some(part => part === '..' || part === '.' || !part) ||
            /[<>:"\\|?*\p{Cc}\p{Cf}]/u.test(item.localPath) || paths.has(item.localPath) || ids.has(item.id.toLowerCase())) {
            throw Error('The backup contains an invalid archive path or inventory row')
        }
        paths.add(item.localPath)
        ids.add(item.id.toLowerCase())
    }
    for (const folder of manifest.folders) checkItem(folder, 'folder')
    let totalArchiveBytes = 0
    const documents: SavedDocument[] = []
    for (const prior of manifest.documents) {
        signal?.throwIfAborted()
        const document = prior?.document
        checkItem(document, 'document')
        try {
            if (prior.error) throw Error(prior.error)
            if (!prior.archiveSha256 || !/^[a-f0-9]{64}$/.test(prior.archiveSha256)) throw Error('This archive has no recorded checksum')
            const filename = resolve(root, document.localPath)
            const canonical = await realpath(filename)
            const local = relative(root, canonical)
            if (canonical !== filename || isAbsolute(local) || !local.startsWith('library' + sep)) {
                throw Error('The archive is outside the backup folder')
            }
            const info = await lstat(filename, { bigint: true })
            const archiveBytes = Number(info.size)
            if (!info.isFile() || !Number.isSafeInteger(archiveBytes) || archiveBytes !== prior.archiveBytes) {
                throw Error('The saved archive size changed')
            }
            const hash = createHash('sha256')
            for await (const chunk of createReadStream(filename, { signal })) hash.update(chunk)
            if (hash.digest('hex') !== prior.archiveSha256) throw Error('The saved archive checksum no longer matches')
            const checked = await verifyArchive(filename, document, signal)
            // The checksum and ZIP reader open the path separately. Confirm
            // they checked the file that still occupies this backup slot.
            const currentPath = await realpath(filename)
            const current = await lstat(filename, { bigint: true })
            if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size ||
                current.mtimeNs !== info.mtimeNs || current.ctimeNs !== info.ctimeNs || currentPath !== filename) {
                throw Error('The saved archive changed while it was being checked')
            }
            signal?.throwIfAborted()
            totalArchiveBytes += archiveBytes
            documents.push({ ...prior, ...checked, overUsbImportLimit: archiveBytes > USB_IMPORT_LIMIT })
        } catch (error) {
            documents.push({ document, error: describe(error) })
        }
    }
    const saved = documents.filter(doc => !doc.error).length
    const verificationError = manifest.verificationError ?? documents.find(entry => entry.archiveIssue)?.archiveIssue
    return {
        ...manifest, totalArchiveBytes, documents, saved, verificationError,
        downloadComplete: manifest.downloadComplete === true && saved > 0 && saved === documents.length && !verificationError,
        overUsbImportLimit: documents.filter(doc => doc.overUsbImportLimit).length,
    }
}
