import { document_pages, guest_assets, guest_ink, new_catalogue, valid_asset_filename, valid_image } from '../target/revisions/weft_revisions.js'
import { isPageOverlay } from '../../packages/sync-engine/src/types'
import type { Frozen, ShareSelection } from './branches'
import type { Stream } from './stream'

const decoder = new TextDecoder('utf-8', { fatal: true })
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const decode = (value: Uint8Array) => JSON.parse(decoder.decode(value))
const read = (source: Frozen, key: string) => source.stream.read(source.version, key)
const files = (source: Frozen) => source.stream.keys(source.version)
const hash = (source: Frozen, key: string) => source.stream.fingerprint(source.version, key)
type Snapshot = Map<string, Uint8Array>
type Sheet = { id: string; template?: { value: unknown }; redir?: { value: number } }

function reject(reason: 'source' | 'ink' | 'edit' | 'image' | 'shape' | 'catalogue' | 'recovered' | 'embed' | 'opacity'): never {
    throw Object.assign(Error('Cannot share this notebook'), { sharing: reason })
}

async function pdfBackground(output: Snapshot, source: Frozen, indexes: number[], counts: unknown[]) {
    const used = new Set(indexes.filter(i => i >= 0))
    if (!used.size || used.size > 650 || Math.max(...used) !== used.size - 1 ||
        counts.some(count => count != null && count !== -1 && count !== used.size)) reject('source')
    const bytes = await read(source, 'pdf')
    if (!bytes) reject('source')
    const lifetime = new AbortController()
    try {
        const { inspectPdf } = await import('../../apps/web/src/lib/pdf-render')
        // PDF.js transfers its buffer to the worker. Preserve the copy that
        // was read under this exact version and never fetch an external URL.
        const inspected = await inspectPdf(async () => bytes.slice(), lifetime.signal, true)
        if (!inspected || inspected.count !== used.size || inspected.pdf.isPureXfa) reject('source')
        const { pdf } = inspected
        const [attachments, scripts, layers] = await Promise.all([
            pdf.getAttachments(), pdf.hasJSActions(), pdf.getOptionalContentConfig(),
        ])
        if (scripts || attachments && Object.keys(attachments).length || Array.from(layers).length) reject('source')
    } catch { reject('source') }
    finally { lifetime.abort() }
    output.set('pdf', bytes)
    return used.size
}

type ReadTemplates = () => Promise<Uint8Array | undefined>

async function templates(output: Snapshot, names: Set<string>, filesByName?: Record<string, unknown>) {
    const selected = new Map<string, string>()
    if (!filesByName) return selected
    const { templateImage } = await import('../../apps/web/src/lib/branches/template-image')
    const sheets: Record<string, string[]> = {}
    let total = 0
    for (const name of names) {
        if (!Object.hasOwn(filesByName, name)) continue
        const image = await templateImage(filesByName[name])
        if (!image || total + image[2].length + 64 > 4 << 20) continue
        // Neither the device that published this stock template nor a
        // custom filename belongs in the audience's document.
        const alias = 'Paper ' + (selected.size + 1)
        selected.set(name, alias)
        sheets[alias] = image
        total += image[2].length + 64
    }
    if (selected.size) output.set('templates', encode(sheets))
    return selected
}

async function catalogue(source: Frozen, output: Snapshot, inspect = false, audience?: Frozen, load?: ReadTemplates,
    focus?: ShareSelection) {
    const bytes = await read(source, 'content')
    if (!bytes) reject('catalogue')
    const all = document_pages(bytes)
    if (focus && (all.length !== focus.total || all[focus.number - 1] !== focus.id)) reject('catalogue')
    const ids = focus?.only ? [focus.id] : all
    const content = decode(bytes)
    // An EPUB is a private source. Only its verified paper can be
    // published, with a PDF catalogue and no reference to the archive.
    const book = content.fileType === 'epub'
    const pdf = content.fileType === 'pdf' || book
    if (pdf && focus?.print) reject('embed')
    if (book && inspect) reject('source')
    if (pdf && !focus?.only && book !== !!hash(source, 'epub')) reject('source')
    if (!pdf && (content.fileType && content.fileType !== 'notebook' || content.formatVersion !== 2 ||
        files(source).some(name => name === 'epub' || name === 'pdf'))) reject('source')
    const sheets = new Map<string, Sheet>((content.cPages?.pages ?? []).map((p: Sheet) => [p.id, p]))
    const indexes = ids.map((id, i) => {
        const ordinal = focus?.only ? focus.number - 1 : i
        return sheets.get(id)?.redir?.value ??
            (content.formatVersion === 2 ? -1 : content.redirectionPageMap?.[ordinal] ?? ordinal)
    })
    let pdfPages: number | undefined
    if (pdf && focus?.only) {
        // An inserted notes sheet has no source PDF page at all.
        const index = indexes[0]!
        if (!Number.isSafeInteger(index) || index < -1) reject('source')
        if (index >= 0) {
            const file = await read(source, 'pdf')
            if (!file) reject('source')
            try {
                const { printPdfPage } = await import('../../apps/web/src/lib/pdf-render')
                output.set('pdf', await printPdfPage(file, index, source.stream.signal))
            } catch { reject('source') }
            indexes[0] = 0
            pdfPages = 1
        }
    } else if (pdf) {
        pdfPages = await pdfBackground(output, source, indexes,
            [content.originalPageCount, content.cPages?.original?.value])
    }
    if (inspect) return { ids, sparse: pdf }
    // A PDF never draws a notebook template, even if an old catalogue
    // still names one. Only look up sheets the owner sees on live pages.
    const names = ids.map(id => {
        const name = !pdf && sheets.get(id)?.template?.value
        return typeof name === 'string' && name ? name : 'Blank'
    })
    const wanted = new Set(names.filter(name => name !== 'Blank'))
    const filesByName = wanted.size ? await load?.() : undefined
    const available = filesByName && filesByName.length <= 4 << 20 ? decode(filesByName) : undefined
    if (focus?.print) {
        // Only the local printer sees this file. Repeating templates need
        // the measured page geometry before they can be rasterized.
        const name = names[0]!
        if (name === 'Blank') return { ids, sparse: false }
        const template = available && Object.hasOwn(available, name) && available[name]
        if (!Array.isArray(template)) reject('embed')
        return { ids, sparse: false, template }
    }
    const paper = await templates(output, wanted, available)
    const pages = ids.map((id, i) => ({
        id, fileIndex: pdf && indexes[i]! >= 0 ? indexes[i] : undefined,
        template: paper.get(names[i]!) ?? 'Blank',
    }))
    const orientation = content.orientation === 'landscape' ? 'landscape' : 'portrait'
    const [, visible] = decode(new_catalogue(encode({ name: 'Shared', parent: '', createdTime: 0, pages, pdfPages, orientation })))
    if (audience) {
        // new_catalogue ordinarily uses the first page as an initial author.
        // The audience needs a stable, independent author even after that
        // page is moved or removed. No private registry enters this file.
        const previous = await read(audience, 'content')
        visible.cPages.uuids[0].first = previous ? decode(previous).cPages.uuids[0].first : crypto.randomUUID()
    }
    for (const key of ['customZoomCenterX', 'customZoomCenterY', 'customZoomPageWidth', 'customZoomPageHeight', 'customZoomScale']) {
        if (pdf && Number.isFinite(content[key])) visible[key] = content[key]
    }
    if (focus?.only && !pdfPages) visible.orientation = orientation
    output.set('content', encode(visible))
    return { ids, sparse: pdf }
}

async function image(source: Frozen, page: string, name: string) {
    if (!valid_asset_filename(name)) reject('image')
    const bytes = await read(source, page + '/' + name)
    if (!bytes || !valid_image(name, bytes)) reject('image')
    if (typeof createImageBitmap !== 'undefined') {
        try {
            const bitmap = await createImageBitmap(new Blob([bytes.slice()]))
            bitmap.close()
        } catch { reject('image') }
    }
    return bytes
}

async function page(source: Frozen, id: string, output?: Snapshot, sparse = false, privateMerge = false,
    preview: boolean | 'embed' = false) {
    const raw = await read(source, id + '/ink')
    let ink: Uint8Array | undefined
    let recovered = false
    if (raw?.length) {
        try { ink = guest_ink(raw) }
        catch {
            // Fresh IDs are only safe on a frozen view. Editors and guest
            // validation must still address the original native placements.
            if (!preview || !output) reject('ink')
            try { ink = source.stream.log.preview_ink(source.version, id + '/ink') }
            catch { reject('ink') }
            recovered = true
        }
    } else if (raw || !sparse) reject('ink')
    if (ink) output?.set(id + '/ink', ink)
    const assets = new Set(ink ? guest_assets(ink) : [])
    const overlay = await read(source, id + '/overlay')
    if (overlay) {
        let translucent = false
        try {
            if (overlay.length > 16 << 20) reject('shape')
            const value: unknown = decode(overlay)
            if (!isPageOverlay(value)) reject('shape')
            // Private tombstones and detached browser objects are history.
            // Their remaining visible strokes already live in the .rm.
            const view = output || privateMerge ? { shapes: value.shapes.filter(shape => shape.state === 'live') } : value
            if (recovered && view.shapes.length) reject('recovered')
            if (view.shapes.length || !output) {
                const { safeOverlay } = await import('../../apps/web/src/lib/branches/shape-guard')
                if (!ink || !safeOverlay(view, ink)) reject('shape')
                // Shape and group opacity lives in the browser overlay. The
                // native ink alone could make an invisible label readable.
                translucent = preview === 'embed' && view.shapes.some(s => s.opacity !== undefined && s.opacity !== 1)
                output?.set(id + '/overlay', encode(view))
            }
        } catch { reject(recovered ? 'recovered' : 'shape') }
        if (translucent) reject('opacity')
    }
    return assets
}

/** Construct only a new visible notebook, never a filtered private history.
 * Read every resource from the same immutable source. */
export async function publicState(source: Frozen, audience?: Frozen, load?: ReadTemplates, preview = false,
    focus?: ShareSelection): Promise<Snapshot> {
    if (focus?.only && !preview || focus?.print && !focus.only) reject('source')
    if (audience && (!audience.stream.connection.shared || audience.stream.connection.guest)) reject('source')
    const output: Snapshot = new Map()
    const { ids, sparse, template } = await catalogue(source, output, false, audience, load, focus)
    for (const id of ids) {
        const assets = await page(source, id, output, sparse, false, focus?.print ? 'embed' : preview)
        if (sparse && !output.has('pdf') && !output.has(id + '/ink')) {
            // A PDF can omit its blank ink file. Its standalone notebook cannot.
            const { RmDocument } = await import('../../packages/rm-format/src/index')
            output.set(id + '/ink', RmDocument.empty(id).serialize())
        }
        for (const name of assets) output.set(id + '/' + name, await image(source, id, name))
        // Retain only tombstones the audience has already seen. A guest's
        // undo may restore one of those IDs after an owner round trip. The
        // owner's private deletion history stays outside the publication.
        const key = id + '/overlay'
        const before = audience && await read(audience, key)
        if (before) {
            const previous: unknown = decode(before)
            if (!isPageOverlay(previous)) reject('shape')
            if (previous.tombstones && Object.keys(previous.tombstones).length) {
                const visible = output.get(key)
                output.set(key, encode({ shapes: visible ? decode(visible).shapes : [], tombstones: previous.tombstones }))
            }
        }
    }
    if (!focus?.print) return output
    // The normal projection can include original photos (including EXIF),
    // actor IDs and editable shapes. Keep it local. The fresh share receives
    // only the painted pixels and a new, anonymous one-sheet catalogue.
    const ink = output.get(focus.id + '/ink')
    if (!ink) reject('ink')
    try {
        const pdf = await focus.print(ink, async name => output.get(focus.id + '/' + name), source.stream.signal, template)
        const [, sheet] = decode(new_catalogue(encode({ name: 'Shared', parent: '', createdTime: 0,
            pages: [{ id: crypto.randomUUID(), fileIndex: 0 }], pdfPages: 1, orientation: 'portrait' })))
        return new Map([['content', encode({ ...sheet, weftEmbed: 1 })], ['pdf', pdf]])
    } catch { reject('embed') }
}

type Verified = {
    source: Frozen
    pages: Map<string, Set<string>>
}
const verified = new WeakMap<Stream, Verified>()

/** Check the current materialization before a public reader mounts it.
 * Two editors can see one another's saves before the owner is online.
 * Reuse validation for identical content only, including linked images. */
export async function validateSharedView(stream: Stream, version: string) {
    const previous = verified.get(stream)
    if (previous?.source.version === version) return
    const source: Frozen = { stream, version, pin: stream.pin(version), tag: stream.tag }
    const keys = new Set(files(source))
    const known = previous && new Set(files(previous.source))
    const unchanged = (key: string) => {
        if (!previous || !known) return false
        if (!keys.has(key)) return !known.has(key)
        const before = known.has(key) && hash(previous.source, key)
        return !!before && before === hash(source, key)
    }
    const ids = previous && unchanged('content') && unchanged('pdf') ? [...previous.pages.keys()]
        : (await catalogue(source, new Map(), true)).ids
    const content = await read(source, 'content')
    if (!content) reject('catalogue')
    const pdf = decode(content).fileType === 'pdf'
    if (keys.has('pdf') !== pdf) reject('source')
    if (keys.has('templates') && !unchanged('templates')) {
        const bytes = await read(source, 'templates')
        if (!bytes || bytes.length > 4 << 20) reject('source')
        const { validTemplateImage } = await import('../../apps/web/src/lib/branches/template-image')
        for (const [name, value] of Object.entries(decode(bytes))) {
            if (!/^Paper [1-9]\d*$/.test(name) || !Array.isArray(value) || value.length !== 3 ||
                value[0] !== '' || !await validTemplateImage(value[1], value[2])) reject('source')
        }
    }
    const pages = new Map<string, Set<string>>()
    for (const id of ids) {
        const prior = previous?.pages.get(id)
        const assets = prior && unchanged(id + '/ink') && unchanged(id + '/overlay') ? prior
            : await page(source, id, undefined, pdf)
        for (const name of assets) {
            const key = id + '/' + name
            if (!keys.has(key)) reject('image')
            if (!unchanged(key) || !prior?.has(name)) await image(source, id, name)
        }
        pages.set(id, assets)
    }
    for (const key of keys) {
        if (key === 'content' || key === 'pdf' || key === 'templates') continue
        const [id, field, extra] = key.split('/')
        if (!id || !field || extra !== undefined || !pages.has(id)) reject('edit')
        if (field !== 'ink' && field !== 'overlay' && !pages.get(id)!.has(field)) {
            // An erase can leave the original file in this audience's
            // history until the owner sends a fresh projection.
            if (!valid_asset_filename(field)) reject('edit')
            if (!unchanged(key)) await image(source, id, field)
        }
    }
    verified.set(stream, { source, pages })
}

/** A guest may annotate existing sheets. Account files, page order, names,
 * templates, paper and existing photo bytes stay under owner control. */
export async function validateIncoming(result: Frozen, shared: Frozen,
    verified?: { assets: ReadonlyMap<string, string>; local: Frozen; privateMerge?: boolean }) {
    const content = await read(shared, 'content')
    if (!content) reject('edit')
    const ids = new Set(document_pages(content))
    const edits = new Map<string, Set<string>>()
    const before = new Set(files(shared)), after = new Set(files(result))
    for (const key of new Set([...before, ...after])) {
        if (before.has(key) && after.has(key) && hash(shared, key) && hash(result, key) === hash(shared, key)) continue
        const [id, field, extra] = key.split('/')
        if (!id || !ids.has(id) || !field || extra !== undefined || !after.has(key)) reject('edit')
        const additions = edits.get(id) ?? new Set<string>()
        if (field !== 'ink' && field !== 'overlay') {
            if (before.has(key) || !valid_asset_filename(field)) reject('edit')
            additions.add(field)
        }
        edits.set(id, additions)
    }
    const checked = new Map<string, string>()
    for (const [id, additions] of edits) {
        const assets = await page(result, id, undefined, false, verified?.privateMerge)
        for (const name of additions) {
            const key = id + '/' + name
            const fingerprint = hash(result, key)
            // Only the aggregate view may retain an erased placement's
            // immutable bytes. Its introducing save must have passed the
            // live-binding check, here or in an earlier accepted batch.
            if (!assets.has(name) && !(verified && fingerprint &&
                (verified.assets.get(key) === fingerprint || hash(verified.local, key) === fingerprint))) reject('edit')
            if (fingerprint && assets.has(name)) checked.set(key, fingerprint)
        }
        for (const name of assets) {
            if (!valid_asset_filename(name) || !after.has(id + '/' + name)) reject('image')
            if (additions.has(name)) await image(result, id, name)
        }
    }
    return checked
}
