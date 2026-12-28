// A tablet export has no Weft keys. Recreate its live catalogue under a
// fresh document ID and carry over the ink, including native image IDs.
import { HEADER_V6, RmDocument, buildTree, convertLegacyPage, readBlocks, type Group } from '../../packages/rm-format/src/index'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { parseTextPage } from '../../packages/sync-engine/src/page-text'
import { document_pages, guest_assets, import_retired_erases, new_catalogue, prepare_ink_import, tablet_text_compatible, valid_asset_filename, valid_image } from '../target/revisions/weft_revisions.js'
import { copySettings, sheetLayout, type Catalogue } from './duplicate'

type Archive = {
    names: Set<string>
    read: (name: string, limit: number) => Promise<Uint8Array>
    pdfSheets: (pdf: Uint8Array) => Promise<{ width: number; height: number }[] | undefined>
}
export type BookSource = { type: 'epub'; pdf: Uint8Array; count: number } | (
    | { type: 'rmdoc'; archive: Archive }
    | { type: 'photo'; extension: 'jpg' | 'png' }
) & { imageSize: (image: Uint8Array) => Promise<{ width: number; height: number }> }
export type BookImport = {
    kind: 'notebook' | 'pdf' | 'epub'
    metadata: string
    files: Map<string, Uint8Array | Blob>
}
export class BookImportError extends Error {
    override name = 'BookImportError'
}

const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const encode = (value: unknown) => utf8.encode(JSON.stringify(value))
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const invalid = () => new BookImportError('Choose a complete .rmdoc export of one document.')

export function inspectInk(bytes: Uint8Array, kind: 'loose' | 'note' | 'paper', page = 1) {
    let blocks = [...readBlocks(bytes, { strictFraming: true })]
    if (blocks.some(b => b.type === 'raw' && b.blockType === 5)) {
        // This new document can drop a proven chain of impossible erase
        // IDs. Keep the original export and every valid erasure untouched.
        const repaired = import_retired_erases(bytes)
        if (repaired) {
            bytes = repaired
            blocks = [...readBlocks(bytes, { strictFraming: true })]
        }
    }
    // Check the exact first replay before creating the new notebook. An
    // independently verified group may need a fresh ID in this copy.
    let mapped
    try {
        mapped = prepare_ink_import(bytes)
    } catch (error) {
        if (kind === 'loose' && error === 'This page needs an earlier edit or an updated reader')
            throw new BookImportError('This page needs an earlier edit or a newer version of Weft. Keep the original file.')
        throw error
    }
    if (mapped) {
        bytes = mapped
        blocks = [...readBlocks(bytes, { strictFraming: true })]
    }
    if (!blocks.some(b => b.type === 'treeNode' || b.type === 'rootText') ||
        blocks.some(b => b.type === 'raw' || kind !== 'paper' && b.type === 'sceneGlyphItem' && b.glyph ||
            kind === 'loose' && (b.type === 'sceneImageInfo' && b.images.length || b.type === 'sceneImageItem' && !b.deletedLength)))
        throw Error('Unsupported ink')
    // A legal v6 string can still split a UTF-8 character at xochitl's
    // text-buffer boundary. Use the same check as companion delivery.
    if (!tablet_text_compatible(bytes))
        throw new BookImportError('The tablet can’t safely reopen the text on page ' + page + '.')
    const visited = new Set<Group>()
    const visit = (group: Group, depth: number) => {
        if (depth > 128 || visited.has(group)) throw Error('Invalid layer')
        visited.add(group)
        for (const [, child] of group.children.entries()) if (child.kind === 'group') visit(child, depth + 1)
    }
    visit(buildTree(blocks).root, 0)
    parseTextPage(bytes)
    return bytes
}

function filesFor(document: string, metadata: unknown, content: unknown) {
    return new Map<string, Uint8Array | Blob>([
        ['document', utf8.encode(document)], ['metadata', encode(metadata)], ['content', encode(content)],
    ])
}

async function photo(file: Blob, name: string, parent: string, document: string, source: Extract<BookSource, { type: 'photo' }>): Promise<BookImport> {
    const page = crypto.randomUUID()
    const [metadata, content] = JSON.parse(decoder.decode(new_catalogue(encode({
        name, parent, createdTime: Date.now(), pages: [{ id: page }],
    }))))
    const files = filesFor(document, metadata, content)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const assetUuid = crypto.randomUUID()
    const filename = assetUuid + '.' + source.extension
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!valid_image(filename, bytes)) throw new BookImportError('Choose a JPEG or PNG up to 20 MiB.')
    const { width, height } = await source.imageSize(bytes)
    const scale = Math.min(1, 900 / Math.max(width, height))
    const x = width * scale / 2, y = height * scale / 2
    applyOps(doc, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename,
        vertices: [-x, 936 - y, 0, 0, x, 936 - y, 1, 0, x, 936 + y, 1, 1, -x, 936 + y, 0, 1],
    }], { authorUuid })
    const ink = doc.serialize()
    if (guest_assets(ink)[0] !== filename) throw invalid()
    files.set(page + '/ink', ink)
    files.set(page + '/' + filename, bytes)
    return { kind: 'notebook', metadata: JSON.stringify(metadata), files }
}

function checkMembers(names: Set<string>, root: string, pages: Set<string>, live: Set<string>) {
    for (const path of names) {
        if (path.startsWith('__MACOSX/') || path.split('/').at(-1) === '.DS_Store') continue
        if (path.startsWith(root + '.thumbnails/') || path.startsWith(root + '.') &&
            ['metadata', 'content', 'pagedata', 'pdf', 'epub', 'epubindex', 'local', 'dirty', 'lock'].includes(path.slice(root.length + 1))) continue
        const [doc, page, asset, extra] = path.split('/')
        // Some USB exports include earlier copies of a page. Never use
        // those bytes as a replacement for a missing or damaged live page.
        if (doc === root && page && asset === undefined) {
            const backup = /^([\da-fA-F-]+)\.rm\.(?:clean|bak-crosshatch)$/.exec(page)
            if (backup && live.has(backup[1]!) && names.has(root + '/' + backup[1] + '.rm')) continue
        }
        if (doc === root && page && !extra && (asset ? pages.has(page) && valid_asset_filename(asset)
            : page.endsWith('.rm') && pages.has(page.slice(0, -3)))) continue
        throw new BookImportError('This export contains files Weft can’t import. Export it again from the tablet.')
    }
}

async function archive(name: string, parent: string, document: string, source: Extract<BookSource, { type: 'rmdoc' }>, signal: AbortSignal): Promise<BookImport> {
    const { names, read, pdfSheets } = source.archive
    const roots = [...names].filter(n => n.endsWith('.metadata') && !n.includes('/'))
    const root = roots[0]?.slice(0, -'.metadata'.length)
    if (roots.length !== 1 || !root || !uuid.test(root)) throw invalid()
    const meta = JSON.parse(decoder.decode(await read(root + '.metadata', 16 << 20)))
    if (meta?.type !== 'DocumentType' || meta.deleted) throw invalid()
    const raw = await read(root + '.content', 16 << 20)
    const ids = document_pages(raw)
    const original: Catalogue = JSON.parse(decoder.decode(raw))
    const kind = original.fileType || 'notebook'
    const paper = kind === 'pdf' || kind === 'epub'
    if (!paper && kind !== 'notebook') throw invalid()
    const live = new Set(ids)
    checkMembers(names, root, original.cPages ? new Set(original.cPages.pages.map(p => p.id)) : live, live)
    if (names.has(root + '.pdf') !== paper || names.has(root + '.epub') !== (kind === 'epub'))
        throw new BookImportError('The original book or its page backgrounds are missing. Export it again with the source file.')
    const pdf = paper ? await read(root + '.pdf', 128 << 20) : undefined
    const dimensions = pdf && await pdfSheets(pdf)
    if (pdf && !dimensions?.length) throw new BookImportError('This export needs a readable PDF with up to 650 pages.')
    const sidecar = names.has(root + '.pagedata') ? await read(root + '.pagedata', 16 << 20) : undefined
    const { pages, pdfPages } = sheetLayout(original, ids, sidecar, paper, dimensions?.length)
    const keys = new Map(ids.map(id => [id, crypto.randomUUID()]))
    const [metadata, content] = JSON.parse(decoder.decode(new_catalogue(encode({
        name, parent, createdTime: Date.now(), pdfPages,
        pages: pages.map(page => ({ ...page, id: keys.get(page.id) })),
    }))))
    copySettings(original, content, keys, metadata, meta.lastOpenedPage)
    content.fileType = kind
    const files = filesFor(document, metadata, content)
    if (sidecar) files.set('pagedata', utf8.encode(pages.map(p => p.template + '\n').join('')))
    if (pdf) files.set('pdf', pdf)
    if (kind === 'epub') {
        const epub = await read(root + '.epub', 128 << 20)
        if (!epub.length) throw invalid()
        files.set('epub', epub)
    }
    const legacy = { authorUuid: crypto.randomUUID(), landscape: content.orientation === 'landscape' }
    for (const [index, page] of pages.entries()) {
        const old = page.id, id = keys.get(old)!
        signal.throwIfAborted()
        const path = root + '/' + old
        if (!names.has(path + '.rm')) {
            if (paper) continue // Printed sheets need no ink until annotated.
            throw new BookImportError('Page ' + (index + 1) + ' is missing. Export the complete notebook from your tablet again.')
        }
        const bytes = await read(path + '.rm', 32 << 20)
        let assets: string[]
        try {
            // Legacy coordinates are in screen units. Use the sheet the
            // annotation belongs to, after crop and rotation, not page one.
            const size = page.fileIndex === undefined ? undefined : dimensions?.[page.fileIndex]
            const native = HEADER_V6.every((v, i) => bytes[i] === v) ? bytes : convertLegacyPage(bytes, { ...legacy, ...size })
            const ink = inspectInk(native, size ? 'paper' : 'note', index + 1)
            assets = guest_assets(ink)
            files.set(id + '/ink', ink)
        } catch (error) {
            if (error instanceof BookImportError) throw error
            throw new BookImportError('Weft can’t read the ink on page ' + (index + 1) + '.')
        }
        for (const filename of new Set(assets)) {
            if (!valid_asset_filename(filename) || !names.has(path + '/' + filename))
                throw new BookImportError('A photo is missing from the export.')
            const image = await read(path + '/' + filename, 20 << 20)
            if (!valid_image(filename, image)) throw new BookImportError('A photo in this export is unreadable.')
            await source.imageSize(image)
            files.set(id + '/' + filename, image)
        }
    }
    return { kind, metadata: JSON.stringify(metadata), files }
}

// The EPUB is the downloadable original. The layout is made once so
// another browser can't move an existing mark by choosing different fonts.
function ebook(file: Blob, name: string, parent: string, document: string,
    source: Extract<BookSource, { type: 'epub' }>): BookImport {
    const { pdf, count } = source
    if (!file.size || file.size > 128 << 20 || !Number.isSafeInteger(count) || count < 1 || count > 650 ||
        pdf.length > 128 << 20 || decoder.decode(pdf.subarray(0, 5)) !== '%PDF-')
        throw new BookImportError('Choose an EPUB up to 128 MiB that fits in 650 pages.')
    const [metadata, content] = JSON.parse(decoder.decode(new_catalogue(encode({
        name, parent, createdTime: Date.now(), pdfPages: count,
        pages: Array.from({ length: count }, (_, fileIndex) => ({ id: crypto.randomUUID(), fileIndex })),
    }))))
    content.fileType = 'epub'
    const files = filesFor(document, metadata, content)
    files.set('epub', file)
    files.set('pdf', pdf)
    return { kind: 'epub', metadata: JSON.stringify(metadata), files }
}

export async function importBook(file: Blob, name: string, parent: string, document: string, source: BookSource, signal: AbortSignal) {
    signal.throwIfAborted()
    if (source.type === 'epub') return ebook(file, name, parent, document, source)
    try {
        if (source.type === 'photo') {
            if (!file.size || file.size > 20 << 20) throw new BookImportError('Choose a JPEG or PNG up to 20 MiB.')
            return await photo(file, name, parent, document, source)
        }
        if (!file.size || file.size > 128 << 20) throw invalid()
        return await archive(name, parent, document, source, signal)
    } catch (error) {
        signal.throwIfAborted()
        if (error instanceof BookImportError) throw error
        throw source.type === 'photo' ? new BookImportError('Choose a readable JPEG or PNG.') : invalid()
    }
}
