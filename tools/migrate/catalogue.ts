import { Database } from 'bun:sqlite'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { document_pages, new_catalogue, valid_asset_filename } from '../../device/target/revisions/weft_revisions.js'
import { recoveryPage } from '../../packages/sync-engine/src/snapshot'
import { digest, history, Invalid, json, record, type PageReader } from './history'
import { pageNameFile } from '../../device/revisions/client'
import type { Item } from './library'

type Entry = {
    id: string; name: string; parent: string; type: 'notebook' | 'pdf' | 'epub' | 'folder'
    pages: { id: string; name?: string; fileIndex?: number; nativeIndex?: string; template?: string }[]
    createdTime?: number; lastModified?: number; lastOpened?: number; deleted?: boolean
    lastOpenedPage?: string; coverPage?: string; pdfPageMapVerified?: boolean
    importedPdfPageCount?: number; importedPdfSha256?: string
}

export interface Reader extends PageReader {
    getDocuments(user: string): string
    isAccountFenced(user: string): boolean
    getSyncExclusions(user: string): string[]
    catalogueExclusions(docs: Entry[], roots: Set<string>): Set<string>
    webOpens(user: string): { doc: string; page: string; at: number }[]
    retentionStates(user: string): Record<string, string>
    residentSources(user: string): string[]
    availableSources(user: string): string[]
    getFileRef(user: string, id: string): { path: string; size: number; mime: string; etag: string } | null
}

const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export function directory(path: string) {
    path = resolve(path)
    if (!lstatSync(path).isDirectory()) throw new Invalid('Invalid backup directory')
    return realpathSync(path)
}

export function file(root: string | undefined, name: string) {
    if (!root) return
    const path = join(root, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile() || realpathSync(path) !== path || stat.size > 128 << 20) throw new Invalid('Invalid backup file')
    return path
}

// The tablet can keep the photo under a page-local name and reference it
// through a single link. Keep the name from the scene in both archives.
function tabletImage(root: string | undefined, doc: string, page: string, name: string) {
    if (!valid_asset_filename(name)) throw new Invalid('Invalid image name')
    if (!root) return
    const folder = join(root, doc, page)
    const alias = join(folder, name)
    const entry = lstatSync(alias, { throwIfNoEntry: false })
    if (!entry) return
    const link = entry.isSymbolicLink() ? text.decode(readlinkSync(alias, 'buffer')) : undefined
    const target = link?.replace(/^\.\//, '') ?? name
    if (target.split('/').some(part => !part || part === '.' || part === '..'))
        throw new Invalid('Invalid tablet image link')
    // file() requires the exact path, rejecting additional links in any component.
    const path = file(folder, target)
    if (!path) throw new Invalid('Missing tablet image target')
    const before = lstatSync(path, { bigint: true })
    if (before.nlink !== 1n || before.size > (20n << 20n) ||
        link !== undefined && before.dev !== lstatSync(root, { bigint: true }).dev)
        throw new Invalid('Invalid tablet image')
    const bytes = readFileSync(path)
    const after = lstatSync(path, { bigint: true })
    if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
        BigInt(bytes.length) !== before.size || link !== undefined && text.decode(readlinkSync(alias, 'buffer')) !== link)
        throw new Invalid('Tablet image changed during import')
    return bytes
}

async function pageCount(source: string) {
    const web = resolve(import.meta.dir, '../../apps/web')
    const pdf = await import(Bun.resolveSync('pdfjs-dist/legacy/build/pdf.mjs', web))
    const task = pdf.getDocument({ data: await Bun.file(source).bytes(), verbosity: 0 })
    try { return (await task.promise).numPages as number }
    catch { throw new Invalid('Cannot read the PDF page count') }
    finally { await task.destroy() }
}

function check(doc: Entry, content: Uint8Array, native: boolean, count: number | undefined, hasSource: () => boolean) {
    const data = JSON.parse(text.decode(content))
    const implicit = data.fileType === undefined || data.fileType === ''
    const unclear = 'Cannot verify the original document type. Restore the matching catalogue and source files on the old tablet, sync and make a new backup.'
    if (implicit && (doc.type !== 'notebook' || hasSource())) throw new Invalid(unclear)
    let ids: string[]
    try { ids = document_pages(content) }
    catch (error) {
        if (implicit) throw new Invalid(unclear)
        throw error
    }
    const mismatch = 'Page order differs from the snapshot'
    if (!implicit && data.fileType !== doc.type || ids.length !== doc.pages.length) throw new Invalid(mismatch)
    const sameOrder = doc.pages.every((page, i) => page.id === ids[i])
    // V1 enumerated every v2 document in stored row order. Only notebooks
    // supplied native positions. On a reordered source, require that same
    // row order and verify every redirection by page ID below.
    const positionsSaved = doc.type === 'notebook' && doc.pages.every(p => p.nativeIndex)
    if (native && data.formatVersion === 2 && (positionsSaved || !sameOrder && doc.type !== 'notebook')) {
        const rows = data.cPages.pages.filter((p: { deleted?: { value: number } }) => p.deleted?.value !== 1)
        if (doc.pages.some((p, i) => p.id !== rows[i].id || positionsSaved && p.nativeIndex !== rows[i].idx.value))
            throw new Invalid(mismatch)
    } else if (!sameOrder) throw new Invalid(mismatch)
    if (doc.type === 'notebook') return { data, ids }
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 1)) throw new Invalid('Invalid page count')
    if (doc.type === 'pdf' && data.originalPageCount > 0 && data.originalPageCount !== count)
        throw new Invalid('Original PDF page count differs from the catalogue')
    type NativePage = { id: string; redir?: { value: number } }
    const positions = new Map<string, number>(data.cPages?.pages.map((p: NativePage) => [p.id, p.redir?.value ?? -1]))
    for (const [i, page] of doc.pages.entries()) {
        const position = data.formatVersion === 2 ? positions.get(page.id) : data.redirectionPageMap?.[i] ?? i
        if (position === undefined || count !== undefined && position >= count ||
            (!sameOrder || doc.pdfPageMapVerified || page.fileIndex !== undefined) && position !== (page.fileIndex ?? -1))
            throw new Invalid('PDF page map changed')
    }
    return { data, ids }
}

// Enrollment compares the actual v1/v2 catalogue and native clocks. Reuse
// these only for the exact saved PDF, never to supply a missing page or ink.
function trashCatalogue(db: Reader, user: string, doc: Entry, root: string, hash: string, count: number, parent: string) {
    const { id, pages } = doc
    const source = file(root, id + '.pdf'), path = file(root, id + '.content'), meta = file(root, id + '.metadata')
    if (!source || !path || !meta || digest(readFileSync(source)) !== hash) return
    const listing = JSON.parse(text.decode(readFileSync(meta)))
    if (listing.type !== 'DocumentType' || listing.visibleName !== doc.name ||
        listing.parent !== 'trash' && listing.deleted !== true) return
    const content = readFileSync(path)
    const { data } = check(doc, content, false, count, () => true)
    const annotated = (value: unknown) => value != null && (!Array.isArray(value) || value.length > 0)
    if (data.pageCount !== undefined && data.pageCount !== pages.length ||
        data.formatVersion === 2 && (data.cPages.pages.length !== pages.length || data.pages?.length) ||
        annotated(data.tags) || annotated(data.pageTags) || annotated(listing.tags)) return
    if (data.formatVersion === 2) {
        const rows = data.cPages.pages
        if (pages.some((p, i) => rows[i].id !== p.id ||
            (rows[i].template?.value || 'Blank') !== (p.template || 'Blank'))) return
    }
    for (const { id: page } of pages) {
        const ink = file(root, join(id, page + '.rm'))
        const head = db.readRecoveryPage(user, id, page, null, null)?.body
        if (head ? !ink || digest(readFileSync(ink)) !== head.nativeSha256 : ink) return
    }
    const layout = file(root, id + '.pagedata')
    const pageData = layout ? readFileSync(layout) : undefined
    if (pageData) {
        const rows = text.decode(pageData).split(/\r?\n/)
        if (rows.at(-1) === '') rows.pop()
        if (rows.length > pages.length || rows.some((line, i) => line && line !== (pages[i]!.template || 'Blank'))) return
    }
    listing.parent = parent
    if (listing.deleted === true) delete listing.deleted
    return { metadata: JSON.stringify(listing), content, pageData }
}

type TabletUpgrade = { archive?: string | undefined; pause?: string | undefined }

export async function* catalogue(db: Reader, user: string, snapshot: string, tablet?: string, browser = false, upgrade?: TabletUpgrade): AsyncGenerator<Item> {
    try { yield* inventory(db, user, snapshot, tablet, browser, upgrade) }
    catch (e) { throw e instanceof Invalid ? e : new Invalid('Unreadable backup catalogue') }
}

export function checkAccount(db: Reader, user: string) {
    if (!user || db.isAccountFenced(user)) throw new Invalid('Account closed')
    if (Object.keys(db.retentionStates(user)).length) throw new Invalid('Restore offline notebooks before switching libraries')
}

const incomplete = 'An excluded item is incomplete. Keep the backups and review Settings → Storage & sync on the old release before freezing again.'

// v1 could drop an excluded row or remember only its presence on a tablet.
// Every rule needs a real entry. Never silently promote an omitted child.
function selection(db: Reader, user: string, snapshot: string, docs: Entry[]) {
    const direct = new Set(db.getSyncExclusions(user))
    const held = db.catalogueExclusions(docs, new Set(direct))
    if (direct.size) {
        const known = new Map(docs.map(doc => [doc.id, doc.type]))
        if ([...direct].some(id => !known.has(id)) ||
            docs.some(({ parent }) => parent && parent !== 'trash' && known.get(parent) !== 'folder'))
            throw new Invalid(incomplete)
        const source = new Database(snapshot, { readonly: true })
        try {
            for (const { doc } of source.query<{ doc: string }, [string]>(
                'SELECT DISTINCT doc FROM device_excluded_present WHERE user_id=?').iterate(user)) {
                if (!held.has(doc)) throw new Invalid(incomplete)
            }
        } finally { source.close() }
    }
    const trashed = new Set(docs.filter(d => d.deleted || d.parent === 'trash').map(d => d.id))
    return { direct, held, trashed: db.catalogueExclusions(docs, trashed) }
}

// A later tablet enrollment may capture independent ink, but the frozen copy
// must also survive offline. Keep differences local, never choose a winner.
export function* tabletOriginals(db: Reader, user: string, snapshot: string, tablet: string) {
    const root = directory(tablet)
    const docs: Entry[] = JSON.parse(db.getDocuments(user)).documents
    const { held, trashed } = selection(db, user, snapshot, docs)
    if (trashed.size) console.error('Trash uses the saved relay copy. Keep the frozen tablet folder for any unsynced files in Trash.')
    for (const { id: doc, type, pages } of docs) {
        if (type === 'folder' || held.has(doc) || trashed.has(doc) || !uuid.test(doc)) continue
        // Retired pages are missing from the v1 active inventory. Preserve
        // native remnants locally, including photos with no remaining ink.
        // Never create an active page or publish a tablet-only file.
        const native = file(root, doc + '.content')
        if (native) {
            const content = JSON.parse(text.decode(readFileSync(native)))
            if (content.formatVersion === 2) for (const row of content.cPages?.pages ?? []) {
                if (row.deleted?.value !== 1) continue
                const page = row.id
                if (typeof page !== 'string' || !uuid.test(page)) throw new Invalid('Invalid retired page')
                const path = file(root, join(doc, page + '.rm'))
                if (path) yield { doc, page, file: page + '.rm', bytes: readFileSync(path) }
                const folder = join(root, doc, page)
                if (!lstatSync(folder, { throwIfNoEntry: false })) continue
                if (directory(folder) !== folder) throw new Invalid('Invalid retired page folder')
                for (const name of readdirSync(folder)) {
                    if (!valid_asset_filename(name)) continue
                    const bytes = tabletImage(root, doc, page, name)
                    if (!bytes) throw new Invalid('Missing retired image')
                    yield { doc, page, file: name, bytes }
                }
            }
        }
        for (const { id: page } of pages ?? []) {
            if (!uuid.test(page)) throw new Invalid('Invalid page')
            const path = file(root, join(doc, page + '.rm'))
            if (!path) continue
            const ink = readFileSync(path)
            const head = db.readRecoveryPage(user, doc, page, null, null)?.body
            if (head && digest(ink) !== head.nativeSha256)
                yield { doc, page, file: page + '.rm', bytes: ink }
            for (const name of recoveryPage(ink).images) {
                const bytes = tabletImage(root, doc, page, name)
                if (!bytes) continue
                const saved = db.getAsset(user, doc, page, name)
                if (!saved || digest(saved) !== digest(bytes)) yield { doc, page, file: name, bytes }
            }
        }
    }
}

async function* inventory(db: Reader, user: string, snapshot: string, tablet?: string, browser = false, upgrade?: TabletUpgrade): AsyncGenerator<Item> {
    if (browser && tablet) throw new Invalid('Unset WEFT_TABLET for browser-only recovery')
    checkAccount(db, user)
    const frozen = tablet && directory(tablet)
    const docs: Entry[] = JSON.parse(db.getDocuments(user)).documents
    const { direct, held, trashed } = selection(db, user, snapshot, docs)
    const opens = new Map(db.webOpens(user).map(row => [row.doc, row]))
    const resident = new Set(db.residentSources(user))
    if (upgrade) {
        if (!frozen || browser) throw new Invalid('A tablet upgrade requires a frozen tablet')
        const { archive, pause } = upgrade
        const selected = (id: string) => docs.filter(d => d.id === id && d.type === 'pdf' && !held.has(id))
        if (archive) {
            const [marker, extra] = selected(archive)
            if (!uuid.test(archive) || !marker || extra || !marker.deleted && marker.parent !== 'trash' ||
                marker.pages?.length !== 1 || marker.pages[0]?.name || marker.importedPdfSha256 ||
                marker.importedPdfPageCount || resident.has(archive) || direct.has(archive))
                throw new Invalid('Expected one deleted PDF marker with no source')
            console.error('Keeping one empty PDF marker in the local originals only. Keep the tablet Trash backup.')
        }
        if (pause) {
            const [doc, extra] = selected(pause)
            if (!uuid.test(pause) || !doc || extra || trashed.has(pause) ||
                ['', '.metadata', '.content', '.pdf', '.epub', '.pagedata'].some(ext =>
                    lstatSync(join(frozen, pause + ext), { throwIfNoEntry: false })))
                throw new Invalid('Expected a relay-only PDF missing from the tablet')
            direct.add(pause)
            console.error('One relay-only PDF is paused. Resume it in Settings after tablet setup.')
        }
    }
    // v1 synced a rendering of an EPUB. Reading the tablet original in
    // Trash could include edits the owner never elected to sync.
    if (!browser && docs.some(doc => trashed.has(doc.id) && !held.has(doc.id) &&
        (doc.type === 'epub' || doc.type === 'pdf' && !upgrade && (!doc.pdfPageMapVerified || !resident.has(doc.id)))))
        throw new Invalid('Restore the EPUBs and PDFs in Trash on the old tablet, sync them and make a new backup before importing.')
    if (!docs.some(doc => !trashed.has(doc.id)))
        throw new Invalid('Restore an item from Trash or create a folder on the old tablet, sync it and take a new backup before importing.')
    const files = resident.size ? directory(snapshot + '-files') : undefined
    let available: Set<string> | undefined
    for (const original of docs) {
        // V1's browser displayed the saved PDF rendering for both source types.
        // No EPUB bytes exist in this snapshot. Never label the PDF as an EPUB.
        const doc = browser && original.type === 'epub' ? { ...original, type: 'pdf' as const } : original
        const { id, type, pages = type === 'folder' ? [] : undefined, name, createdTime = doc.lastModified ?? 0 } = doc
        if (typeof id !== 'string' || !uuid.test(id) || !['folder', 'notebook', 'pdf', 'epub'].includes(type) ||
            !name || typeof name !== 'string' || !Array.isArray(pages) || pages.some(p => typeof p.id !== 'string' || !uuid.test(p.id)))
            throw new Invalid('Invalid document')
        if (id === upgrade?.archive) continue
        const savedPdf = type === 'pdf' && (browser || !!upgrade && (id === upgrade.pause || trashed.has(id) && !held.has(id)))
        if (savedPdf && upgrade && pages.some(p => p.fileIndex === undefined))
            throw new Invalid('A saved PDF requires an explicit source index on every sheet')
        const folder = type === 'folder', nativeType = folder ? 'CollectionType' : 'DocumentType'
        // Preserve earlier relay history, never a newer private tablet edit.
        const excluded = held.has(id)
        // V1 kept the last parent on a tombstone. The tablet used "trash"
        // instead. Retain the folder and restore only from the synced copy.
        const parent = doc.parent === 'trash' ? '' : doc.parent ?? ''
        const root = excluded || trashed.has(id) ? undefined : frozen
        const item = { document: id, ...(direct.has(id) && { excluded: true as const }),
            ...(doc.deleted || doc.parent === 'trash' ? { trashed_by: ['legacy'] } : {}) }
        const meta = file(root, id + '.metadata')
        let metadata = meta && text.decode(readFileSync(meta))
        const current = metadata === undefined ? undefined : JSON.parse(metadata)
        if (metadata !== undefined) {
            if (current.type !== nativeType || current.visibleName !== name || current.parent !== parent ||
                !!current.deleted !== !!doc.deleted) throw new Invalid('Tablet metadata differs from the snapshot')
        }
        const index = (page?: string) => pages.findIndex(p => p.id === page)
        // Like the v1 tablet, only advance the register on a strictly newer
        // web open. A retired page must not replace the current page pointer.
        const open = opens.get(id)
        const newer = open && Number.isSafeInteger(open.at) &&
            open.at > Math.max(doc.lastOpened ?? 0, Number(current?.lastOpened ?? 0)) ? open : undefined
        const webPage = index(newer?.page)
        const last = webPage >= 0 ? webPage : index(doc.lastOpenedPage)
        const opened = newer?.at ?? doc.lastOpened
        if (newer && current) {
            current.lastOpened = String(newer.at)
            if (webPage >= 0) current.lastOpenedPage = webPage
            metadata = JSON.stringify(current)
        }
        const fields = { visibleName: name, type: nativeType, parent,
            createdTime: String(createdTime), lastModified: String(doc.lastModified ?? createdTime),
            ...(opened !== undefined && { lastOpened: String(opened) }),
            ...(last >= 0 && { lastOpenedPage: last }) }
        if (folder) {
            if (pages.length) throw new Invalid('Invalid folder')
            yield { ...item, metadata: metadata ?? JSON.stringify(fields) }
            continue
        }

        const src = db.getFileRef(user, id)
        let pdf = type === 'notebook' ? undefined : file(root, id + '.pdf')
        const expected = doc.importedPdfSha256 ?? src?.etag
        if (resident.has(id)) {
            available ??= new Set(db.availableSources(user))
            if (!src || !available.has(id) || type === 'notebook' || src.mime !== 'application/pdf' ||
                dirname(realpathSync(src.path)) !== files || !lstatSync(src.path).isFile() ||
                src.size < 1 || lstatSync(src.path).size !== src.size || src.size > 128 << 20 ||
                !src.etag || doc.importedPdfSha256 && doc.importedPdfSha256 !== src.etag ||
                digest(readFileSync(src.path)) !== src.etag) throw new Invalid('Damaged source file')
            pdf ??= src.path
        }
        if (pdf && expected && pdf !== src?.path && digest(readFileSync(pdf)) !== expected)
            throw new Invalid('Tablet PDF differs from the snapshot')
        const source = type === 'epub' ? file(root, id + '.epub') : pdf
        if (type !== 'notebook' && !source) throw new Invalid(excluded ? incomplete : 'Original source required')
        const pdfPages = pdf ? (!savedPdf && doc.importedPdfSha256 && doc.importedPdfPageCount || await pageCount(pdf)) : undefined
        if (savedPdf) {
            // V1 selected the sheet by fileIndex alone. Missing means a note
            // with no background. Never substitute the row number.
            if (!pdfPages || doc.importedPdfPageCount !== undefined && doc.importedPdfPageCount !== pdfPages ||
                !pages.some(p => p.fileIndex !== undefined) ||
                pages.some(p => p.fileIndex === undefined
                    ? !!p.template && p.template !== 'Blank'
                    : !Number.isSafeInteger(p.fileIndex) || p.fileIndex < 0 || p.fileIndex >= pdfPages))
                throw new Invalid('Cannot reproduce the saved browser page map')
        }
        let restored: ReturnType<typeof trashCatalogue>
        if (upgrade && savedPdf && trashed.has(id) && frozen && src && pdfPages) {
            try { restored = trashCatalogue(db, user, doc, frozen, src.etag, pdfPages, parent) }
            catch { /* A private or incomplete tablet copy cannot replace the saved relay version. */ }
            if (!restored) console.error('A Trash PDF differs on the tablet. Its saved copy may not reattach when restored.')
        }
        const native = file(root, id + '.content')
        let content: Uint8Array
        if (restored) {
            content = restored.content
            metadata = restored.metadata
        } else if (native) {
            content = readFileSync(native)
        } else {
            if (type === 'epub' || type === 'pdf' && !savedPdf && !doc.pdfPageMapVerified) throw new Invalid(excluded ? incomplete : 'Original catalogue required')
            const [base, body] = JSON.parse(text.decode(new_catalogue(json({ ...doc, parent, createdTime, pdfPages }))))
            if (last >= 0) body.cPages.lastOpened.value = pages[last]!.id
            body.coverPageNumber = index(doc.coverPage)
            metadata ??= JSON.stringify({ ...base, ...fields })
            content = json(body)
        }
        const { data: catalogue, ids } = check(doc, content, !!native, pdfPages, () => !!(src || doc.importedPdfSha256 ||
            doc.importedPdfPageCount || doc.pdfPageMapVerified || file(root, id + '.pdf') || file(root, id + '.epub')))
        // Translate only positions taken from the old relay. Existing tablet
        // registers already use the native catalogue and remain untouched.
        if (last >= 0 && ids[last] !== pages[last]!.id && (!current || webPage >= 0)) {
            const slot = ids.indexOf(pages[last]!.id)
            metadata = JSON.stringify({ ...(current ?? fields), lastOpenedPage: slot })
        }
        // Without a native clock, metadata.lastOpenedPage carries the web open.
        if (native && webPage >= 0 && catalogue.cPages?.lastOpened) {
            catalogue.cPages.lastOpened.value = pages[webPage]!.id
            content = json(catalogue)
        }
        const layout = file(root, id + '.pagedata')
        const data = restored?.pageData ?? (layout && readFileSync(layout))
        function* saves(pages: Entry['pages']) {
            try {
                const names = pages.flatMap(p => p.name === undefined ? [] : [pageNameFile(p.id, p.name)])
                if (names.length) yield record(names)
                if (data) yield record([['pagedata', data]])
                for (const { id: page } of pages) {
                    const path = file(root, join(id, page + '.rm'))
                    const fallback = path ? readFileSync(path) : type === 'notebook' ? undefined : 'sparse'
                    yield* history(db, [user, id, page], fallback, name => tabletImage(root, id, page, name))
                }
            } catch (error) {
                if (excluded) throw new Invalid(incomplete)
                if (error instanceof Invalid) throw error
                throw new Invalid('Incomplete or damaged page history')
            }
        }
        yield { ...item, metadata: metadata ?? JSON.stringify(fields), book: {
            content, history: saves(pages), ...(source && { source }), ...(type === 'epub' && pdf && { rendered: pdf }),
        } }
    }
}
