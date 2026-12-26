import { document_pages } from '../target/revisions/weft_revisions.js'
import { isPageOverlay, type OverlayShape } from '../../packages/sync-engine/src/types'
import type { Conflict, Frozen, PageChange } from './branches'

type Register = { value: unknown }
type Sheet = { number: number; idx: unknown; template: unknown; redir: unknown }
type Snapshot = { source: Frozen; sheets: Map<string, Sheet>; files: Map<string, string[]>; paper: unknown[]; hiddenRedir: Map<string, unknown> }
type Triple<T> = [base: T, main: T, branch: T]
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const pageName = (id: string) => 'page-' + id + '/name'
const identity = (source: Frozen, key: string) => source.stream.fingerprint(source.version, key)
const read = (source: Frozen, key: string) => source.stream.read(source.version, key)

async function snapshot(source: Frozen, automatic = false): Promise<Snapshot> {
    const bytes = await read(source, 'content')
    if (!bytes) throw Error('Missing notebook catalogue')
    // Reuse the native reader's live order, including equal positions, legacy
    // source documents, deleted pages and PDF annotations with no ink yet.
    const content = JSON.parse(decoder.decode(bytes))
    // Two individually valid removals can leave no live pages. The normal
    // reader (correctly) rejects that result. Inspect just this provisional
    // state so the reviewer can decide which page lives before publishing.
    const sheetsGone = automatic && content.formatVersion === 2 && content.cPages?.pages?.length &&
        content.cPages.pages.every((p: { deleted?: Register }) => p.deleted?.value === 1)
    const order: string[] = sheetsGone ? [] : document_pages(bytes)
    type Entry = { id: string; idx: Register; template?: Register; redir?: Register }
    const entries = new Map<string, Entry>((content.cPages?.pages ?? []).map((p: Entry) => [p.id, p]))
    const sheets = new Map<string, Sheet>()
    const files = new Map<string, string[]>()
    for (const [i, id] of order.entries()) {
        const page = entries.get(id)
        sheets.set(id, {
            number: i + 1, idx: page?.idx.value ?? i, template: page?.template?.value ?? 'Blank',
            redir: page ? page.redir?.value ?? -1 : content.redirectionPageMap?.[i] ?? i,
        })
        files.set(id, [pageName(id)])
    }
    for (const key of source.stream.keys(source.version)) {
        const slash = key.indexOf('/')
        if (slash > 0) files.get(key.slice(0, slash))?.push(key)
    }
    const paper = [identity(source, 'pdf'), identity(source, 'epub'), content.fileType || 'notebook']
    if (paper[0] || paper[1]) paper.push(content.orientation === 'landscape', content.customZoomCenterX, content.customZoomCenterY,
        content.customZoomPageWidth, content.customZoomPageHeight, content.customZoomScale)
    // Keep page clears only the deletion register. The removed row's
    // PDF mapping can still be the one the reviewer will get.
    const hiddenRedir = new Map<string, unknown>()
    for (const [id, page] of entries) if (!sheets.has(id)) hiddenRedir.set(id, page.redir?.value ?? -1)
    return { source, sheets, files, paper, hiddenRedir }
}

function equal(a: unknown, b: unknown, depth = 0): boolean {
    if (a === b) return true
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
    if (depth >= 128) throw Error('Shape properties too deeply nested')
    const names = Object.keys(a)
    return names.length === Object.keys(b).length && names.every(key =>
        Object.hasOwn(b, key) && equal(Reflect.get(a, key), Reflect.get(b, key), depth + 1))
}

function summary(value: unknown): string {
    if (value == null) return 'Removed'
    if (typeof value === 'object') return Array.isArray(value) ? 'Different points' : 'Different settings'
    const text = String(value)
    return text.length > 64 ? text.slice(0, 63) + '…' : text
}

function conflict(key: string, path: string[], label: string, main: string, branch: string): Conflict {
    return { id: JSON.stringify([key, path]), key, path, label, main, branch }
}

async function shapes(source: Frozen, key: string) {
    const bytes = await read(source, key)
    const data: unknown = bytes ? JSON.parse(decoder.decode(bytes)) : { shapes: [] }
    if (!isPageOverlay(data)) throw Error('Invalid page overlay')
    return new Map(data.shapes.map(shape => [shape.shapeId, shape]))
}

const pose = (shape: OverlayShape) => [shape.x, shape.y, shape.rotation, shape.coordinateSpace, shape.parentId, shape.layer]
const shapeFields = {
    props: (shape: OverlayShape) => [shape.props, shape.inkChildren, shape.inkTargets],
    pose,
    opacity: (shape: OverlayShape) => shape.opacity ?? 1,
    browserIndex: (shape: OverlayShape) => shape.browserIndex,
}
const shapeLabel = { props: 'appearance', pose: 'position', opacity: 'opacity', browserIndex: 'stacking order' }
function comparable(s?: OverlayShape) {
    if (s) return [s.kind, s.state, shapeFields.props(s), pose(s), s.opacity ?? 1, s.browserIndex]
}

function shapeConflict(key: string, a: OverlayShape, b: OverlayShape, field: keyof typeof shapeFields) {
    const path = ['shapes', a.shapeId, field]
    const label = a.kind + ' · ' + shapeLabel[field]
    if (field === 'props' && a.props && b.props && typeof a.props === 'object' && typeof b.props === 'object') {
        const names = new Set([...Object.keys(a.props), ...Object.keys(b.props)])
        const left = a.props, right = b.props
        const changed = Array.from(names).filter(k => !equal(Reflect.get(left, k), Reflect.get(right, k)))
        const prop = changed[0]
        if (prop && changed.length === 1) return conflict(key, path, a.kind + ' · ' + prop,
            summary(Reflect.get(left, prop)), summary(Reflect.get(right, prop)))
    }
    const value = (s: OverlayShape) => field === 'pose' ? [s.x, s.y, s.rotation].map(v => +v.toFixed(2)).join(', ')
        : summary(shapeFields[field](s))
    return conflict(key, path, label, value(a), value(b))
}

// A writer can change a field and then put it back to the shared value.
// That last write still has its own priority. If it would replace another
// writer's visible change, ask for a decision before including it.
const unavailable = Symbol()
function divergent(base: unknown, left: unknown, right: unknown, actual: unknown) {
    if (equal(left, right)) return false
    if (equal(base, left)) return actual !== unavailable && !equal(actual, right)
    if (equal(base, right)) return actual !== unavailable && !equal(actual, left)
    return true
}

async function overlayConflicts(views: Triple<Snapshot>, key: string, result?: Snapshot) {
    const [base, main, branch] = await Promise.all(views.map(view => shapes(view.source, key)))
    const after = result && await shapes(result.source, key)
    const conflicts: Conflict[] = []
    for (const id of new Set([...main!.keys(), ...branch!.keys()])) {
        const prior = base!.get(id), left = main!.get(id), right = branch!.get(id)
        const current = after?.get(id)
        if (!divergent(comparable(prior), comparable(left), comparable(right), after ? comparable(current) : unavailable)) continue
        if (!prior || !left || !right || left.kind !== right.kind || left.state !== right.state || after && !current) {
            conflicts.push(conflict(key, ['shapes', id], 'Shape', left?.kind ?? 'Removed', right?.kind ?? 'Removed'))
            continue
        }
        for (const field of Object.keys(shapeFields) as (keyof typeof shapeFields)[]) {
            const value = shapeFields[field]
            if (divergent(value(prior), value(left), value(right), current ? value(current) : unavailable))
                conflicts.push(shapeConflict(key, left, right, field))
        }
    }
    return conflicts
}

const registers = { idx: 'Page order', template: 'Page template', redir: 'PDF page' }
function sheetLabel(sheet: Sheet, field: keyof typeof registers) {
    if (field === 'idx') return 'Page ' + sheet.number
    if (field === 'redir' && typeof sheet.redir === 'number')
        return sheet.redir < 0 ? 'Blank paper' : 'PDF page ' + (sheet.redir + 1)
    return summary(sheet[field])
}
function differs(a: Snapshot, b: Snapshot, id: string, keys: string[]) {
    const left = a.sheets.get(id), right = b.sheets.get(id)
    if (!left || !right) return !!left !== !!right
    return !equal(a.paper, b.paper) || left.idx !== right.idx || left.template !== right.template || left.redir !== right.redir ||
        keys.some(key => identity(a.source, key) !== identity(b.source, key))
}

async function label(view: Snapshot, id: string) {
    const bytes = await read(view.source, pageName(id))
    return bytes ? decoder.decode(bytes) : 'Page ' + view.sheets.get(id)!.number
}

// Describe incoming differences without loading ink or image bytes. A
// destination-only edit must not be described as part of the proposed change.
function details(id: string, keys: string[], base: Snapshot, target: Snapshot, incoming: Snapshot, result?: Snapshot) {
    const changed = (get: (view: Snapshot) => unknown) => {
        const before = get(target), next = get(incoming)
        return !equal(before, next) && !equal(get(base), next) || !!result && !equal(before, get(result))
    }
    const labels = new Set<string>()
    if (changed(view => view.sheets.get(id)?.idx)) labels.add('Order')
    if (changed(view => [view.paper, view.sheets.get(id)?.template, view.sheets.get(id)?.redir])) labels.add('Background')
    for (const key of keys) {
        if (!changed(view => identity(view.source, key))) continue
        if (key === pageName(id)) labels.add('Page name')
        else if (key === id + '/ink') labels.add('Ink and text')
        else if (key === id + '/overlay') labels.add('Shapes')
        else if (key.startsWith(id + '/')) labels.add('Images')
        else labels.add('Background')
    }
    return [...labels]
}

function restoredAnnotations(id: string, base: Snapshot, kept: Snapshot, removed: Snapshot, result?: Snapshot) {
    const hasMarks = (view: Snapshot) => ['ink', 'overlay'].some(field => identity(view.source, id + '/' + field))
    if (!hasMarks(kept) && !(result && hasMarks(result))) return false
    const after = result ?? removed
    const mapping = after.sheets.get(id)?.redir ?? after.hiddenRedir.get(id) ?? base.sheets.get(id)?.redir
    // A document-wide PDF choice elsewhere in this review can still
    // replace the paper even when the automatic result kept this copy.
    return kept.sheets.get(id)?.redir !== mapping || !equal(kept.paper, after.paper) ||
        !equal(removed.paper, base.paper) && !equal(removed.paper, kept.paper)
}

function movedAnnotations(id: string, base: Snapshot, target: Snapshot, incoming: Snapshot) {
    const paper = (view: Snapshot) => [view.paper, view.sheets.get(id)?.redir]
    const marks = (view: Snapshot) => ['ink', 'overlay'].some(field => {
        const key = id + '/' + field
        return identity(base.source, key) !== identity(view.source, key)
    })
    if (!base.sheets.has(id) || !target.sheets.has(id) || !incoming.sheets.has(id)) return false
    if (!target.source.stream.log.same_page_lifetime(incoming.source.stream.log, id)) return true
    if (equal(paper(target), paper(incoming))) return false
    return !equal(paper(target), paper(base)) && marks(incoming) || !equal(paper(incoming), paper(base)) && marks(target)
}

/** Review compares two independently editable selections with their exact
 * common basis. Only read ink and PDF bytes when rendering a chosen preview.
 * An erase and a stroke on the same page combine by native identity. */
export async function changes(base: Frozen, main: Frozen, branch: Frozen, action: 'merge' | 'update' = 'merge', automatic?: Frozen) {
    const views = await Promise.all([snapshot(base), snapshot(main), snapshot(branch)])
    const [old, left, right] = views
    const result = automatic && await snapshot(automatic, true)
    const [incoming, target] = action === 'merge' ? [right, left] : [left, right]
    const pages: PageChange[] = []
    const media = ['pdf', 'epub', 'pagedata'].filter(k => identity(incoming.source, k) !== identity(base, k)
        && identity(incoming.source, k) !== identity(target.source, k) ||
        automatic && identity(automatic, k) !== identity(target.source, k))
    const compared = new Set<string>()
    for (const id of new Set([...incoming.sheets.keys(), ...old.sheets.keys(), ...target.sheets.keys(), ...result?.sheets.keys() ?? []])) {
        const keys = Array.from(new Set([...views.flatMap(v => v.files.get(id) ?? []), ...result?.files.get(id) ?? [], ...media])).sort()
        const applied = result && differs(result, target, id, keys)
        if (result?.sheets.size !== 0 && !applied &&
            (!differs(incoming, old, id, keys) || !differs(incoming, target, id, keys))) continue
        const a = left.sheets.get(id), b = right.sheets.get(id), prior = old.sheets.get(id)
        if (!a && !b) {
            if (applied) throw Error('Cannot preview an unrecognized page')
            continue
        }
        const conflicts: Conflict[] = []
        const change: PageChange = {
            id, conflicts, main: !!a, branch: !!b,
            ...(movedAnnotations(id, old, target, incoming) && { differentPaper: true }),
            name: await label(incoming.sheets.has(id) ? incoming : target, id),
            kind: !incoming.sheets.has(id) ? 'removed' : !prior ? 'added' : 'changed',
        }
        pages.push(change)
        if (!a || !b) {
            if (result?.sheets.size === 0 || prior && differs(target, old, id, keys) || result &&
                divergent(!!prior, !!a, !!b, result.sheets.has(id))) {
                conflicts.push(conflict('content', ['cPages', 'pages', id, 'deleted'],
                    result?.sheets.size === 0 ? 'All pages would be removed' : 'Page removed and edited',
                    a ? 'Keep page' : 'Remove page', b ? 'Keep page' : 'Remove page'))
                if (restoredAnnotations(id, old, a ? left : right, a ? right : left, result)) change.differentPaper = true
            }
            continue
        }
        if (change.kind === 'changed') change.details = details(id, keys, old, target, incoming, result)
        for (const field of Object.keys(registers) as (keyof typeof registers)[]) {
            if (divergent(prior?.[field], a[field], b[field], result ? result.sheets.get(id)?.[field] : unavailable))
                conflicts.push(conflict('content', ['cPages', 'pages', id, field], registers[field], sheetLabel(a, field), sheetLabel(b, field)))
        }
        for (const key of keys) {
            if (key === id + '/ink' || compared.has(key)) continue
            compared.add(key)
            const previous = identity(base, key), x = identity(main, key), y = identity(branch, key)
            if (!divergent(previous, x, y, automatic ? identity(automatic, key) : unavailable)) continue
            if (key === id + '/overlay') conflicts.push(...await overlayConflicts(views, key, result))
            else if (key === pageName(id))
                conflicts.push(conflict(key, [], 'Page name', await label(left, id), await label(right, id)))
            else conflicts.push(conflict(key, [], 'Page resource', x ? 'Main copy' : 'Removed', y ? 'Branch copy' : 'Removed'))
        }
    }
    if (result) {
        const removals = pages.filter(row => row.conflicts.some(c => c.path[3] === 'deleted'))
        const disputed = new Set(removals.map(row => row.id))
        if (![...result.sheets.keys()].some(id => !disputed.has(id))) {
            if (!removals.length) throw Error('No surviving pages')
            for (const row of removals) row.needsSurvivor = true
        }
    }
    return pages
}
