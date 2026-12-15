import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { get, request, type IncomingMessage, type RequestOptions } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { addAbortSignal, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { openPromise } from 'yauzl'

export const USB_ORIGIN = 'http://10.11.99.1'
export const USB_IMPORT_LIMIT = 100_000_000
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
    payloadDigest?: string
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

export function displayStockPath(path: string[]): string {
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

function requestUsb(
    origin: string, path: string, signal?: AbortSignal,
    upload?: { parts: Buffer[]; headers: RequestOptions['headers'] },
): Promise<IncomingMessage> {
    // Fixed-origin requests with no proxy, cookies, discovery or redirects.
    return new Promise((resolveResponse, reject) => {
        const options: RequestOptions = {
            agent: false, signal, headers: { 'Accept-Encoding': 'identity', ...upload?.headers },
        }
        const onResponse = (response: IncomingMessage) => {
            const status = response.statusCode ?? 0
            if (upload ? status < 200 || status >= 300 : status !== 200) {
                response.destroy()
                reject(Error(`USB interface returned HTTP ${response.statusCode}`))
                return
            }
            resolveResponse(response)
        }
        const req = upload ? request(origin + path, { ...options, method: 'POST' }, onResponse)
            : get(origin + path, options, onResponse)
        // Bun can deliver the socket after it connects. A separate connect timer
        // then aborts a healthy download while the tablet prepares a large ZIP.
        req.on('error', reject)
        req.setTimeout(30_000, () => req.destroy(Error('USB transfer timed out (30 seconds without data)')))
        if (upload) {
            for (const part of upload.parts) req.write(part)
            req.end()
        }
    })
}

function stockUpload(filename: string, size: number) {
    // The filename comes from a validated local backup path and cannot contain
    // header delimiters or control characters.
    const boundary = `weft-${randomUUID()}`
    const start = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`)
    const end = Buffer.from(`\r\n--${boundary}--\r\n`)
    // Paper Pro rejects the entire multipart body at 100,000,000 bytes,
    // including the UTF-8 filename. The boundary UUID always has the same length.
    const length = start.length + size + end.length
    return { boundary, start, end, length, tooLarge: length >= USB_IMPORT_LIMIT }
}

export async function uploadStockArchive(origin: string, filename: string, archive: Buffer, signal?: AbortSignal) {
    const { boundary, start, end, length, tooLarge } = stockUpload(filename, archive.length)
    if (tooLarge) throw Error('The USB upload must be smaller than 100 MB.')
    const response = await requestUsb(origin, '/upload', signal, {
        parts: [start, archive, end],
        headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': length,
            Origin: origin,
            Referer: `${origin}/`,
        },
    })
    for await (const _chunk of response) { /* Consume the response before reading the destination. */ }
    if (!response.complete) throw Error('USB upload response was interrupted')
}

type StockFolderEntry = Omit<StockItem, 'sourcePath' | 'localPath'> & { name: string }

export async function listStockFolder(origin: string, folderId: string, signal?: AbortSignal): Promise<StockFolderEntry[]> {
    const response = await requestUsb(origin, `/documents/${folderId}`, signal)
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of response) {
        length += chunk.length
        if (length > 32 * 1024 * 1024) throw Error('USB folder listing is unexpectedly large')
        chunks.push(chunk)
    }
    const rows: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!Array.isArray(rows)) throw Error('USB interface did not return a folder listing')
    const seen = new Set<string>()
    return rows.map((row) => {
        const name = row?.VisibleName ?? row?.VissibleName
        if (!row || typeof row.ID !== 'string' || !UUID.test(row.ID) || typeof name !== 'string' ||
            (row.Type !== 'CollectionType' && row.Type !== 'DocumentType')) {
            throw Error('USB interface returned an unrecognized library entry')
        }
        const id = row.ID.toLowerCase()
        if (seen.has(id) || (typeof row.Parent === 'string' && row.Parent.toLowerCase() !== folderId)) {
            throw Error('The folder listing changed or returned the same item twice')
        }
        seen.add(id)
        return {
            id, name, kind: row.Type === 'CollectionType' ? 'folder' : 'document',
            fileType: typeof row.fileType === 'string' ? row.fileType : null,
            tabletBytes: byteEstimate(row.sizeInBytes),
            revision: typeof row.Version === 'number' || typeof row.Version === 'string' ? row.Version : null,
            modified: typeof row.ModifiedClient === 'string' ? row.ModifiedClient : null,
        }
    })
}

export async function scanStockLibrary(origin = USB_ORIGIN, signal?: AbortSignal): Promise<StockItem[]> {
    const result: StockItem[] = []
    const seen = new Set<string>()
    const pending: Array<{ id: string; path: string[]; local: string }> = [{ id: '', path: [], local: 'library' }]
    for (let i = 0; i < pending.length; i++) {
        const folder = pending[i]!
        try {
            const used = new Set<string>()
            for (const { name, ...item } of await listStockFolder(origin, folder.id, signal)) {
                const { id, kind } = item
                if (seen.has(id)) throw Error('The folder listing changed or returned the same item twice')
                seen.add(id)
                const sourcePath = [...folder.path, name]
                const leaf = safeName(name)
                const ext = kind === 'document' ? '.rmdoc' : ''
                let local = leaf + ext
                for (let n = 0; used.has(local.normalize('NFKC').toLowerCase()); n++) {
                    local = `${leaf} [${id}${n ? `-${n}` : ''}]${ext}`
                }
                used.add(local.normalize('NFKC').toLowerCase())
                const localPath = `${folder.local}/${local}`
                result.push({ ...item, sourcePath, localPath })
                if (kind === 'folder') pending.push({ id, path: sourcePath, local: localPath })
            }
        } catch (error) {
            const name = folder.path.length ? displayStockPath(folder.path) : 'My files'
            throw Error(`Could not list ${name}: ${describe(error)}. ${CONNECT_HELP}`)
        }
    }
    return result
}

export function fingerprint(items: StockItem[]): string {
    return JSON.stringify(items.map(({ id, kind, fileType, sourcePath, revision, modified, tabletBytes }) =>
        JSON.stringify([id, kind, fileType, sourcePath, revision, modified, tabletBytes])).sort())
}

function object(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stockPayloadHash(documentId: string, content: Record<string, unknown>, files: Map<string, string>) {
    // Stock import assigns new page IDs. Use each page's catalogue position
    // for both references and filenames while retaining the order and .rm bytes.
    const catalogue = object(content.cPages)
    const pages = Array.isArray(catalogue.pages) ? catalogue.pages.map(page => object(page).id) : content.pages
    const pageIds = new Map<string, string>()
    if (Array.isArray(pages)) {
        for (const [position, id] of pages.entries()) {
            if (typeof id !== 'string' || !UUID.test(id)) throw Error('Native document has an invalid page ID')
            if (pageIds.has(id)) throw Error('Native document has duplicate page IDs')
            pageIds.set(id, `page:${position}`)
        }
    }
    const pageId = (id: unknown) => typeof id === 'string' && pageIds.has(id) ? [pageIds.get(id)] : id
    const replaceReferences = (rows: unknown[], key: string) => rows.map(row => {
        const fields = object(row)
        return Object.hasOwn(fields, key) ? { ...fields, [key]: pageId(fields[key]) } : row
    })
    if (Array.isArray(content.pages)) content.pages = content.pages.map(pageId)
    if (Array.isArray(catalogue.pages)) catalogue.pages = replaceReferences(catalogue.pages, 'id')
    if (Array.isArray(content.pageTags)) content.pageTags = replaceReferences(content.pageTags, 'pageId')
    const lastOpened = object(catalogue.lastOpened)
    if (Object.hasOwn(lastOpened, 'value')) lastOpened.value = pageId(lastOpened.value)

    const canonicalContent = JSON.stringify(content, (_key, value: unknown) =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)) : value)
    const payload = [canonicalContent]
    for (const [path, hash] of files) {
        const suffix = path.slice(documentId.length)
        if (path.startsWith(documentId) && suffix.startsWith('/')) {
            const page = suffix.slice(1, 37)
            const rest = suffix.slice(37)
            if (pageIds.has(page) && (rest.startsWith('.') || rest.startsWith('/'))) {
                payload.push(JSON.stringify(['page', pageIds.get(page), rest, hash]))
                continue
            }
        }
        const name = path.startsWith(documentId) && (suffix.startsWith('.') || suffix.startsWith('/'))
            ? ['document', suffix] : ['other', path]
        payload.push(JSON.stringify([name, hash]))
    }
    return createHash('sha256').update(JSON.stringify(payload.sort())).digest('hex')
}

async function inspectArchive(input: string, document: Pick<StockItem, 'id' | 'fileType'>, signal?: AbortSignal, comparePayload = false) {
    signal?.throwIfAborted()
    const zip = await openPromise(input, { autoClose: false })
    const payload = new Map<string, string>()
    const entries = new Map<string, number>()
    const metadataName = `${document.id}.metadata`
    const contentName = `${document.id}.content`
    let metadata: Record<string, unknown> | undefined
    let content: Record<string, unknown> | undefined
    try {
        for await (const entry of zip.eachEntry()) {
            signal?.throwIfAborted()
            if (entries.has(entry.fileName)) throw Error('Archive contains duplicate entries')
            entries.set(entry.fileName, entry.uncompressedSize)
            const isHeader = entry.fileName === contentName || entry.fileName === metadataName
            if (isHeader && entry.uncompressedSize > 16 * 1024 * 1024) throw Error('Native document metadata is unexpectedly large')
            let checksum = 0
            const hash = comparePayload && !isHeader && !entry.fileName.endsWith('/')
                ? createHash('sha256') : undefined
            const chunks: Buffer[] = []
            const stream = await zip.openReadStreamPromise(entry)
            if (signal) addAbortSignal(signal, stream)
            for await (const chunk of stream) {
                checksum = crc32(chunk, checksum)
                hash?.update(chunk)
                if (isHeader) chunks.push(chunk)
            }
            if (checksum !== entry.crc32) throw Error('Archive checksum did not match')
            if (hash) payload.set(entry.fileName, hash.digest('hex'))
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
    // An empty native type cannot cancel a source requirement in the USB listing.
    const fileType = content.fileType || document.fileType
    if (document.fileType && content.fileType && document.fileType !== content.fileType) {
        throw Error('Archive document type does not match the tablet listing')
    }
    if ((fileType === 'pdf' || fileType === 'epub') && !entries.get(`${document.id}.${fileType}`)) {
        throw Error('Archive is missing the original document')
    }
    return {
        archiveType: typeof fileType === 'string' ? fileType : 'unknown',
        payloadDigest: comparePayload ? stockPayloadHash(document.id, content, payload) : undefined,
    }
}

// Start with a private copy-on-write clone, never a hard link. Compare
// against the actual USB stream even when the tablet revision is unchanged.
async function updateClone(response: IncomingMessage, filename: string, signal?: AbortSignal) {
    const file = await open(filename, 'r+')
    let offset = 0, reused = 0
    const hash = createHash('sha256')
    try {
        await file.chmod(0o600)
        for await (const chunk of response) {
            signal?.throwIfAborted()
            hash.update(chunk)
            const prior = Buffer.allocUnsafe(chunk.length)
            const { bytesRead } = await file.read(prior, 0, prior.length, offset)
            if (bytesRead === chunk.length && prior.equals(chunk)) reused += bytesRead
            else {
                const { bytesWritten } = await file.write(chunk, 0, chunk.length, offset)
                if (bytesWritten !== chunk.length) throw Error('Incomplete archive write')
            }
            offset += chunk.length
        }
        await file.truncate(offset)
        return { reused, digest: hash.digest('hex') }
    } finally {
        await file.close()
    }
}

async function exportDocument(origin: string, output: string, document: Pick<StockItem, 'id' | 'fileType' | 'localPath'>, signal?: AbortSignal, comparePayload = false, previous?: string) {
    const destination = join(output, document.localPath)
    const temporary = join(output, `.${document.id}.partial`)
    try {
        let cloned = false
        if (previous) {
            try {
                await copyFile(previous, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
                cloned = true
            } catch (error) {
                if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
            }
        }
        const response = await requestUsb(origin, `/download/${document.id}/rmdoc`, signal)
        const hash = createHash('sha256')
        let reused = 0
        if (cloned) {
            const result = await updateClone(response, temporary, signal)
            for await (const chunk of createReadStream(temporary, { signal })) hash.update(chunk)
            if (hash.copy().digest('hex') !== result.digest) throw Error('Incremental backup differs from the USB archive')
            reused = result.reused
        } else {
            const checksum = new Transform({
                transform(chunk, _encoding, done) {
                    hash.update(chunk)
                    done(null, chunk)
                },
            })
            await pipeline(response, checksum, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal })
        }
        if (!response.complete) throw Error('USB response was interrupted')
        const { archiveType, payloadDigest } = await inspectArchive(temporary, document, signal, comparePayload)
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
        return { reused, archiveBytes: measured, archiveType, archiveSha256: hash.digest('hex'), ...(payloadDigest ? { payloadDigest } : {}) }
    } finally {
        await rm(temporary, { force: true })
    }
}

export async function readStockPayloadDigest(origin: string, document: Pick<StockItem, 'id' | 'fileType'>, signal?: AbortSignal): Promise<string> {
    const scratch = await mkdtemp(join(tmpdir(), 'weft-verify-restore-'))
    try {
        // ZIP verification needs random access. Use one temporary file even
        // when an exported archive is too large to keep alongside the upload.
        return (await exportDocument(origin, scratch, { ...document, localPath: 'readback.rmdoc' }, signal, true)).payloadDigest!
    } finally {
        await rm(scratch, { recursive: true, force: true })
    }
}

export function usbImportBlocker(backup: BackupReport, toRoot = false) {
    const problems: string[] = []
    for (const { document, archiveType, error } of backup.documents) {
        if (!error && archiveType !== 'notebook' && archiveType !== 'pdf' && archiveType !== 'epub') {
            problems.push(`USB restore cannot verify the document type for ${displayStockPath(document.sourcePath)}.`)
        }
    }
    const large = backup.documents.flatMap(({ document, archiveBytes }) => {
        if (!archiveBytes) return []
        const upload = stockUpload(basename(document.localPath), archiveBytes)
        return upload.tooLarge ? [`  ${displayStockPath(document.sourcePath)} (${bytes(upload.length)} to upload)`] : []
    })
    if (large.length) {
        problems.push('USB restore blocked. These uploads reach the 100 MB limit including the file name and form data.')
        problems.push(large.join('\n'))
    }
    if (!toRoot) {
        // Backup disambiguates local names. Stock restore matches the original
        // title within each parent, so identical sibling folders cannot be mapped.
        const sibling = (item: StockItem) => JSON.stringify([dirname(item.localPath), item.sourcePath.at(-1)])
        const siblings = Map.groupBy(backup.folders, sibling)
        for (const { document } of backup.documents) {
            if (siblings.has(sibling(document))) {
                problems.push(`A folder and a document share the name ${displayStockPath(document.sourcePath)}. Rename one and back up again.`)
            }
        }
        const duplicates = [...siblings.values()].filter(group => group.length > 1)
        if (duplicates.length) {
            problems.push('USB restore cannot match folders with the same name under one parent.')
            for (const group of duplicates) {
                problems.push(`  ${displayStockPath(group[0]!.sourcePath)} (${group.length} folders)`)
            }
            problems.push('Give each folder a unique name on the tablet and make a new backup before resetting.')
        }
    }
    return problems.length ? problems.join('\n') : undefined
}

type BackupResult = 'scan' | 'skipped' | 'complete' | 'incomplete' | 'blocked'

/** An explicit PC command, independent from installing Weft or contacting any relay. */
export async function backupLibrary(options: {
    output?: string
    previous?: string | undefined
    dryRun?: boolean
    confirm?: () => Promise<boolean>
}, origin = USB_ORIGIN): Promise<BackupResult> {
    if (!options.dryRun && !options.output) throw Error('Usage: weft backup --output NEW_FOLDER (or weft backup --dry-run)')
    if (options.output === '') throw Error('Choose a new destination folder with --output')
    if (options.previous !== undefined && (!options.previous || options.dryRun)) throw Error('Use --previous BACKUP_FOLDER with --output NEW_FOLDER')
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
            console.log(`  ${displayStockPath(document.sourcePath)}: ${document.tabletBytes === null ? 'unknown size' : bytes(document.tabletBytes) + ' on tablet'}`)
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
        const previous = new Map<string, string>()
        if (options.previous) {
            const root = await realpath(options.previous)
            // Deleting a prior backup must never delete the new one with it.
            const parent = relative(root, await realpath(dirname(output!)))
            if (!isAbsolute(parent) && parent !== '..' && !parent.startsWith('..' + sep)) {
                throw Error('Choose a destination outside the previous backup folder.')
            }
            const backup = await verifyStockBackup(root)
            if (!backup.downloadComplete) throw Error('Previous backup failed verification. Choose a complete backup or omit --previous.')
            for (const { document } of backup.documents) previous.set(document.id, join(root, document.localPath))
        }
        const result = await saveStockBackup({ output: output!, items, previous, log: console }, origin)
        if (!result.downloadComplete) return 'incomplete'
        return usbImportBlocker(result) ? 'blocked' : 'complete'
    } catch (error) {
        if (!outOfSpace(error)) throw error
        console.error('The destination ran out of space. Backup incomplete; any completed archives were left in place. Do not enable Developer Mode.')
        return 'incomplete'
    }
}

export async function saveStockBackup(options: {
    output: string
    items: StockItem[]
    previous?: Map<string, string>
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
    let reusedBytes = 0
    const results: SavedDocument[] = []
    for (const [index, document] of documents.entries()) {
        const prefix = `[${index + 1}/${documents.length}] ${displayStockPath(document.sourcePath)}`
        try {
            const { reused, ...archive } = await exportDocument(origin, output, document, signal, false, options.previous?.get(document.id))
            reusedBytes += reused
            const { archiveBytes } = archive
            const overUsbImportLimit = stockUpload(basename(document.localPath), archiveBytes).tooLarge
            results.push({ document, ...archive, overUsbImportLimit })
            total += archiveBytes
            saved++
            if (overUsbImportLimit) overLimit++
            log.log(`${prefix}: saved ${bytes(archiveBytes)}${overUsbImportLimit ? ' (too large to restore over USB)' : ''}.`)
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
    if (options.previous?.size) log.log(`Matching archive bytes left unchanged in cloned files: ${bytes(reusedBytes)}. Actual disk savings depend on the drive.`)
    let verificationError: string | undefined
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
    for (const { document, error } of results) {
        if (error) log.error(`Not saved: ${displayStockPath(document.sourcePath)} — ${error}`)
    }
    if (!downloadComplete) log.error('Backup incomplete. Do not enable Developer Mode until missing or changed files are protected.')
    const blocked = usbImportBlocker(manifest)
    if (blocked) log.error(`${blocked}\nDo not reset the tablet. Keep the original files and the backup.`)
    else if (downloadComplete) log.log('All archives passed local checks. Keep the tablet connected and run weft restore --before-reset --input BACKUP_FOLDER before resetting.')
    return manifest
}

/** Verify today's local archive bytes against the inventory saved by this backup. */
export async function verifyStockBackup(output: string, signal?: AbortSignal, comparePayload = false): Promise<BackupReport> {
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
            manifest.overUsbImportLimit !== manifest.documents.filter(row => row.overUsbImportLimit).length) {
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
            const { archiveType, payloadDigest } = await inspectArchive(filename, document, signal, comparePayload)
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
            // Older manifests counted only the file. Always recalculate before restore.
            documents.push({ ...prior, archiveType, payloadDigest, overUsbImportLimit: stockUpload(basename(document.localPath), archiveBytes).tooLarge })
        } catch (error) {
            documents.push({ document, error: describe(error) })
        }
    }
    const saved = documents.filter(doc => !doc.error).length
    return {
        ...manifest, totalArchiveBytes, documents, saved,
        downloadComplete: manifest.downloadComplete === true && saved > 0 && saved === documents.length,
        overUsbImportLimit: documents.filter(doc => doc.overUsbImportLimit).length,
    }
}
