import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { RmDocument } from '../../../packages/rm-format/src/index'
import { compareVersion } from '../../../packages/sync-engine/src/ops'
import { isPageOverlay, type OverlayDocument, type OverlayShape } from '../../../packages/sync-engine/src/types'
import { desktop_can_copy, desktop_differences, desktop_edit, desktop_merge, desktop_received, desktop_reconcile, document_pages, reconcile_overlay } from '../../../device/target/revisions/weft_revisions.js'
import { LibraryError, pageAddress, readPaper, uuid, type MacPaper } from './mac-library'

const digest = (s: Buffer | string) => createHash('sha256').update(s).digest('hex')
const changed = 'The page changed in another window. Refresh to see the saved copy.'
const damaged = 'The local draft could not be verified. Its files are still in Weft’s Mac folder.'
const unsafe = 'Cannot safely access this page. Check the local files and try again.'
const waiting = 'Run Check sync in reMarkable, then refresh the page in Weft.'
export const maxDraftBytes = 112 * 1024 * 1024
type Draft = { base: string; ink: string; overlay: string }
type Stored = Draft & { format?: 2; ancestor?: string; blank?: string; photos?: [string, string][] }
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export type Sheet = { root: string; home: string; doc: string; page: string }

export function check(ok: unknown, message = unsafe): asserts ok {
    if (!ok) throw new LibraryError(message)
}

function validate(draft: Draft) {
    check(draft && hash(draft.base), damaged)
    for (const key of ['ink', 'overlay'] as const) {
        const value = draft[key]
        check(typeof value === 'string' && value.length <= (key === 'ink' ? 90 : 22) * 1024 * 1024, damaged)
        check(Buffer.from(value, 'base64').toString('base64') === value, damaged)
    }
    check(draft.ink.length, damaged)
    if (draft.overlay) {
        let valid = false
        try { valid = isPageOverlay(JSON.parse(Buffer.from(draft.overlay, 'base64').toString('utf8'))) }
        catch {}
        check(valid, damaged)
    }
}

function decode(body: Buffer): Stored {
    const draft = JSON.parse(body.toString())
    validate(draft)
    // Old drafts contain only the all-files revision. Never synthesize an
    // ancestor from today's drawing when that revision no longer matches.
    if ('format' in draft || 'ancestor' in draft) {
        check(draft.format === 2 && hash(draft.ancestor) && typeof draft.id === 'string' && uuid.test(draft.id), damaged)
    }
    if ('photos' in draft) check(draft.format === 2 && Array.isArray(draft.photos) && draft.photos.length <= 256 &&
        draft.photos.every((p: unknown) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && hash(p[1])), damaged)
    if ('blank' in draft) check(draft.format === 2 && draft.ancestor === digest('') && hash(draft.blank), damaged)
    return draft
}

function baseOf(paper: MacPaper, ancestor = paper.native?.hash, photos = paper.native?.photos.entries()) {
    return paper.native && ancestor && photos ?
        digest(JSON.stringify(['mac-draft/2', paper.native.scope, ancestor, [...photos]])) : undefined
}

// The index authenticates today's photo files. An insertion or erasure can
// change the set of files. A surviving name must still mean the same bytes.
function samePaper(paper: MacPaper, draft: Stored) {
    const live = paper.native?.photos
    const photos = draft.photos ?? []
    return !!live && !!draft.ancestor && draft.base === baseOf(paper, draft.ancestor, photos.values()) &&
        photos.every(([name, hash]) => !live.has(name) || live.get(name) === hash)
}

async function directory(path: string) {
    const s = await lstat(path)
    check(s.isDirectory() && await realpath(path) === path)
}

async function folder({ home, root, doc, page }: Sheet, create: boolean) {
    check(uuid.test(doc) && uuid.test(page))
    let dir = join(home, 'Library/Application Support')
    if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
    await directory(dir)
    for (const part of ['Weft', 'Mac', digest(root), doc, page]) {
        dir = join(dir, part)
        if (create) {
            try { await mkdir(dir, { mode: 0o700 }) }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        }
        await directory(dir)
    }
    return dir
}

async function read(path: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const stat = await file.stat()
        check(stat.isFile() && stat.nlink === 1 && stat.size <= maxDraftBytes)
        return await file.readFile()
    } finally { await file.close() }
}

// Write this small record before the atomic swap. If Weft crashes between
// swap and acknowledgement, the file left in the slot tells us which side
// of the exchange reached disk. Never guess from the desktop index alone.
type Handoff = {
    version: string
    archive: string
    previous: string | null
    delivery?: string
    context?: string // Legacy handoffs used a whole-document revision.
    outcome: 'prepared' | 'installed' | 'disputed'
}
const disputed = 'The page changed during handoff. Keep reMarkable closed. Review the saved copies in Weft’s Mac folder.'

async function handoff(dir: string, version: string, draft: Stored) {
    let record: Handoff
    try { record = JSON.parse((await read(join(dir, 'handoff.json'))).toString()) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw new LibraryError(damaged)
    }
    check(record && hash(record.version), damaged)
    if (record.version !== version) return
    check(typeof record.archive === 'string' && uuid.test(record.archive), damaged)
    if (record.outcome === 'prepared' || record.outcome === 'installed') {
        const archive = join(dir, record.archive)
        try {
            await directory(archive)
            check(record.previous === null || hash(record.previous), damaged)
            // The reviewed merge may differ from the original draft. Keep
            // both, and acknowledge only the exact bytes staged for exchange.
            let delivered = draft
            if ('delivery' in record) {
                const bytes = await read(join(archive, 'delivery.json'))
                check(hash(record.delivery) && digest(bytes) === record.delivery, damaged)
                delivered = decode(bytes)
            }
            if (delivered.ancestor) check(delivered.ancestor === (record.previous ?? digest('')), damaged)
            else check(hash(record.context), damaged)
            const slot = await read(join(archive, 'exchange.rm')).catch(error => {
                if (error.code !== 'ENOENT') throw error
            })
            if (record.outcome === 'prepared' && slot?.equals(Buffer.from(delivered.ink, 'base64'))) return
            if ((slot ? digest(slot) : null) === record.previous) return { record, delivered }
        } catch { /* A missing or inaccessible backup needs review. */ }
    }
    return { record: { ...record, outcome: 'disputed' as const }, delivered: draft }
}

async function saved(sheet: Sheet) {
    let dir: string, raw: Buffer
    try {
        dir = await folder(sheet, false)
        raw = await read(join(dir, 'draft.json'))
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
    }
    try {
        const draft = decode(raw)
        const version = digest(raw)
        const delivery = await handoff(dir, version, draft)
        const sent = delivery?.record
        return { ...(delivery?.delivered ?? draft), dir, raw, sent, version: sent ? digest(version + sent.archive) : version }
    } catch { throw new LibraryError(damaged) }
}

export async function detachedDraft(sheet: Sheet) {
    const draft = await saved(sheet)
    if (!draft || draft.sent) return
    const { ink, overlay, version } = draft
    return { ink, overlay, version, focus: draftFocus(overlayOf(overlay)) }
}

type Saved = NonNullable<Awaited<ReturnType<typeof saved>>>

async function syncDirectory(dir: string) {
    const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { await handle.sync() } finally { await handle.close() }
}

async function write(path: string, data: Buffer) {
    const file = await open(path, 'wx', 0o600)
    try { await file.writeFile(data); await file.sync() } finally { await file.close() }
}

// Darwin takes this lock as part of open(2) and releases it even if Node
// crashes. A leftover .lock file by itself never blocks a future save.
const busy = new Set<string>()
async function locked<T>(path: string, message: string, run: () => Promise<T>) {
    check(!busy.has(path), message)
    busy.add(path)
    try {
        const exclusive = process.platform === 'darwin' ? 0x20 : 0 // O_EXLOCK on macOS
        const lock = await open(path, constants.O_CREAT | constants.O_RDWR |
            constants.O_NOFOLLOW | constants.O_NONBLOCK | exclusive, 0o600).catch(error => {
            if (error.code === 'EAGAIN') throw new LibraryError(message)
            throw error
        })
        try { return await run() } finally { await lock.close() }
    } finally { busy.delete(path) }
}

async function change<T>(sheet: Sheet, version: string,
    run: (dir: string, draft?: Saved) => Promise<T>) {
    const dir = await folder(sheet, true)
    return locked(join(dir, '.lock'), changed, async () => {
        const active = await saved(sheet)
        check((active?.version ?? '') === version, changed)
        return run(dir, active)
    })
}

function recordHandoff(dir: string, record: Handoff, outcome: Handoff['outcome']) {
    return publish(dir, 'handoff.json', Buffer.from(JSON.stringify({ ...record, outcome })))
}

// The desktop app may index our page, then receive another edit before
// Weft next runs. Recovery uses the same continuation as normal pickup.
async function pickup(paper: MacPaper, draft: Saved, current: string) {
    const sent = draft.sent!
    if (sent.outcome === 'disputed') return
    const same = draft.ancestor ? samePaper(paper, draft) : sent.context === paper.context
    if (!same) return
    // handoff() matched the displaced file to the original. A stale
    // desktop index cannot acknowledge a send or supply another edit.
    if (sent.outcome === 'prepared' && draft.ancestor && !await retained(draft.dir, draft.ancestor)) return
    if (current === draft.ink) return draft.overlay
    const returning = paper.indexing && sent.outcome === 'installed'
    if ((paper.indexed || returning) && desktop_received(Buffer.from(draft.ink, 'base64'), paper.ink)) {
        return rebound(draft, paper.ink)
    }
}

export async function openSheet(sheet: Sheet, readOnly = false, opened?: (paper: MacPaper) => void) {
    const { root, doc, page } = sheet
    const draft = await saved(sheet)
    const load = async () => {
        const paper = await readPaper(root, doc, page)
        opened?.(paper)
        return paper
    }
    if (!readOnly && draft?.sent?.outcome === 'prepared') {
        return change(sheet, draft.version, async (dir, active) => {
            check(active?.sent, changed)
            const view = await describe(await load(), active)
            // An incomplete index is transient. Recheck it next time.
            if (active.sent.outcome === 'prepared' && (view.state === 'received' || view.state === 'waiting')) {
                await recordHandoff(dir, active.sent, 'installed')
            }
            return view
        })
    }
    return describe(await load(), draft)
}

function rebound(draft: Stored, ink: Buffer) {
    if (!draft.overlay) return ''
    const before = Buffer.from(draft.ink, 'base64')
    const shapes = Buffer.from(draft.overlay, 'base64')
    if (!Buffer.from(reconcile_overlay(before, before, shapes) ?? []).equals(shapes)) return
    const after = desktop_reconcile(before, ink, shapes)
    if (after) return Buffer.from(after).toString('base64')
}

async function retained(dir: string, ancestor: string) {
    try {
        const bytes = await read(join(dir, ancestor + '.rm'))
        if (digest(bytes) === ancestor) return bytes
    } catch { /* Missing or inaccessible merge evidence leaves both copies available. */ }
}

async function original(paper: MacPaper, draft: Saved) {
    if (!draft.ancestor) {
        // Old unsent drafts never committed to the image bytes.
        if (draft.base === paper.revision && paper.native?.photos.size === 0) return paper.ink
        return
    }
    if (samePaper(paper, draft)) return retained(draft.dir, draft.ancestor)
}

function overlayOf(value: string): OverlayDocument {
    return value ? JSON.parse(Buffer.from(value, 'base64').toString()) : { shapes: [] }
}

// Reject a copied shape that the next edit would treat as already erased.
function liveVersions(page: OverlayDocument) {
    return page.shapes.every(shape => {
        const deleted = page.tombstones?.[shape.shapeId]
        return !deleted || compareVersion(shape.version, deleted) > 0
    })
}

// Point both sides of a review at the same place on a long page. A
// group-local position from an older draft isn't a page coordinate.
function draftFocus(overlay: OverlayDocument) {
    let latest: OverlayShape | undefined
    for (const shape of overlay.shapes) {
        if (shape.state !== 'live' || shape.parentId && shape.coordinateSpace !== 'page') continue
        if (!latest || compareVersion(shape.version, latest.version) > 0) latest = shape
    }
    return latest && { x: latest.x, y: latest.y }
}

function comparison(paper: MacPaper, draft: Saved, overlay: OverlayDocument, prior?: Buffer) {
    const ink = Buffer.from(draft.ink, 'base64')
    const strokes = desktop_differences(ink, paper.ink)
    const shapes = overlay.shapes.filter(shape => shape.state === 'live').length
    const sameScope = !!draft.ancestor && draft.base === baseOf(paper, draft.ancestor)
    const reason = !draft.ancestor ? 'This older draft has no saved original to compare with the desktop.' :
        paper.ambiguousTemplate ? 'The desktop app has not finished updating this page’s background.' :
        !paper.native ? 'A desktop photo could not be verified.' :
        !sameScope ? 'The notebook, page background or photo files have changed.' :
        !paper.indexed ? 'Run Check sync in reMarkable and refresh to compare the indexed page.' :
        !prior ? 'The saved original could not be verified.' :
        'Weft could not safely combine these edits.'
    // A blank page can be indexed. A nonblank template isn't shown here.
    const desktopReady = paper.indexed && !!paper.native && (!paper.template || /^blank$/i.test(paper.template))
    return {
        reason, shapes, local: strokes?.[0], desktop: strokes?.[1], desktopReady,
        canCopy: desktopReady && !draft.ancestor && !draft.sent && !!paper.ink.length && liveVersions(overlay) &&
            desktop_can_copy(paper.ink, ink, Buffer.from(draft.overlay, 'base64')),
        // A matching scope includes the source, page generation and every
        // referenced photo hash. A legacy draft does not have that proof.
        bound: sameScope && paper.indexed && !!prior && desktop_edit(prior, ink),
    }
}

async function describe(paper: MacPaper, draft?: Saved) {
    let ink = paper.ink.toString('base64'), overlay = '', merged = false
    let base = baseOf(paper) ?? paper.revision
    let prior: Buffer | undefined
    let state: 'original' | 'received' | 'waiting' | 'indexing' | 'draft' | 'conflict' | 'review' = 'original'
    if (draft) {
        const sent = draft.sent
        state = 'conflict'
        if (sent) {
            const shapes = await pickup(paper, draft, ink)
            if (shapes !== undefined) {
                overlay = shapes
                state = paper.indexed ? 'received' : paper.indexing ? 'indexing' : 'waiting'
            } else if (sent.outcome !== 'installed') state = 'review'
        } else {
            prior = await original(paper, draft)
            if (prior?.equals(paper.ink)) {
                state = draft.ink !== ink ? 'draft' : paper.indexed ? 'received' : 'waiting'
                ink = draft.ink
                overlay = draft.overlay
            } else if (prior && !paper.indexed && draft.base === baseOf(paper, draft.ancestor)) {
                // Stock wrote the page before its index. Keep editing our own
                // branch until the desktop confirms what actually arrived.
                state = 'draft'
                base = draft.base
                ink = draft.ink
                overlay = draft.overlay
            } else if (prior && paper.ink.length && paper.indexed) {
                // A missing stock file has no native authors or layers. Only
                // use the exact editor seed retained at the first verified save.
                const originalInk = prior.length ? prior : draft.blank && await retained(draft.dir, draft.blank)
                const joined = originalInk && desktop_merge(originalInk, Buffer.from(draft.ink, 'base64'), paper.ink)
                if (joined) {
                    const bytes = Buffer.from(joined)
                    const shapes = rebound(draft, bytes)
                    if (shapes !== undefined) {
                        ink = bytes.toString('base64')
                        overlay = shapes
                        merged = true
                        state = bytes.equals(paper.ink) ? 'received' : 'draft'
                    }
                }
            }
        }
    }
    const separate = state === 'conflict' || state === 'review'
    if (separate && draft?.sent) prior = await original(paper, draft)
    const local = draft && (separate || !draft.sent) ? overlayOf(separate ? draft.overlay : overlay) : undefined
    // Only the original drawing qualifies when the catalogue lags behind.
    // Require the retained ancestor, the selected sheet and all photo bindings.
    // The first edit on an original page will retain these bytes at save time.
    const canSend = paper.indexed || !!(paper.newerDetails && (!draft ||
        state === 'draft' && draft.ancestor && draft.base === baseOf(paper) && prior?.equals(paper.ink)))
    return {
        focus: local && draftFocus(local),
        state, indexed: paper.indexed, canSend, base, version: draft?.version ?? '',
        content: paper.content.toString('base64'), template: paper.template, pdfHash: paper.pdfHash,
        ink, overlay, merged, missingAssets: !paper.native, ambiguousTemplate: paper.ambiguousTemplate,
        other: separate ? draft?.ink : undefined,
        otherOverlay: separate ? draft?.overlay : undefined,
        unsent: separate && !draft?.sent,
        comparison: separate && draft && local ? comparison(paper, draft, local, prior) : undefined,
    }
}

async function publish(dir: string, name: string, body: Buffer) {
    const temp = join(dir, randomUUID() + '.tmp')
    await write(temp, body)
    await rename(temp, join(dir, name))
    await syncDirectory(dir)
}

async function retain(dir: string, paper: MacPaper) {
    check(paper.native)
    return retainBytes(dir, paper.ink, paper.native.hash)
}

async function retainBytes(dir: string, bytes: Buffer, expected?: string) {
    const hash = digest(bytes)
    check(expected === undefined || hash === expected)
    const name = hash + '.rm'
    const path = join(dir, name)
    try { check((await read(path)).equals(bytes), damaged) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await publish(dir, name, bytes)
    }
    return hash
}

function encode(draft: Draft, ancestor: string, photos?: Stored['photos'], blank?: string) {
    const body = Buffer.from(JSON.stringify({ ...draft, format: 2, ancestor, photos, blank, id: randomUUID() }))
    check(body.length <= maxDraftBytes, 'This draft is too large to save.')
    return body
}

// Order and opacity have independent writers. Neither is authority to
// replace the projection, rich text or pose at an existing edit clock.
function validTransition(before: OverlayShape, after: OverlayShape) {
    const version = compareVersion(after.version, before.version)
    if (version < 0 || before.kind !== after.kind) return false
    const props = compareVersion(after.propsVersion ?? after.version, before.propsVersion ?? before.version)
    const pose = compareVersion(after.poseVersion ?? after.version, before.poseVersion ?? before.version)
    if (props < 0 || pose < 0) return false
    if (version === 0) {
        const core = ({ opacity, opacityVersion, browserIndex, browserIndexVersion,
            propsVersion, poseVersion, ...rest }: OverlayShape) => rest
        return !props && !pose && isDeepStrictEqual(core(before), core(after))
    }
    if (!props && !isDeepStrictEqual(before.props, after.props)) return false
    if (!pose && (before.x !== after.x || before.y !== after.y || before.rotation !== after.rotation ||
        before.parentId !== after.parentId)) return false
    return true
}

function overlayStep(previous: Pick<Draft, 'ink' | 'overlay'>, proposed: Draft, ink: Buffer, message: string) {
    const prior = overlayOf(previous.overlay)
    const next = overlayOf(proposed.overlay)
    check(liveVersions(next), message)
    const shapes = new Map(next.shapes.map(shape => [shape.shapeId, shape]))
    // Native paint order can remint a placement without changing the
    // browser edit clock. Accept only a result derived from these pages.
    let projection: { shapes: Map<string, OverlayShape>; tombstones: OverlayDocument['tombstones'] } | undefined
    function projected() {
        if (!projection) {
            check(previous.ink !== proposed.ink, message)
            const bytes = desktop_reconcile(Buffer.from(previous.ink, 'base64'), ink, Buffer.from(previous.overlay, 'base64'))
            check(bytes, message)
            const result: OverlayDocument = JSON.parse(Buffer.from(bytes).toString())
            projection = { shapes: new Map(result.shapes.map(shape => [shape.shapeId, shape])), tombstones: result.tombstones }
        }
        return projection
    }
    for (const before of prior.shapes) {
        const id = before.shapeId
        const after = shapes.get(id)
        if (!after) {
            const removed = next.tombstones?.[id]
            // A deliberate release can keep the native drawing. A tablet
            // erase at the same clock needs a verified native tombstone.
            check(removed && (compareVersion(removed, before.version) > 0 ||
                isDeepStrictEqual(projected().tombstones?.[id], removed)), message)
            continue
        }
        const boundary = next.tombstones?.[id]
        if (boundary && !isDeepStrictEqual(boundary, prior.tombstones?.[id])) {
            check(compareVersion(boundary, before.version) > 0, message)
        }
        if (!validTransition(before, after)) {
            const derived = projected().shapes.get(id)
            check(derived && validTransition(derived, after), message)
        }
        for (const field of ['opacity', 'browserIndex'] as const) {
            if (field === 'browserIndex' && before.parentId !== after.parentId) continue
            const key = field === 'opacity' ? 'opacityVersion' : 'browserIndexVersion'
            const clock = compareVersion(after[key] ?? after.version, before[key] ?? before.version)
            check(clock > 0 || clock === 0 && after[field] === before[field], message)
        }
    }
    for (const [key, version] of Object.entries(prior.tombstones ?? {})) {
        const after = next.tombstones?.[key]
        check(after && compareVersion(after, version) >= 0, message)
    }
}

// The stock original cannot prove continuity of an unsent local edit.
// Validate each step from the last displayed draft, including a reviewed
// join or a returned tablet edit. A removal needs a native or shape erase.
function preflight(previous: Pick<Draft, 'ink' | 'overlay'>, proposed: Draft) {
    const message = 'The new edit could not be verified. Your saved copy is unchanged.'
    const ink = Buffer.from(proposed.ink, 'base64')
    if (previous.ink !== proposed.ink) check(desktop_edit(Buffer.from(previous.ink, 'base64'), ink), message)
    if (previous.overlay !== proposed.overlay) overlayStep(previous, proposed, ink, message)
    if (proposed.overlay && (previous.overlay !== proposed.overlay || previous.ink !== proposed.ink)) {
        const shapes = Buffer.from(proposed.overlay, 'base64')
        check(Buffer.from(reconcile_overlay(ink, ink, shapes) ?? []).equals(shapes), message)
    }
    return ink
}

export async function saveSheet(sheet: Sheet, version: string, value: Draft, opened?: MacPaper) {
    const draft = { base: value.base, ink: value.ink, overlay: value.overlay }
    validate(draft)
    return change(sheet, version, async (dir, active) => {
        let ancestor = active?.ancestor
        let blank = active?.blank
        let photos = active?.photos
        let indexed = opened?.indexed
        let currentInk: Buffer
        // Only a first save, rebase or generation change needs the desktop
        // snapshot. Keep ordinary pen-up independent of the PDF and index.
        if (!ancestor || active?.sent || active?.base !== draft.base) {
            // A received page is also a new ancestor. The tablet may have
            // appended again after we opened that exact indexed generation.
            // describe still checks pickup and send always rereads stock.
            const paper = opened && baseOf(opened) === draft.base ? opened :
                await readPaper(sheet.root, sheet.doc, sheet.page)
            check(paper.native?.address === pageAddress(sheet.root, sheet.doc, sheet.page) && baseOf(paper) === draft.base, changed)
            indexed = paper.indexed
            if (active) {
                const current = await describe(paper, active)
                check(current.state === 'draft' || current.state === 'received' || current.state === 'waiting', changed)
                currentInk = preflight(current, draft)
                await write(join(dir, randomUUID() + '.json'), active.raw)
            } else currentInk = preflight({ ink: paper.ink.toString('base64'), overlay: '' }, draft)
            ancestor = await retain(dir, paper)
            photos = [...paper.native.photos]
            blank = undefined
            if (!active && !paper.ink.length && paper.indexed) {
                // Match the editor's deterministic first page. Preserve the
                // separate zero-byte predecessor for crash recovery.
                const seed = Buffer.from(RmDocument.empty(sheet.page).serialize())
                if (desktop_edit(seed, Buffer.from(draft.ink, 'base64'))) blank = await retainBytes(dir, seed)
            }
        } else {
            // A damaged ancestor must not let this save replace the last
            // readable draft, even if a previously opened tab is still live.
            check(await retained(dir, ancestor), damaged)
            if (blank) check(await retained(dir, blank), damaged)
            currentInk = preflight(active, draft)
        }
        // A -> B -> A must still invalidate stale tabs and old delivery receipts.
        const body = encode(draft, ancestor, photos, blank)
        await publish(dir, 'draft.json', body)
        // An opacity or release edit can change only the Weft overlay.
        const state = digest(currentInk) !== ancestor ? 'draft' : indexed ? 'received' : 'waiting'
        return { version: digest(body), state } as const
    })
}

export async function resolveDraft(sheet: Sheet, version: string, reviewedBase: string, action: 'archive' | 'copy') {
    await change(sheet, version, async (dir, draft) => {
        check(draft, changed)
        check(draft.sent?.outcome !== 'disputed', disputed)
        check(draft.sent?.outcome !== 'prepared', changed)
        const paper = await readPaper(sheet.root, sheet.doc, sheet.page)
        check(paper.native, 'A desktop photo is unavailable. Run Check sync in reMarkable and refresh.')
        check(paper.indexed, 'The desktop page is unavailable. Run Check sync in reMarkable and refresh.')
        check(reviewedBase === baseOf(paper), changed)
        const view = await describe(paper, draft)
        check(view.state === 'conflict', changed)
        // Verify replay here so opening the local copy never incurs an
        // extra native replay just to offer the desktop comparison.
        check(view.comparison?.desktopReady && document_pages(paper.content).includes(sheet.page) &&
            (!paper.ink.length || desktop_edit(paper.ink, paper.ink)),
            'The full desktop page could not be verified. Run Check sync in reMarkable and refresh.')
        const backup = randomUUID() + '.json'
        if (action === 'copy') {
            // This is a new edit on the reviewed desktop page. Keep the
            // earlier draft intact even if publishing the new one fails.
            check(view.comparison.canCopy, changed)
            const body = encode({ base: reviewedBase, ink: draft.ink, overlay: draft.overlay },
                await retain(dir, paper), [...paper.native.photos])
            await publish(dir, backup, draft.raw)
            await publish(dir, 'draft.json', body)
        } else {
            await rename(join(dir, 'draft.json'), join(dir, backup))
            await syncDirectory(dir)
        }
    })
}

// Node does not expose renamex_np. The system JavaScript bridge calls this
// single Darwin operation without a shell, Apple events or GUI scripting.
// Replacing an existing file preserves the *actual* displaced inode, including
// a write that raced the final read. Creating the first .rm is exclusive.
const swap = [
    "ObjC.import('AppKit')",
    "ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'int']])",
    "function run(args) {",
    // JXA can expose NSUInteger as the string "0". Only an explicit zero is safe.
    "  const count = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.remarkable.desktop').count",
    "  if (count !== 0 && count !== '0') return 'open'",
    "  if (!args.length) return 'closed'",
    "  return $.renamex_np(args[0], args[1], Number(args[2])) === 0 ? 'done' : 'failed'",
    "}",
].join('\n')

async function desktop(...args: string[]) {
    check(process.platform === 'darwin')
    const { stdout } = await promisify(execFile)('/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', swap, ...args], { timeout: 10_000 })
    check(stdout.trim() !== 'open', 'Quit the reMarkable desktop app with ⌘Q before sending this page.')
    check(stdout.trim() === (args.length ? 'done' : 'closed'), 'The page could not be installed. Refresh before trying again.')
}

function exchange(slot: string, file: string, replace: boolean) {
    return desktop(slot, file, replace ? '2' : '4')
}

async function prepare({ root, doc, page }: Sheet, draft: Saved, reviewedBase?: string) {
    check(!draft.sent, changed)
    const paper = await readPaper(root, doc, page)
    const view = await describe(paper, draft)
    check(view.canSend, waiting)
    // The desktop may have synced since this tab opened. Include a
    // verified continuation of the draft's base in this very send.
    const expected = reviewedBase ?? draft.base
    check(view.state === 'draft' && (expected === view.base || expected === draft.base),
        'The original changed in reMarkable. Refresh to review both copies.')
    check(paper.native)
    const ink = Buffer.from(view.ink, 'base64')
    check(!paper.ink.equals(ink), 'This drawing is already on the Mac.')
    // Recheck the native page map, including older notebooks without fileType.
    check(document_pages(paper.content).includes(page) && desktop_edit(paper.ink, ink),
        'Weft can’t send this page safely. Its draft stays on this Mac. Download the .rm file to keep a separate copy.')
    if (view.overlay) {
        const shapes = Buffer.from(view.overlay, 'base64')
        check(Buffer.from(reconcile_overlay(ink, ink, shapes) ?? []).equals(shapes),
            'Some editable shapes no longer match this drawing. The draft stays on this Mac.')
    }
    return { paper, native: paper.native, view, ink }
}

// Desktop lifetime is shared across all tabs and companion processes. Only
// sends need this lock. Editing and saving stay independent during a quit.
export async function sendFromMac(sheet: Sheet, version: string, base: string,
    app?: { quit(): Promise<boolean>; open(): Promise<void> }, install = exchange) {
    const draft = await saved(sheet)
    check(draft && draft.version === version, changed)
    const lock = join(sheet.home, 'Library/Application Support/Weft/Mac/.send.lock')
    return locked(lock, 'Weft is already sending a page. Wait for it to finish.', async () => {
        // Don't interrupt the desktop for an unsendable or stale draft.
        // A graceful quit may save ink. Re-read both sides under the page
        // lock in sendSheet, including the native index and photo bindings.
        if (app) await prepare(sheet, draft, base)
        const closed = await app?.quit()
        try {
            await sendSheet(sheet, version, install, base)
        } catch (error) {
            // Restore a session we closed only before an exchange. If the
            // outcome is uncertain the user needs both files left alone.
            if (app && closed && await saved(sheet).then(s => !!s && !s.sent, () => false))
                await app.open().catch(() => {})
            throw error
        }
        // Opening an app is independent of the durable receipt. A launch
        // failure must never prompt a second exchange of the same drawing.
        return { opened: app ? await app.open().then(() => true, () => false) : false }
    })
}

export async function sendSheet(sheet: Sheet, version: string, install = exchange, reviewedBase?: string) {
    const { root, doc, page } = sheet
    await change(sheet, version, async (dir, draft) => {
        check(draft, changed)
        const { paper, native, view, ink } = await prepare(sheet, draft, reviewedBase)
        if (install === exchange) await desktop()
        const target = join(root, doc, page + '.rm')
        const record: Handoff = {
            version, archive: randomUUID(), previous: paper.ink.length ? native.hash : null,
            outcome: 'prepared',
        }
        const archive = join(dir, record.archive)
        await mkdir(archive, { mode: 0o700 })
        const slot = join(archive, 'exchange.rm')
        await write(slot, ink)
        if (view.merged || !draft.ancestor) {
            const delivered = encode({ base: view.base, ink: view.ink, overlay: view.overlay },
                await retain(dir, paper), [...native.photos])
            await write(join(archive, 'delivery.json'), delivered)
            record.delivery = digest(delivered)
        }
        await syncDirectory(archive)
        await syncDirectory(dir)
        try { await mkdir(dirname(target), { mode: 0o700 }) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        await directory(dirname(target))
        check((await read(slot)).equals(ink))
        await recordHandoff(dir, record, 'prepared')
        const before = await readPaper(root, doc, page)
        check(before.indexed || before.newerDetails && paper.newerDetails, waiting)
        if (paper.newerDetails) check(before.context === paper.context, changed)
        check(baseOf(before) === view.base, changed)
        await install(slot, target, !!paper.ink.length)
        try {
            await syncDirectory(dirname(target))
            await syncDirectory(archive)
            const after = await readPaper(root, doc, page)
            if (paper.newerDetails) check(after.context === paper.context)
            // Only the native file may change. Filing, reading state and
            // another notebook’s index entry are independent of this send.
            check(baseOf(after, native.hash) === view.base && after.ink.equals(ink))
            check((await handoff(dir, version, draft))?.record.outcome === 'prepared')
        } catch {
            await recordHandoff(dir, record, 'disputed')
            throw new LibraryError(disputed)
        }
        await recordHandoff(dir, record, 'installed')
    })
}
