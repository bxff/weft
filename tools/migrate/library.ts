// Offline conversion. Only sealed journals go in the cache. The recovery
// file, kept separately, opens the directory and each notebook it contains.
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Action, Changes, History, Vault, read_directory, type Templates } from '../../device/target/revisions/weft_revisions.js'
import { newNotebookKey } from '../../device/revisions/client'
import { json, record } from './history'

export type Item = {
    document: string
    excluded?: true
    trashed_by?: string[]
    metadata: string
    book?: { content: Uint8Array; source?: string; rendered?: string; history: Iterable<string> }
}

const bridge = resolve(import.meta.dir, '../../device/target/release/examples/bridge')

async function convert(relay: string, cache: string, { book, ...entry }: Item) {
    const { document, metadata } = entry
    if (!book) return entry
    const key = newNotebookKey(relay)
    let kind: string
    try { kind = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(book.content)).fileType }
    catch { throw Error('Invalid notebook catalogue') }
    // The bridge checks every ink file and rejects a missing source.
    // Keep the original catalogue bytes for the tablet's enrollment.
    if (kind === undefined || kind === '') kind = 'notebook'
    const proc = Bun.spawn([bridge, '--prepare-initial'], {
        env: { WEFT_RELAY: relay, WEFT_CACHE: join(cache, key.library), WEFT_KEY_FILE: '-',
            ...(book.source ? { WEFT_SOURCE: book.source } : {}),
            ...(book.rendered ? { WEFT_RENDERED_PDF: book.rendered } : {}) },
        stdin: 'pipe', stderr: 'inherit',
    })
    try {
        const send = async (line: string) => {
            proc.stdin.write(line)
            await proc.stdin.flush()
        }
        await send(JSON.stringify({ version: 1, ...key, document, revision: null }) + '\n')
        await send(record([['metadata', Buffer.from(metadata)], ['content', book.content]]))
        for (const save of book.history) await send(save)
        await send('[]\n')
        await proc.stdin.end()
        const revision = (await new Response(proc.stdout).text()).trim()
        if (await proc.exited !== 0 || !/^[a-f0-9]{64}$/.test(revision)) throw Error('Notebook conversion failed')
        return { ...entry, book: { library: key.library, key: key.key, kind, revision } }
    } finally {
        if (proc.exitCode === null) proc.kill()
        await proc.exited
    }
}

function sync(dir: string) {
    const fd = openSync(dir, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
}

function save(path: string, bytes: Uint8Array) {
    const fd = openSync(path, 'wx', 0o600)
    try {
        try {
            writeFileSync(fd, bytes)
            fsyncSync(fd)
        } finally { closeSync(fd) }
        sync(dirname(path))
    } catch (error) {
        unlinkSync(path)
        throw error
    }
}

export async function prepare(relay: string, cache: string, file: string, items: Iterable<Item> | AsyncIterable<Item>,
    templates?: Templates, originals?: () => Uint8Array) {
    const key = newNotebookKey(relay)
    // The output directory must be new. Its key must live elsewhere.
    realpathSync(dirname(file))
    if (lstatSync(file, { throwIfNoEntry: false })) throw Error('Recovery file already exists')
    const archive = file + '.originals'
    if (originals && lstatSync(archive, { throwIfNoEntry: false })) throw Error('Originals file already exists')
    // Only roll back the cache and companion we created. The recovery key
    // is the last publication, after every notebook and the archive verify.
    mkdirSync(cache, { mode: 0o700 })
    let published = false
    try {
        const companion = originals?.()
        const revision = await build(key, cache, items, templates)
        if (companion) {
            save(archive, companion)
            published = true
        }
        save(file, json({ version: 2, ...key, revision }))
        return revision
    } catch (error) {
        if (published) unlinkSync(archive)
        rmSync(cache, { recursive: true, force: true })
        throw error
    }
}

async function build(key: ReturnType<typeof newNotebookKey>, cache: string, items: Iterable<Item> | AsyncIterable<Item>, templates?: Templates) {
    const entries = []
    for await (const item of items) entries.push(await convert(key.relay, cache, item))
    if (!entries.length) throw Error('Empty library')
    entries.sort((a, b) => a.document < b.document ? -1 : a.document > b.document ? 1 : 0)
    const bytes = json(entries)
    read_directory(bytes, key.library)
    const log = new History(Vault.from_hex(key.library, key.key))
    try {
        const change = new Changes()
        change.put('directory', undefined, bytes)
        const paper = templates?.finish()
        if (paper) change.put('templates', undefined, paper)
        const packet = log.prepare(key.library, 'new', Action.Edit, '', change)
        const revision = Vault.id(packet)
        log.receive(key.library, 'new', revision, packet)
        if (log.directory_head(revision) !== revision) throw Error('Invalid library')
        save(join(cache, 'directory'), packet)
        sync(dirname(cache))
        return revision
    } finally {
        log.free()
    }
}
