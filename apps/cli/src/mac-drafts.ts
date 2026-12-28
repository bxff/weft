import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { isPageOverlay } from '../../../packages/sync-engine/src/types'
import { desktop_edit, document_pages, reconcile_overlay } from '../../../device/target/revisions/weft_revisions.js'
import { LibraryError, readPaper, uuid, type MacPaper } from './mac-library'

const digest = (s: Buffer | string) => createHash('sha256').update(s).digest('hex')
const changed = 'The page changed in another window. Refresh to see the saved copy.'
const damaged = 'The local draft could not be verified. Its files are still in Weft’s Mac folder.'
const unsafe = 'Cannot safely access this page. Check the local files and try again.'
const waiting = 'Open reMarkable, run Check sync, then quit the app and refresh Weft.'
export const maxDraftBytes = 112 * 1024 * 1024
type Draft = { base: string; ink: string; overlay: string }
export type Sheet = { root: string; home: string; doc: string; page: string }

export function check(ok: unknown, message = unsafe): asserts ok {
    if (!ok) throw new LibraryError(message)
}

function validate(draft: Draft) {
    check(draft && typeof draft.base === 'string' && /^[a-f0-9]{64}$/.test(draft.base), damaged)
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
    context: string
    receipt: string
    outcome: 'prepared' | 'installed' | 'disputed'
}
const disputed = 'The page changed during handoff. Keep reMarkable closed. Review the saved copies in Weft’s Mac folder.'

async function handoff(dir: string, version: string, ink: string) {
    let record: Handoff
    try { record = JSON.parse((await read(join(dir, 'handoff.json'))).toString()) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw new LibraryError(damaged)
    }
    check(record && typeof record.version === 'string' && /^[a-f0-9]{64}$/.test(record.version), damaged)
    if (record.version !== version) return
    check(typeof record.archive === 'string' && uuid.test(record.archive), damaged)
    if (record.outcome === 'prepared' || record.outcome === 'installed') {
        const archive = join(dir, record.archive)
        try {
            await directory(archive)
            const slot = await read(join(archive, 'exchange.rm')).catch(error => {
                if (error.code !== 'ENOENT') throw error
            })
            if (record.outcome === 'prepared' && slot?.equals(Buffer.from(ink, 'base64'))) return
            if ((slot ? digest(slot) : null) === record.previous) return record
        } catch { /* A missing or inaccessible backup needs review. */ }
    }
    return { ...record, outcome: 'disputed' as const }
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
        const draft: Draft = JSON.parse(raw.toString())
        validate(draft)
        const version = digest(raw)
        const sent = await handoff(dir, version, draft.ink)
        return { ...draft, sent, version: sent ? digest(version + sent.archive) : version }
    } catch { throw new LibraryError(damaged) }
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

function canRecover(paper: MacPaper, draft: Saved) {
    return draft.sent?.context === paper.context && draft.ink === paper.ink.toString('base64') &&
        (draft.sent?.receipt === paper.receipt || paper.indexed)
}

export async function openSheet(sheet: Sheet, readOnly = false) {
    const { root, doc, page } = sheet
    const draft = await saved(sheet)
    if (!readOnly && draft?.sent?.outcome === 'prepared') {
        // Finish a crashed handoff once. A later pickup can legitimately
        // change metadata, so do not compare it to the pre-swap page forever.
        return change(sheet, draft.version, async (dir, active) => {
            check(active?.sent, changed)
            const paper = await readPaper(root, doc, page)
            if (active.sent.outcome === 'prepared') {
                const outcome = canRecover(paper, active) ? 'installed' : 'disputed'
                await recordHandoff(dir, active.sent, outcome)
                active.sent.outcome = outcome
            }
            return describe(paper, active)
        })
    }
    return describe(await readPaper(root, doc, page), draft)
}

function describe(paper: MacPaper, draft?: Saved) {
    const original = paper.ink.toString('base64')
    let overlay = draft?.overlay ?? ''
    let state: 'original' | 'received' | 'waiting' | 'draft' | 'conflict' | 'review' = 'original'
    if (draft) {
        const sent = draft.sent
        if (sent?.outcome === 'disputed' || (sent?.outcome === 'prepared' && !canRecover(paper, draft))) {
            state = 'review'
        } else if (!sent && draft.base === paper.revision) state = 'draft'
        else if (sent && draft.ink === original) state = paper.indexed ? 'received' : 'waiting'
        else {
            state = 'conflict'
            // A later tablet save may already contain our entire drawing.
            // Rebind just the shapes that survived, and only after proving
            // the desktop copy really includes the installed edit.
            if (sent && paper.indexed) {
                const before = Buffer.from(draft.ink, 'base64')
                if (desktop_edit(before, paper.ink)) {
                    const shapes = overlay ? reconcile_overlay(before, paper.ink, Buffer.from(overlay, 'base64')) : Buffer.alloc(0)
                    if (shapes) {
                        overlay = Buffer.from(shapes).toString('base64')
                        state = 'received'
                    }
                }
            }
        }
    }
    const separate = state === 'conflict' || state === 'review'
    return {
        state, indexed: paper.indexed, base: paper.revision, version: draft?.version ?? '',
        content: paper.content.toString('base64'), template: paper.template, pdfHash: paper.pdfHash,
        ink: state === 'draft' ? draft!.ink : original,
        overlay: separate ? '' : overlay,
        other: separate ? draft?.ink : undefined,
    }
}

async function publish(dir: string, name: string, body: Buffer) {
    const temp = join(dir, randomUUID() + '.tmp')
    await write(temp, body)
    await rename(temp, join(dir, name))
    await syncDirectory(dir)
}

export async function saveSheet(sheet: Sheet, version: string, value: Draft) {
    const draft = { base: value.base, ink: value.ink, overlay: value.overlay }
    validate(draft)
    // Do not reread the PDF on pen-up. The base is revalidated before any
    // handoff. A newer desktop drawing leaves this draft available separately.
    return change(sheet, version, async (dir, active) => {
        if (active?.sent) {
            check(active.sent.outcome === 'installed', changed)
            const current = describe(await readPaper(sheet.root, sheet.doc, sheet.page), active)
            check(current.state === 'received' && current.base === draft.base, changed)
        } else if (active) check(active.base === draft.base, changed)
        // A -> B -> A must still invalidate stale tabs and old delivery receipts.
        const body = Buffer.from(JSON.stringify({ ...draft, id: randomUUID() }))
        check(body.length <= maxDraftBytes, 'This draft is too large to save.')
        await publish(dir, 'draft.json', body)
        return { version: digest(body) }
    })
}

export async function archiveSheet(sheet: Sheet, version: string) {
    await change(sheet, version, async (dir, draft) => {
        check(draft, changed)
        check(draft.sent?.outcome !== 'disputed', disputed)
        check(draft.sent?.outcome !== 'prepared', changed)
        check(describe(await readPaper(sheet.root, sheet.doc, sheet.page), draft).state === 'conflict', changed)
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

export async function sendSheet(sheet: Sheet, version: string, install = exchange) {
    const { root, doc, page } = sheet
    await change(sheet, version, async (dir, draft) => {
        check(draft, changed)
        check(!draft.sent, changed)
        const paper = await readPaper(root, doc, page)
        ready(paper, draft.base)
        check(paper.context && paper.receipt)
        const ink = Buffer.from(draft.ink, 'base64')
        check(!paper.ink.equals(ink), 'This drawing is already on the Mac.')
        // ready() checked the desktop files. Let the native catalogue
        // validate the page map, including older notebooks without fileType.
        check(document_pages(paper.content).includes(page) && desktop_edit(paper.ink, ink),
            'Weft can’t send this page safely. Its draft stays on this Mac. Download the .rm file to keep a separate copy.')
        if (draft.overlay) {
            const shapes = Buffer.from(draft.overlay, 'base64')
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
        if (paper.ink.length) await write(join(archive, 'original.rm'), paper.ink)
        await syncDirectory(archive)
        await syncDirectory(dir)
        try { await mkdir(dirname(target), { mode: 0o700 }) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        await directory(dirname(target))
        check((await read(slot)).equals(ink))
        await recordHandoff(dir, record, 'prepared')
        const before = await readPaper(root, doc, page)
        ready(before, draft.base)
        check(before.receipt === record.receipt, waiting)
        await install(slot, target, !!paper.ink.length)
        try {
            await syncDirectory(dirname(target))
            await syncDirectory(archive)
            const after = await readPaper(root, doc, page)
            check(after.context === before.context && after.receipt === before.receipt && after.ink.equals(ink))
            check((await handoff(dir, version, draft.ink))?.outcome === 'prepared')
        } catch {
            await recordHandoff(dir, record, 'disputed')
            throw new LibraryError(disputed)
        }
        await recordHandoff(dir, record, 'installed')
    })
}
