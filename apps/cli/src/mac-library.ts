import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { desktop_pen_setting, document_pages, guest_assets, page_index, valid_image } from '../../../device/target/revisions/weft_revisions.js'

export type MacItem = {
    id: string
    name: string
    parent: string
    kind: 'folder' | 'notebook' | 'pdf' | 'epub'
    modified: number
}
export type MacPaper = {
    content: Buffer
    ink: Buffer
    revision: string
    native?: { address: string; scope: string; hash: string; photos: Map<string, string> }
    context?: string
    indexed: boolean
    indexing?: true
    newerDetails?: true
    hasPdf: boolean
    template?: string
    ambiguousTemplate?: true
    pdfHash?: string
}

export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const v6 = Buffer.from('reMarkable .lines file, version=6')
const image = /^[A-Za-z0-9_-]{1,64}\.(?:jpg|jpeg|png)$/
const MiB = 1024 * 1024
const pdfLimit = 256 * MiB
const decoder = new TextDecoder('utf-8', { fatal: true })
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const unavailable = 'Not downloaded or unavailable. Check sync in the desktop app and refresh.'
const changed = 'The desktop library changed. Refresh and try again.'

export class LibraryError extends Error {}
function requireFile(ok: unknown, message = unavailable): asserts ok {
    if (!ok) throw new LibraryError(message)
}

async function directory(path: string) {
    requireFile(isAbsolute(path))
    const absolute = resolve(path)
    // System aliases used by macOS temporary directories. Do not resolve
    // symlinks supplied inside an account or by the caller.
    const root = process.platform === 'darwin' && /^\/(var|tmp)\//.test(absolute) ? '/private' + absolute : absolute
    requireFile(await realpath(root) === root && (await lstat(root)).isDirectory())
    return root
}

function identity(s?: BigIntStats) {
    return s && [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':')
}

async function info(path: string) {
    try { return await lstat(path, { bigint: true }) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
}

// Bound the read to the size we inspected, even if another process appends.
// The descriptor and the directory entry must still describe the same file.
async function read(path: string, stat: BigIntStats, hashOnly = false) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const matches = async () => requireFile(identity(await file.stat({ bigint: true })) === identity(stat), changed)
        await matches()
        const size = Number(stat.size)
        const data = Buffer.allocUnsafe(hashOnly ? Math.min(size, MiB) : size)
        const hash = hashOnly ? createHash('sha256') : undefined
        for (let pos = 0; pos < size;) {
            const offset = hash ? 0 : pos
            const { bytesRead } = await file.read(data, offset, Math.min(data.length, size - pos), pos)
            requireFile(bytesRead > 0, changed)
            if (hash) hash.update(data.subarray(0, bytesRead))
            pos += bytesRead
        }
        await matches()
        return hash ? hash.digest() : data
    } finally {
        await file.close()
    }
}

class Snapshot {
    private readonly files = new Map<string, BigIntStats | undefined>()
    constructor(readonly root: string) {}

    async inspect(name: string, max: number) {
        const path = join(this.root, name)
        const stat = await info(path)
        if (stat) {
            requireFile(stat.isFile() && stat.nlink === 1n && (!process.getuid || stat.uid === BigInt(process.getuid())))
            requireFile(stat.size <= max, 'This file exceeds the local viewer size limit.')
        }
        this.files.set(path, stat)
        return stat
    }

    async file(name: string, max: number) {
        const stat = await this.inspect(name, max)
        return stat && read(join(this.root, name), stat)
    }

    async absent(name: string) {
        requireFile(!await this.inspect(name, MiB), 'This document is busy or unavailable. Refresh and try again.')
    }

    async folder(name: string) {
        const path = join(this.root, name)
        const stat = await info(path)
        requireFile(!stat || stat.isDirectory())
        this.files.set(path, stat)
        return !!stat
    }

    stat(name: string) {
        return this.files.get(join(this.root, name))
    }

    async verify() {
        await Promise.all([...this.files].map(async ([path, token]) =>
            requireFile(identity(await info(path)) === identity(token), changed)))
    }
}

function object(data: Buffer) {
    const value = JSON.parse(decoder.decode(data))
    requireFile(value && typeof value === 'object' && !Array.isArray(value))
    return value
}

function item(id: string, bytes?: Buffer): MacItem {
    requireFile(bytes)
    const m = object(bytes)
    const parent = m.parent === undefined ? '' : m.parent
    requireFile(typeof m.visibleName === 'string' && m.visibleName.trim() &&
        typeof parent === 'string' && (!parent || uuid.test(parent)) &&
        !m.deleted && !m.trashed && !m.deletedAt &&
        (m.type === 'CollectionType' || m.type === 'DocumentType'))
    const modified = Number(m.lastModified)
    return {
        id, name: m.visibleName, parent, kind: m.type === 'CollectionType' ? 'folder' : 'notebook',
        modified: Number.isFinite(new Date(modified).valueOf()) ? modified : 0,
    }
}

const metadata = (name: string) => name.endsWith('.metadata') && uuid.test(name.slice(0, -9))
const maxDepth = 256

function documentKind(fileType: unknown): Exclude<MacItem['kind'], 'folder'> {
    if (fileType === 'pdf' || fileType === 'epub') return fileType
    requireFile(fileType === undefined || fileType === '' || fileType === 'notebook')
    return 'notebook'
}

export async function libraries(home = homedir()): Promise<string[]> {
    try {
        const base = await directory(join(home, 'Library/Containers/com.remarkable.desktop/Data/Library/Application Support/remarkable'))
        const roots: string[] = []
        for (const entry of await readdir(base, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.') || /^templates?$/i.test(entry.name)) continue
            try {
                const path = await directory(join(base, entry.name))
                if ((await readdir(path, { withFileTypes: true })).some(f => f.isFile() && metadata(f.name))) roots.push(path)
            } catch { /* An unavailable account need not hide other libraries. */ }
        }
        return roots.sort()
    } catch { return [] }
}

export async function catalogue(root: string): Promise<MacItem[]> {
    let names: Set<string>
    try {
        root = await directory(root)
        names = new Set(await readdir(root))
    } catch { throw new LibraryError(unavailable) }
    const ids = [...names].filter(metadata).map(name => name.slice(0, -9))
    const items = new Map<string, MacItem>()
    // Keep descriptors and memory bounded even on a large account.
    const queue = ids.values()
    async function scan() {
        for (const id of queue) {
            if (names.has(id + '.tombstone') || names.has(id + '.cloudarchive')) continue
            try {
                const source = new Snapshot(root)
                const row = item(id, await source.file(id + '.metadata', 256 * 1024))
                if (row.kind !== 'folder' && names.has(id + '.content')) {
                    const content = await source.file(id + '.content', 8 * MiB)
                    requireFile(content)
                    row.kind = documentKind(object(content).fileType)
                }
                await source.verify()
                items.set(id, row)
            } catch { /* Skip an incomplete entry, not the whole account. */ }
        }
    }
    await Promise.all(Array.from({ length: 8 }, scan))
    return ids.flatMap(id => {
        const row = items.get(id)
        if (!row) return []
        const seen = new Set([id])
        for (let parent = row.parent; parent;) {
            const folder = items.get(parent)
            if (seen.size >= maxDepth || seen.has(parent) || folder?.kind !== 'folder') return []
            seen.add(parent)
            parent = folder.parent
        }
        return [row]
    })
}

type Register = { value?: unknown; timestamp?: string }
type PageRow = Record<string, unknown> & { id: string; idx?: Register; template?: Register; deleted?: Register; redir?: Register }

// Page order and PDF redirection are resolved by the Rust catalogue. Independently
// check membership here so a stale selection cannot read a retired page or photo.
function sheet(c: ReturnType<typeof object>, page: string) {
    const v2 = c.formatVersion === 2
    requireFile(v2 || ((c.formatVersion == null || c.formatVersion === 1) && c.cPages == null))
    const raw = v2 ? c.cPages?.pages : c.pages
    requireFile(Array.isArray(raw) && raw.length <= 4096)
    const pages: PageRow[] = v2 ? raw : raw.map(id => ({ id }))
    const match = pages.find(p => p.id === page)
    requireFile(match && (match.deleted === undefined || match.deleted?.value === 0) &&
        pages.filter(p => p.id.toLowerCase() === page.toLowerCase()).length === 1,
        'This page is no longer in the document. Refresh the library.')
    return match
}

// No template is different from an ambiguous positional sidecar. Use the
// editor's actual live order, including tied positions and retired pages.
function paperTemplate(row: PageRow, content: Buffer, data?: Buffer) {
    if (row.template !== undefined) {
        const name = row.template?.value
        return typeof name === 'string' && name ? name : null
    }
    if (!data) return
    try {
        const pages = document_pages(content)
        const names = decoder.decode(data).replace(/\r?\n$/, '').split(/\r?\n/)
        return names.length === pages.length ? names[pages.indexOf(row.id)] || null : null
    } catch { return null }
}

async function selected<T>(root: string, doc: string, page: string | undefined,
    readSelected: (s: Snapshot, content: Buffer, metadata: Buffer) => Promise<T>): Promise<T> {
    try {
        requireFile(typeof doc === 'string' && uuid.test(doc) && (page === undefined || typeof page === 'string' && uuid.test(page)))
        const source = new Snapshot(await directory(root))
        const seen = new Set<string>()
        let metadata: Buffer | undefined
        for (let id = doc; id;) {
            requireFile(!seen.has(id) && seen.size < maxDepth)
            seen.add(id)
            await Promise.all(['.lock', '.tombstone', '.cloudarchive', '.metadata.remote'].map(ext => source.absent(id + ext)))
            const bytes = await source.file(id + '.metadata', 256 * 1024)
            const row = item(id, bytes)
            if (id === doc) metadata = bytes
            requireFile((row.kind === 'folder') === (id !== doc))
            id = row.parent
        }
        await source.absent(doc + '.content.remote')
        const content = await source.file(doc + '.content', 8 * MiB)
        requireFile(content && metadata)
        const result = await readSelected(source, content, metadata)
        await source.verify()
        await directory(source.root)
        await source.absent(doc + '.lock')
        return result
    } catch (error) {
        if (error instanceof LibraryError) throw error
        throw new LibraryError(unavailable)
    }
}

const v8 = Buffer.from('\0\0\0\x0crM sync tree\0\0\0\x08')
const rootTags = [4, 3].map(tag => Buffer.from([0, 0, 0, tag, 0, 0, 0, 1]))
type Receipt = [name: string, stat: BigIntStats | undefined, hash: string | undefined, kind?: 'details']

// The desktop has a variable preamble before a one-byte root entry.
// Locate that entry by framing, never by a fixed account-specific offset.
// The compact capture format instead has a count followed directly by files.
function verifyIndex(tree: Buffer, files: Receipt[], ink: string) {
    if (tree.length < 32) return false
    let pos = tree.length
    for (const tag of rootTags) {
        const prefix = tree.subarray(0, pos)
        for (let at = prefix.indexOf(tag, v8.length); at >= 0; at = prefix.indexOf(tag, at + tag.length)) {
            if (at + 73 <= tree.length && tree.readUInt32BE(at + 9) === 32) {
                pos = at
                break
            }
        }
    }
    const compact = pos === tree.length
    if (compact) pos = 24
    // Never skip an earlier competing receipt while locating the root.
    const preamble = tree.subarray(v8.length, pos)
    if (files.some(([name]) => preamble.includes(name))) return false

    // Walk complete records even when the page is blank. A substring in
    // another path or a short final record cannot prove absence of ink.
    const wanted = new Map(files.map(file => [file[0].toLowerCase(), file]))
    const lengths = new Set(files.map(([name]) => name.length))
    const seen = new Set<string>()
    let rows = 0, indexing = false, newerDetails = false
    while (pos < tree.length) {
        if (tree.length - pos < 73 || ![3, 4].includes(tree.readUInt32BE(pos))) return false
        const size = tree.readUInt32BE(pos + 4)
        const end = pos + 8 + size
        if (!size || end + 64 > tree.length || tree.readUInt32BE(end) !== 32) return false
        if (lengths.has(size)) {
            const name = tree.toString('latin1', pos + 8, end)
            const file = wanted.get(name.toLowerCase())
            if (file) {
                const [expected, stat, hash, kind] = file
                // The Mac filesystem can fold case. Accept one exact spelling.
                if (expected !== name || seen.has(name) || !stat ||
                    tree.readBigUInt64BE(end + 36) !== 0n) return false
                const size = tree.readBigUInt64BE(end + 48)
                const modified = tree.readBigUInt64BE(end + 56)
                const digest = tree.toString('hex', end + 4, end + 36)
                if (digest !== hash || size !== stat.size || modified !== stat.mtimeNs / 1_000_000n) {
                    // Opening a notebook can advance .content and .metadata
                    // without advancing their index rows. Never infer a blank
                    // page, a changed drawing or a delivery from these rows.
                    if (kind !== 'details' || !size || !modified || /^0+$/.test(digest) ||
                        modified >= stat.mtimeNs / 1_000_000n) return false
                    newerDetails = true
                }
                // On a cloud return the desktop can rewrite author slots,
                // mark the .rm row with 2, then clear it. Never count the
                // intermediate row as a receipt or use it to authorize a send.
                const status = tree.readUInt32BE(end + 44)
                if (status === 2 && name === ink) indexing = true
                else if (status !== 0) return false
                seen.add(name)
            }
        }
        rows++
        pos = end + 64
    }
    if ((compact && tree.readUInt32BE(20) !== rows) || files.some(([name, stat]) => stat && !seen.has(name))) return false
    if (newerDetails) return seen.has(ink) && !indexing && 'newerDetails'
    return indexing ? 'indexing' : 'indexed'
}

// Page turns share the same PDF. Cache only a digest of a stable file,
// never the paper itself, and never infer a receipt from a matching size.
const papers = new Map<string, Promise<string>>()
async function pdfHash(path: string, stat: BigIntStats) {
    const key = path + ':' + identity(stat)
    let pending = papers.get(key)
    if (!pending) {
        if (papers.size >= 32) papers.delete(papers.keys().next().value!)
        pending = read(path, stat, true).then(bytes => bytes.toString('hex'))
        papers.set(key, pending)
    }
    try { return await pending }
    catch (error) {
        papers.delete(key)
        throw error
    }
}

// The native bindings decoder resolves registrations by ID. A file in the
// page directory, by itself, is never evidence that a photo belongs here.
async function photos(s: Snapshot, doc: string, page: string, ink?: Buffer) {
    const hashes = new Map<string, string>()
    const receipts: Receipt[] = []
    if (!ink?.subarray(0, v6.length).equals(v6)) return { hashes, receipts }
    let names: string[]
    try { names = guest_assets(ink) }
    catch { return }
    if (!names.length) return { hashes, receipts }
    const dir = doc + '/' + page
    if (names.length > 256 || !await s.folder(dir)) return
    let remaining = 256 * MiB
    for (const name of names) {
        if (!image.test(name)) return
        const path = dir + '/' + name
        if (await s.inspect(path + '.remote', MiB)) return
        const data = await s.file(path, 20 * MiB)
        if (!data || (remaining -= data.length) < 0 || !valid_image(name, data)) return
        const hash = digest(data)
        hashes.set(name, hash)
        receipts.push([path, s.stat(path), hash])
    }
    return { hashes, receipts }
}

export const pageAddress = (root: string, doc: string, page: string) => digest(JSON.stringify([root, doc, page]))

// Author slots belong to one catalogue. Resolve selected register clocks by
// UUID, just like catalogue::structure. Leave an ambiguous table bound as-is.
function bindAuthors(group: ReturnType<typeof object>, row: PageRow) {
    const table = group.uuids === undefined ? [] : group.uuids
    if (!Array.isArray(table)) return false
    const owners = new Map<number, string>()
    const names = new Set<string>()
    for (const entry of table) {
        if (!entry || typeof entry.first !== 'string' || !uuid.test(entry.first) || Object.keys(entry).length !== 2 ||
            !Number.isInteger(entry.second) || entry.second < 1 || entry.second > 65535 ||
            owners.has(entry.second) || names.has(entry.first.toLowerCase())) return false
        owners.set(entry.second, entry.first)
        names.add(entry.first.toLowerCase())
    }
    const resolved: [Register, string][] = []
    for (const field of [group.original, row.idx, row.template, row.deleted, row.redir]) {
        if (field?.timestamp === undefined) continue
        const stamp = typeof field.timestamp === 'string' && /^(\d+):(\d+)$/.exec(field.timestamp)
        if (!stamp) return false
        const slot = Number(stamp[1]), clock = Number(stamp[2])
        if (field.timestamp !== slot + ':' + clock || clock >= 2 ** 48) return false
        if (!slot) continue
        const owner = owners.get(slot)
        if (!owner) return false
        resolved.push([field, owner + ':' + clock])
    }
    for (const [field, stamp] of resolved) field.timestamp = stamp
    delete group.uuids
    return true
}

// Bind only the selected sheet. A full pickup receipt still requires every
// raw input, including filing and view state that cannot affect this drawing.
function scope(address: string, metadata: Buffer, layout: ReturnType<typeof object>, row: PageRow,
    template: string | undefined | { ambiguous: string }, pdf: string | undefined) {
    const meta = object(metadata)
    for (const key of ['lastModified', 'version', 'lastOpened', 'lastOpenedPage', 'visibleName', 'new', 'pinned',
        'parent', 'modified', 'metadatamodified', 'synced', 'deleted', 'tags']) delete meta[key]
    for (const key of ['lastOpenedPage', 'lastOpened', 'pageCount', 'coverPageNumber', 'tags', 'pageTags', 'sizeInBytes'])
        delete layout[key]
    if (layout.extraMetadata && typeof layout.extraMetadata === 'object' && !Array.isArray(layout.extraMetadata)) {
        const extra = layout.extraMetadata
        for (const key of Object.keys(extra)) if (typeof extra[key] === 'string' && desktop_pen_setting(key)) delete extra[key]
        if (!Object.keys(extra).length) delete layout.extraMetadata
    }
    let authorsResolved = true
    if (layout.formatVersion === 2) {
        const group = layout.cPages
        group.pages = [row]
        delete group.lastOpened
        for (const key of ['modifed', 'verticalScroll', 'scrollTime']) delete row[key]
        // Source pages keep their position stamp as well as their redirection.
        if (layout.fileType === 'notebook') delete row.idx
        else if (row.idx) delete row.idx.value
        if (row.template) {
            // The resolved name is bound below. Keep any generation stamp.
            delete row.template.value
            if (!Object.keys(row.template).length) delete row.template
        }
        authorsResolved = bindAuthors(group, row)
    }
    if (typeof template === 'string' && /^blank$/i.test(template)) template = undefined
    // A literal UUID:clock in unverified input could otherwise equal our
    // normalized register even when the original author table was absent.
    return digest(JSON.stringify([address, meta, authorsResolved ? layout : [layout], template, pdf], (_, value) => {
        if (typeof value === 'number') requireFile(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    }))
}

export async function readPaper(root: string, doc: string, page?: string): Promise<MacPaper> {
    return selected(root, doc, page, async (s, content, metadata) => {
        const pdf = doc + '.pdf'
        await s.absent(pdf + '.remote')
        const paper = await s.inspect(pdf, pdfLimit)
        const hasPdf = !!paper?.size
        const metadataHash = digest(metadata), contentHash = digest(content)
        const inputs = [s.root, doc, page, metadataHash, contentHash, identity(paper)]
        if (!page) {
            return { content, ink: Buffer.alloc(0), hasPdf, indexed: false, revision: digest(JSON.stringify(inputs)) }
        }
        const key = doc + '/' + page + '.rm'
        const sidecar = doc + '.pagedata'
        await s.absent(sidecar + '.remote')
        const data = await s.file(sidecar, MiB)
        const layout = object(content)
        const kind = documentKind(layout.fileType)
        const row = sheet(layout, page)
        const template = paperTemplate(row, content, data)
        const hasFolder = await s.folder(doc)
        if (hasFolder) await s.absent(key + '.remote')
        const ink = hasFolder ? await s.file(key, 64 * MiB) : undefined
        requireFile(!ink || ink.length)
        const tree = await s.file('.tree', 64 * MiB)
        const valid = tree && tree.length > 24 && tree.subarray(0, v8.length).equals(v8)
        if (!ink && valid) requireFile(!tree.includes(key))
        const hash = hasPdf ? await pdfHash(join(s.root, pdf), paper) : undefined
        const sidecarHash = data && digest(data), inkHash = ink && digest(ink)
        // Older notebooks omit fileType. A local or indexed EPUB source
        // rules out that inference, even if the rendered PDF is missing.
        const epub = doc + '.epub'
        const notebook = kind === 'notebook' && !paper && (layout.fileType === 'notebook' ||
            (!await s.inspect(epub, Number.MAX_SAFE_INTEGER) && !await s.inspect(epub + '.remote', MiB)))
        // A missing or inaccessible photo must not hide an unsent drawing.
        // Leave the desktop read-only and never accept a racing snapshot.
        const assets = await photos(s, doc, page, ink).catch(error => {
            if (error instanceof LibraryError && error.message === changed) throw error
            return undefined
        })
        const receipt = template !== null && !!valid && !!assets && (kind === 'pdf' ? hasPdf : notebook) &&
            verifyIndex(tree, [
                [pdf, paper, hash],
                [epub, undefined, undefined],
                [epub + '.remote', undefined, undefined],
                [doc + '.metadata', s.stat(doc + '.metadata'), metadataHash, 'details'],
                [doc + '.content', s.stat(doc + '.content'), contentHash, 'details'],
                [sidecar, s.stat(sidecar), sidecarHash],
                [key, s.stat(key), inkHash],
                ...assets.receipts,
            ], key)
        const revision = digest(JSON.stringify([...inputs, sidecarHash, inkHash, hash]))
        // Keep the original hashes for legacy draft and handoff receipts.
        const bindings = assets && assets.hashes.size ? [[...assets.hashes]] : []
        const context = digest(JSON.stringify([...inputs, sidecarHash, hash, ...bindings]))
        const address = pageAddress(s.root, doc, page)
        layout.fileType = kind
        if (layout.formatVersion !== 2) {
            // v1 source files use positional redirects. Keep the actual PDF
            // page even when a sibling is inserted ahead of this sheet.
            delete layout.pages
            layout.redirectionPageMap = kind === 'notebook' ? undefined : page_index(content, page)
        }
        const native = assets && {
            address, scope: scope(address, metadata, layout, row, template === null ? { ambiguous: sidecarHash ?? contentHash } : template,
                hash),
            hash: inkHash ?? digest(''), photos: assets.hashes,
        }
        return {
            content, ink: ink ?? Buffer.alloc(0), revision, ...(native && { native }), indexed: receipt === 'indexed', context,
            ...(receipt === 'indexing' && { indexing: true as const }),
            ...(receipt === 'newerDetails' && { newerDetails: true as const }),
            hasPdf, ...(hash && { pdfHash: hash }), ...(template && { template }),
            ...(template === null && { ambiguousTemplate: true as const }),
        }
    })
}

export async function readAsset(root: string, doc: string, page: string, name: string): Promise<Buffer> {
    requireFile(typeof page === 'string' && uuid.test(page) && typeof name === 'string' && (name === 'pdf' || image.test(name)))
    return selected(root, doc, page, async (s, content) => {
        const layout = object(content)
        sheet(layout, page)
        const pdf = name === 'pdf'
        const kind = documentKind(layout.fileType)
        if (pdf) requireFile(kind !== 'notebook')
        else requireFile(await s.folder(doc) && await s.folder(doc + '/' + page))
        const key = pdf ? doc + '.pdf' : doc + '/' + page + '/' + name
        await s.absent(key + '.remote')
        const bytes = await s.file(key, pdf ? pdfLimit : 20 * MiB)
        requireFile(bytes && bytes.length)
        return bytes
    })
}
