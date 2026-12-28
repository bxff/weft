import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { RmDocument } from '../../../packages/rm-format/src/index'
import { compareVersion } from '../../../packages/sync-engine/src/ops'
import { isPageOverlay, type OverlayDocument, type OverlayShape } from '../../../packages/sync-engine/src/types'
import { desktop_differences, desktop_edit, desktop_merge, desktop_reconcile, document_pages, reconcile_overlay } from '../../../device/target/revisions/weft_revisions.js'
import { LibraryError, pageAddress, readPaper, uuid, type MacPaper } from './mac-library'

const digest = (s: Buffer | string) => createHash('sha256').update(s).digest('hex')
const changed = 'The page changed in another window. Refresh to see the saved copy.'
const damaged = 'The local draft could not be verified. Its files are still in Weft’s Mac folder.'
const unsafe = 'Cannot safely access this page. Check the local files and try again.'
const waiting = 'Open reMarkable, run Check sync, then quit the app and refresh Weft.'
export const maxDraftBytes = 112 * 1024 * 1024
type Draft = { base: string; ink: string; overlay: string }
type Stored = Draft & { format?: 2; ancestor?: string; blank?: string }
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
    if ('blank' in draft) check(draft.format === 2 && draft.ancestor === digest('') && hash(draft.blank), damaged)
    return draft
}

function baseOf(paper: MacPaper, ancestor = paper.native?.hash) {
    return paper.native && ancestor ? digest(JSON.stringify(['mac-draft/2', paper.native.scope, ancestor])) : undefined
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
    context: string
    receipt: string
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
            check(hash(record.context) && hash(record.receipt) && (record.previous === null || hash(record.previous)), damaged)
            // The reviewed merge may differ from the original draft. Keep
            // both, and acknowledge only the exact bytes staged for exchange.
            let delivered = draft
            if ('delivery' in record) {
                const bytes = await read(join(archive, 'delivery.json'))
                check(hash(record.delivery) && digest(bytes) === record.delivery, damaged)
                delivered = decode(bytes)
            }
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
    return { ink, overlay, version }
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
async function change<T>(sheet: Sheet, version: string,
    run: (dir: string, draft?: Saved) => Promise<T>) {
    const dir = await folder(sheet, true)
    check(!busy.has(dir), changed)
    busy.add(dir)
    try {
        const exclusive = process.platform === 'darwin' ? 0x20 : 0 // O_EXLOCK on macOS
        const lock = await open(join(dir, '.lock'), constants.O_CREAT | constants.O_RDWR |
            constants.O_NOFOLLOW | constants.O_NONBLOCK | exclusive, 0o600)
        try {
            const active = await saved(sheet)
            check((active?.version ?? '') === version, changed)
            return await run(dir, active)
        } finally { await lock.close() }
    } finally { busy.delete(dir) }
}

function recordHandoff(dir: string, record: Handoff, outcome: Handoff['outcome']) {
    return publish(dir, 'handoff.json', Buffer.from(JSON.stringify({ ...record, outcome })))
}

async function canRecover(paper: MacPaper, draft: Saved) {
    const receipt = draft.sent
    if (!receipt || draft.ink !== paper.ink.toString('base64')) return false
    if (receipt.context === paper.context && (receipt.receipt === paper.receipt || paper.indexed)) return true
    // Stock can index the exchange and update reading state before the
    // first restart. handoff() already checked the displaced slot and
    // exact delivery. Require independent proof of this v2 predecessor.
    const ancestor = draft.ancestor
    return !!ancestor && paper.indexed && draft.base === baseOf(paper, ancestor) &&
        ancestor === (receipt.previous ?? digest('')) && !!await retained(draft.dir, ancestor)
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
        // Finish a crashed handoff once. A later pickup can legitimately
        // change metadata, so do not compare it to the pre-swap page forever.
        return change(sheet, draft.version, async (dir, active) => {
            check(active?.sent, changed)
            const paper = await load()
            if (active.sent.outcome === 'prepared') {
                const outcome = await canRecover(paper, active) ? 'installed' : 'disputed'
                await recordHandoff(dir, active.sent, outcome)
                active.sent.outcome = outcome
            }
            return describe(paper, active)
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
    if (draft.base === baseOf(paper, draft.ancestor)) return retained(draft.dir, draft.ancestor)
}

function comparison(paper: MacPaper, draft: Saved, prior?: Buffer) {
    const ink = Buffer.from(draft.ink, 'base64')
    const strokes = desktop_differences(ink, paper.ink)
    const shapes = draft.overlay ? JSON.parse(Buffer.from(draft.overlay, 'base64').toString()).shapes.filter(
        (shape: { state: string }) => shape.state === 'live').length as number : 0
    const sameScope = !!draft.ancestor && draft.base === baseOf(paper, draft.ancestor)
    const reason = !draft.ancestor ? 'This older draft has no saved original to compare with the desktop.' :
        !paper.native ? 'A desktop photo could not be verified.' :
        !sameScope ? 'The notebook, page background or photo files have changed.' :
        !paper.indexed ? 'Run Check sync in reMarkable and refresh to compare the indexed page.' :
        !prior ? 'The saved original could not be verified.' :
        'Weft could not safely combine these edits.'
    return {
        reason, shapes, local: strokes?.[0], desktop: strokes?.[1],
        // A matching scope includes the source, page generation and every
        // referenced photo hash. A legacy draft does not have that proof.
        bound: sameScope && paper.indexed && !!prior && desktop_edit(prior, ink),
    }
}

async function describe(paper: MacPaper, draft?: Saved) {
    let ink = paper.ink.toString('base64'), overlay = '', merged = false
    let prior: Buffer | undefined
    let state: 'original' | 'received' | 'waiting' | 'draft' | 'conflict' | 'review' = 'original'
    if (draft) {
        const sent = draft.sent
        state = 'conflict'
        if (sent?.outcome === 'disputed' || (sent?.outcome === 'prepared' && !await canRecover(paper, draft))) {
            state = 'review'
        } else if (sent) {
            const same = draft.ancestor ? draft.base === baseOf(paper, draft.ancestor) : sent.context === paper.context
            if (same && draft.ink === ink) {
                state = paper.indexed ? 'received' : 'waiting'
                overlay = draft.overlay
            } else if (same && paper.indexed && desktop_edit(Buffer.from(draft.ink, 'base64'), paper.ink)) {
                const shapes = rebound(draft, paper.ink)
                if (shapes !== undefined) {
                    overlay = shapes
                    state = 'received'
                }
            }
        } else {
            prior = await original(paper, draft)
            if (prior?.equals(paper.ink)) {
                state = 'draft'
                ink = draft.ink
                overlay = draft.overlay
            } else if (prior && paper.ink.length && paper.indexed) {
                // A missing stock file has no native authors or layers. Only
                // use the exact editor seed retained at the first verified save.
                const base = prior.length ? prior : draft.blank && await retained(draft.dir, draft.blank)
                const joined = base && desktop_merge(base, Buffer.from(draft.ink, 'base64'), paper.ink)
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
    return {
        state, indexed: paper.indexed, base: baseOf(paper) ?? paper.revision, version: draft?.version ?? '',
        content: paper.content.toString('base64'), template: paper.template, pdfHash: paper.pdfHash,
        ink, overlay, merged, missingAssets: !paper.native,
        other: separate ? draft?.ink : undefined,
        otherOverlay: separate ? draft?.overlay : undefined,
        unsent: separate && !draft?.sent,
        comparison: separate && draft ? comparison(paper, draft, prior) : undefined,
    }
}

async function publish(dir: string, name: string, body: Buffer) {
    const temp = join(dir, randomUUID() + '.tmp')
    await write(temp, body)
    await rename(temp, join(dir, name))
    await syncDirectory(dir)
}

async function retain(dir: string, paper: MacPaper) {
    check(paper.native && paper.native.hash === digest(paper.ink))
    return retainBytes(dir, paper.ink)
}

async function retainBytes(dir: string, bytes: Buffer) {
    const hash = digest(bytes)
    const name = hash + '.rm'
    const path = join(dir, name)
    try { check((await read(path)).equals(bytes), damaged) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await publish(dir, name, bytes)
    }
    return hash
}

function encode(draft: Draft, ancestor: string, blank?: string) {
    const body = Buffer.from(JSON.stringify({ ...draft, format: 2, ancestor, blank, id: randomUUID() }))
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
    const overlay = (value: string): OverlayDocument =>
        value ? JSON.parse(Buffer.from(value, 'base64').toString()) : { shapes: [] }
    const prior = overlay(previous.overlay)
    const next = overlay(proposed.overlay)
    const shapes = new Map(next.shapes.map(shape => [shape.shapeId, shape]))
    for (const shape of next.shapes) {
        const deleted = next.tombstones?.[shape.shapeId]
        check(!deleted || compareVersion(shape.version, deleted) > 0, message)
    }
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
}

export async function saveSheet(sheet: Sheet, version: string, value: Draft, opened?: MacPaper) {
    const draft = { base: value.base, ink: value.ink, overlay: value.overlay }
    validate(draft)
    return change(sheet, version, async (dir, active) => {
        let ancestor = active?.ancestor
        let blank = active?.blank
        // Only a first save, rebase or generation change needs the desktop
        // snapshot. Keep ordinary pen-up independent of the PDF and index.
        if (!ancestor || active?.sent || active?.base !== draft.base) {
            // A received page is also a new ancestor. The tablet may have
            // appended again after we opened that exact indexed generation.
            // describe still checks pickup and send always rereads stock.
            const paper = opened && baseOf(opened) === draft.base ? opened :
                await readPaper(sheet.root, sheet.doc, sheet.page)
            check(paper.native?.address === pageAddress(sheet.root, sheet.doc, sheet.page) && baseOf(paper) === draft.base, changed)
            if (active) {
                const current = await describe(paper, active)
                if (active.sent) check(active.sent.outcome === 'installed' && current.state === 'received', changed)
                else check(current.state === 'draft' || current.state === 'received', changed)
                preflight(current, draft)
                await write(join(dir, randomUUID() + '.json'), active.raw)
            } else preflight({ ink: paper.ink.toString('base64'), overlay: '' }, draft)
            ancestor = await retain(dir, paper)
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
            preflight(active, draft)
        }
        // A -> B -> A must still invalidate stale tabs and old delivery receipts.
        const body = encode(draft, ancestor, blank)
        await publish(dir, 'draft.json', body)
        return { version: digest(body) }
    })
}

export async function archiveSheet(sheet: Sheet, version: string, reviewedBase?: string) {
    await change(sheet, version, async (dir, draft) => {
        check(draft, changed)
        check(draft.sent?.outcome !== 'disputed', disputed)
        check(draft.sent?.outcome !== 'prepared', changed)
        const view = await describe(await readPaper(sheet.root, sheet.doc, sheet.page), draft)
        check(view.state === 'conflict' && (!reviewedBase || reviewedBase === view.base), changed)
        await rename(join(dir, 'draft.json'), join(dir, randomUUID() + '.json'))
        await syncDirectory(dir)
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
    "  if ($.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.remarkable.desktop').count) return 'open'",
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

function ready(paper: MacPaper, base: string) {
    check(paper.indexed, waiting)
    check(paper.revision === base, 'The original changed in reMarkable. Refresh to review both copies.')
}

export async function sendSheet(sheet: Sheet, version: string, install = exchange, reviewedBase?: string) {
    const { root, doc, page } = sheet
    await change(sheet, version, async (dir, draft) => {
        check(draft, changed)
        check(!draft.sent, changed)
        const paper = await readPaper(root, doc, page)
        check(paper.indexed, waiting)
        const view = await describe(paper, draft)
        const expected = reviewedBase ?? (draft.ancestor ? draft.base : draft.base === paper.revision ? view.base : undefined)
        check(view.state === 'draft' && view.base === expected, 'The original changed in reMarkable. Refresh to review both copies.')
        check(paper.context && paper.receipt)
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
        if (install === exchange) await desktop()
        const target = join(root, doc, page + '.rm')
        const record: Handoff = {
            version, archive: randomUUID(), previous: paper.ink.length ? digest(paper.ink) : null,
            context: paper.context, receipt: paper.receipt, outcome: 'prepared',
        }
        const archive = join(dir, record.archive)
        await mkdir(archive, { mode: 0o700 })
        const slot = join(archive, 'exchange.rm')
        await write(slot, ink)
        if (view.merged || !draft.ancestor) {
            const delivered = encode({ base: view.base, ink: view.ink, overlay: view.overlay }, await retain(dir, paper))
            await write(join(archive, 'delivery.json'), delivered)
            record.delivery = digest(delivered)
        }
        if (paper.ink.length) await write(join(archive, 'original.rm'), paper.ink)
        await syncDirectory(archive)
        await syncDirectory(dir)
        try { await mkdir(dirname(target), { mode: 0o700 }) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        await directory(dirname(target))
        check((await read(slot)).equals(ink))
        await recordHandoff(dir, record, 'prepared')
        const before = await readPaper(root, doc, page)
        ready(before, paper.revision)
        check(before.context === record.context && before.receipt === record.receipt, waiting)
        await install(slot, target, !!paper.ink.length)
        try {
            await syncDirectory(dirname(target))
            await syncDirectory(archive)
            const after = await readPaper(root, doc, page)
            check(after.context === before.context && after.receipt === before.receipt && after.ink.equals(ink))
            check((await handoff(dir, version, draft))?.record.outcome === 'prepared')
        } catch {
            await recordHandoff(dir, record, 'disputed')
            throw new LibraryError(disputed)
        }
        await recordHandoff(dir, record, 'installed')
    })
}
