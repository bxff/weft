// Duplicate the materialized Main pages, never the original's saves, private
// branches, retired pages, device metadata or unattached image files.
import { isPageOverlay, type OverlayDocument } from '../../packages/sync-engine/src/types'
import { document_pages, guest_assets, new_catalogue, valid_image, type EditSet } from '../target/revisions/weft_revisions.js'
import type { Stream } from './stream'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const encode = (data: unknown) => encoder.encode(JSON.stringify(data))
const mismatch = () => Object.assign(Error('Could not verify the pages and their backgrounds'), { status: 422 })
export const staleCopy = () => Object.assign(Error('Sync the document and try again'), { status: 409 })

export async function checkCopySelection(stream: Stream, tip: string) {
    if ((await stream.cache.pending()).length || stream.version() !== tip || stream.tag !== tip ||
        stream.disagreement || stream.log.held() || stream.log.pending().length) throw staleCopy()
}

type Sheet = { id: string; template?: { value?: string }; redir?: { value?: number } }
export type Catalogue = Record<string, unknown> & {
    fileType?: string
    formatVersion?: number
    originalPageCount?: number
    redirectionPageMap?: number[]
    cPages?: { pages: Sheet[]; original?: { value?: number }; lastOpened?: { value?: string } }
    pageTags?: { pageId: string }[]
}
const paperFields = ['orientation', 'customZoomOrientation', 'customZoomCenterX', 'customZoomCenterY',
    'customZoomPageWidth', 'customZoomPageHeight', 'customZoomScale', 'zoomMode']
const readingFields = ['fontName', 'textScale', 'textAlignment', 'lineHeight', 'margins']

async function catalogue(stream: Stream, tip: string) {
    await checkCopySelection(stream, tip)
    const raw = await stream.read(tip, 'content')
    if (!raw) throw mismatch()
    const ids = document_pages(raw)
    const content: Catalogue = JSON.parse(decoder.decode(raw))
    const kind = content.fileType || 'notebook'
    const pdf = stream.fingerprint(tip, 'pdf')
    const epub = stream.fingerprint(tip, 'epub')
    if (kind !== 'notebook' && kind !== 'pdf' && kind !== 'epub' || kind === 'notebook' && content.formatVersion !== 2 ||
        !!pdf !== (kind !== 'notebook') || !!epub !== (kind === 'epub')) throw mismatch()
    const { pages, pdfPages, names } = sheetLayout(content, ids, await stream.read(tip, 'pagedata'), !!pdf)
    return { pages, content, kind, pdf, epub, pdfPages, names }
}

// Archive imports and library copies both assign new page IDs. The order
// and PDF mapping still come from the original, including inserted sheets.
export function sheetLayout(content: Catalogue, ids: string[], sidecar: Uint8Array | undefined, pdf: boolean, sourceCount?: number) {
    const sheets = new Map((content.cPages?.pages ?? []).map(page => [page.id, page]))
    // Older tablets can also supply a positional list of paper names.
    // Only carry it forward when it describes the current live sheets.
    const names = sidecar && decoder.decode(sidecar).replace(/\r?\n$/, '').split(/\r?\n/)
    // A tablet may leave retired pages in .pagedata. Prefer the named
    // registers whenever every surviving sheet has a known background.
    const positional = names?.length === ids.length ? names : undefined
    const ambiguous = names && !positional && names.some(n => n && n !== 'Blank')
    const pages = ids.map((id, i) => {
        const sheet = sheets.get(id)
        const index = content.formatVersion === 2 ? sheet?.redir?.value ?? -1 : content.redirectionPageMap?.[i] ?? i
        if (ambiguous && !sheet?.template?.value && !(pdf && index >= 0)) throw mismatch()
        const template = sheet?.template?.value || positional?.[i] || 'Blank'
        if (typeof template !== 'string' || /[\r\n]/.test(template)) throw mismatch()
        return { id, template, ...pdf && index >= 0 && { fileIndex: index } }
    })
    const counts = [sourceCount, content.originalPageCount, content.cPages?.original?.value]
        .filter((n): n is number => n !== undefined && n > 0)
    // A redirected sheet may be the only surviving annotation on a much
    // longer PDF. Don't infer the file length from the highest visible index.
    const pdfPages = pdf ? counts[0] ?? (pages.every((p, i) => p.fileIndex === i) ? pages.length : 0) : undefined
    if (pdfPages !== undefined && (!Number.isSafeInteger(pdfPages) || pdfPages < 1 || counts.some(n => n !== pdfPages) ||
        pages.some(p => p.fileIndex !== undefined && p.fileIndex >= pdfPages))) throw mismatch()
    return { pages, pdfPages, names }
}

export function copySettings(content: Catalogue, copy: Catalogue, ids: Map<string, string>,
    metadata: { lastOpenedPage: number }, legacyIndex?: number) {
    for (const field of [...paperFields, ...readingFields, 'tags']) {
        if (Object.hasOwn(content, field)) copy[field] = content[field]
    }
    if (Array.isArray(content.pageTags)) copy.pageTags = content.pageTags.flatMap(tag =>
        ids.has(tag?.pageId) ? [{ ...tag, pageId: ids.get(tag.pageId)! }] : [])
    copy.coverPageNumber = content.coverPageNumber ?? -1
    const pages = [...ids.keys()]
    const index = content.formatVersion === 2 ? pages.indexOf(content.cPages?.lastOpened?.value ?? '') : legacyIndex
    if (index !== undefined && Number.isSafeInteger(index) && pages[index] && copy.cPages?.lastOpened) {
        metadata.lastOpenedPage = index
        copy.cPages.lastOpened.value = ids.get(pages[index])!
    }
}

function overlay(data: Uint8Array | undefined): OverlayDocument {
    if (!data) return { shapes: [] }
    const value: unknown = JSON.parse(decoder.decode(data))
    if (!isPageOverlay(value)) throw mismatch()
    return value
}

function assets(ink: Uint8Array) {
    try { return [...new Set(guest_assets(ink))].sort() }
    catch { throw mismatch() }
}

// A stable pair is [destination page, original page]. Renames, page reorders
// and moves between folders on either side don't change this correspondence.
type Pairs = [string, string][]

export async function copyPages(stream: Stream, tip: string, changes: EditSet, name: string, parent: string) {
    const { pages, content, kind, pdf, pdfPages, names } = await catalogue(stream, tip)
    const metadataBytes = await stream.read(tip, 'metadata')
    const listing = metadataBytes && JSON.parse(decoder.decode(metadataBytes))
    if (listing?.type !== 'DocumentType' || listing.deleted || listing.parent !== parent) throw staleCopy()
    const pairs: Pairs = pages.map(({ id }) => [crypto.randomUUID(), id])
    const ids = new Map(pairs.map(([to, from]) => [from, to]))
    const [metadata, copy] = JSON.parse(decoder.decode(new_catalogue(encode({
        name, parent, createdTime: Date.now(), pdfPages,
        pages: pages.map(page => ({ ...page, id: ids.get(page.id) })),
    }))))
    if (kind === 'epub') copy.fileType = 'epub'
    copySettings(content, copy, ids, metadata, listing.lastOpenedPage)
    changes.put('metadata', undefined, encode(metadata))
    changes.put('content', undefined, encode(copy))
    if (names) changes.put('pagedata', undefined, encoder.encode(pages.map(p => p.template + '\n').join('')))
    // Handwriting is measured against the saved paper. Never repaginate
    // the original book, even if the same fonts are available here.
    for (const file of kind === 'epub' ? ['epub', 'pdf'] : pdf ? ['pdf'] : []) {
        const bytes = await stream.read(tip, file)
        if (!bytes?.length) throw mismatch()
        changes.put(file, undefined, bytes)
    }
    for (const [to, from] of pairs) {
        const label = await stream.read(tip, 'page-' + from + '/name')
        if (label) changes.put('page-' + to + '/name', undefined, label)
        const ink = await stream.read(tip, from + '/ink')
        const { shapes } = overlay(await stream.read(tip, from + '/overlay'))
        const live = shapes.filter(s => s.state === 'live')
        if (!ink) {
            if (!pdf || live.length) throw mismatch()
            continue
        }
        changes.put(to + '/ink', undefined, ink)
        if (live.length) changes.put(to + '/overlay', undefined, encode({ shapes: live }))
        for (const file of assets(ink)) {
            const image = await stream.read(tip, from + '/' + file)
            if (!image || !valid_image(file, image)) throw mismatch()
            changes.put(to + '/' + file, undefined, image)
        }
    }
    return { metadata: JSON.stringify(metadata), kind, pairs }
}

// Only the original selected by the owner may supply shapes. Reordered page
// IDs and file-local author slots are allowed, ambiguous matches are not.
async function scan(stream: Stream, tip: string) {
    const { pages, pdf, epub, pdfPages, content, names } = await catalogue(stream, tip)
    const fields = epub ? [...paperFields, ...readingFields] : paperFields
    const paper = JSON.stringify([pdf, epub, pdfPages, ...fields.map(key => content[key])])
    const files = new Map<string, { id: string; data: Uint8Array | undefined }>()
    let size = 0
    for (const [index, { id, template, fileIndex }] of pages.entries()) {
        const ink = await stream.read(tip, id + '/ink')
        const data = await stream.read(tip, id + '/overlay')
        size += (ink?.length ?? 0) + (data?.length ?? 0)
        if (size > 128 << 20) throw Object.assign(Error('Too large to compare'), { status: 413 })
        const hash = ink && stream.log.page_identity(ink)
        if (!hash && (ink || !pdf || data)) throw mismatch()
        const images = ink && assets(ink).map(name => {
            const digest = stream.fingerprint(tip, id + '/' + name)
            if (!digest) throw mismatch()
            return [name, digest]
        })
        const key = JSON.stringify([hash, fileIndex, template, names?.[index] || 'Blank', images])
        if (files.has(key)) throw mismatch()
        files.set(key, { id, data })
    }
    return { files, paper }
}

export async function matchPages(original: Stream, source: string, copy: Stream, target: string) {
    if (copy.fingerprint(target, 'origin/point')) throw mismatch()
    const from = await scan(original, source), to = await scan(copy, target)
    if (from.paper !== to.paper || from.files.size !== to.files.size) throw mismatch()
    const pairs: Pairs = []
    const edits: [string, Uint8Array | undefined, Uint8Array][] = []
    let shapes = 0
    for (const [hash, { id, data }] of to.files) {
        const page = from.files.get(hash)
        const current = overlay(data)
        if (!page || current.shapes.length || current.tombstones) throw mismatch()
        pairs.push([id, page.id])
        const live = overlay(page.data).shapes.filter(s => s.state === 'live')
        if (!live.length) continue
        // Empty sheets alone cannot establish a link to private objects.
        if (!live.some(s => s.rendered.some(part => part.items.length))) throw mismatch()
        shapes += live.length
        edits.push([id + '/overlay', data, encode({ shapes: live })])
    }
    if (!shapes) throw mismatch()
    return { pairs, edits, match: { source, target, shapes, pages: pairs.length } }
}

// origin/point is already a private (never tablet-materialized) journal
// field. A notebook key on its own must not reveal the source inventory.
export function sealOrigin(root: Stream, destination: string, source: string, pin: string, pairs: Pairs, request: string) {
    return root.log.seal_local('duplicate/' + destination, encode({ source, pin, pairs, request }))
}

export async function originalPage(root: Stream, copy: Stream, tip: string, page: string) {
    const raw = await copy.read(tip, 'origin/point')
    if (!raw) return
    try {
        const plain = root.log.open_local('duplicate/' + copy.scope, raw)
        const { source, pin, pairs, request }: { source: string; pin: string; pairs: Pairs; request: string } =
            JSON.parse(decoder.decode(plain))
        const pair = pairs.find(([id]) => id === page)
        // A tablet can retire a sheet and re-use its UUID. The new sheet
        // has no claim on the earlier one's private history.
        const start = pair && copy.log.requested(request)
        if (pair && start && copy.log.can_merge_page(start, page)) return { source, pin, page: pair[1] }
    } catch { /* An older migrated notebook uses this slot for its import record. */ }
}
