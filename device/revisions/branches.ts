import type { Stream } from './stream'

export type BranchKey = { stream: string; key: string }
type PageBinding = { page: string; lifetime: string }
type RetainedKey = BranchKey & { binding?: PageBinding }
export type ShareFocus = { id: string; number: number; total: number; only: boolean }
export type EmbedMode = 'snapshot' | 'live' | 'edit'
export type PagePrinter = (ink: Uint8Array, photo: (name: string) => Promise<Uint8Array | undefined>,
    signal: AbortSignal, template?: unknown[]) => Promise<import('../../apps/web/src/lib/printed-pdf').PrintedSheet>
export type ShareSelection = ShareFocus & { embed?: EmbedMode }
export type ShareKey = BranchKey & { role: 'view' | 'edit'; generation: 1; token: string }
export type Frozen = { stream: Stream; version: string; pin: string; tag: string }
export type Conflict = { id: string; key: string; path: string[]; label: string; main: string; branch: string }
export type Resolution = Pick<Conflict, 'key' | 'path'> & { choice: 'main' | 'branch' }
export type PageChange = {
    id: string
    name: string
    main: boolean
    branch: boolean
    kind: 'added' | 'removed' | 'changed'
    details?: string[]
    conflicts: Conflict[]
    needsSurvivor?: boolean
    differentPaper?: boolean
}
type Choices = ReadonlyMap<string, Resolution['choice']>
function keepsPage(page: PageChange, choices: Choices) {
    const removal = page.conflicts.find(item => item.path[3] === 'deleted')
    const side = removal && choices.get(removal.id)
    return side && page[side]
}
export function needsPage(pages: PageChange[], choices: Choices) {
    return pages.some(page => page.needsSurvivor) && !pages.some(page => page.needsSurvivor && keepsPage(page, choices))
}
export function needsPaper(page: PageChange, choices: Choices) {
    return !!page.differentPaper && (page.main && page.branch || !!keepsPage(page, choices))
}
export type BranchPlan = { base: Frozen; main: Frozen; branch: Frozen; pages: PageChange[] }
export type Guard = {
    expected: { stream: string; tag: string }[]
    revoke: string[]
    finalize?: { stream: Stream; key: string; value: Uint8Array }
    requestId: string
}

/** Only unlocked owner notebooks can obtain this adapter. Guest notebooks
 * never open a catalogue, even in a browser with a signed-in owner session. */
export interface BranchLog {
    main: Stream
    current: Stream
    catalogue: Stream
    open(key: BranchKey, shared: boolean, local?: boolean | 'fresh'): Promise<Stream>
    switch(stream: Stream, previous?: Stream): Promise<void>
    version(stream: Stream, pin: string): Promise<string>
    fork(target: Stream, from: Frozen): Promise<void>
    inspect(plan: BranchPlan, action: 'merge' | 'update'): Promise<PageChange[]>
    include(plan: BranchPlan, action: 'merge' | 'update', choices: Resolution[], guard: Guard): Promise<void>
    preview(source: Frozen, page: string): Promise<{
        journal: Awaited<ReturnType<import('./client').Notebook['editorPage']>>
        read(key: string, signal?: AbortSignal): Promise<Uint8Array | undefined>
        dispose?(): void
    }>
    result(plan: BranchPlan, action: 'merge' | 'update', choices: Resolution[], page: string):
        Promise<Awaited<ReturnType<BranchLog['preview']>> | undefined>
    project(source: Frozen, shared: Stream, previewVersion?: string, focus?: ShareSelection, print?: PagePrinter): Promise<void>
    receive(shared: Stream, branch: Stream, binding?: PageBinding): Promise<void>
}

type Action = 'merge' | 'update'
type Role = ShareKey['role']
// A timestamp is private directory metadata. Older view links have no
// timestamp and continue receiving live updates until the owner revokes them.
export type StoredLink = ShareKey & { snapshot?: number; focus?: ShareSelection; lifetime?: string }
type State = 'active' | 'archived' | 'merged'
const events = ['created', 'renamed', 'archived', 'restored', 'updated', 'merged',
    'shared-view', 'shared-edit', 'revoked-view', 'revoked-edit', 'recovered'] as const
type Event = { id: string; kind: typeof events[number]; at: number }
type RecordV1 = BranchKey & {
    format: 1
    name: string
    state: State
    base: string
    origin?: 'main' | 'branch'
    links: StoredLink[]
    retained?: RetainedKey[]
    activity: Event[]
}

export type BranchSummary = {
    id: string
    name: string
    state: State
    links: Role[]
    previewAt?: number
    previewPage?: number
    viewEmbed?: 'snapshot' | 'live'
    editEmbed?: true
    editPage?: number
    retained?: number
    activity: Event[]
}
export type Review = { action: Action; branch: BranchSummary; pages: PageChange[] }
type Selection = { catalogue: Frozen; records: RecordV1[]; preview?: StoredLink }
type Prepared = {
    action: Action
    plan: BranchPlan
    sources: Frozen[]
    entry: RecordV1
    requestId: string
    submitted?: string
    applied?: boolean
}
const prefix = 'branch/'
const mainPreview = 'preview/main'
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const decode = new TextDecoder('utf-8', { fatal: true })
const scalar = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value)
const address = (value: unknown): value is string => scalar(value, /^[a-f0-9]{32}$/)
const secret = (value: unknown): value is string => scalar(value, /^[a-f0-9]{64}$/)
const privateKey = (value: unknown): value is string => scalar(value, /^[a-f0-9]{64}(?:\.[a-f0-9]{128}){0,24}$/)
const generations = (key: string) => key.split('.').map(part => part.slice(-64))
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const role = (value: unknown): value is Role => value === 'view' || value === 'edit'
const timestamp = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
const pageId = (id: unknown) => scalar(id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
const focusOf = (focus: unknown): focus is ShareSelection => object(focus) && pageId(focus.id) &&
    typeof focus.number === 'number' && Number.isSafeInteger(focus.number) && focus.number > 0 &&
    typeof focus.total === 'number' && Number.isSafeInteger(focus.total) && focus.total >= focus.number && typeof focus.only === 'boolean' &&
    (focus.embed === undefined || focus.embed === 'snapshot' || focus.embed === 'live' || focus.embed === 'edit')
const isLink = (link: unknown): link is StoredLink => object(link) && address(link.stream) && secret(link.key) &&
    role(link.role) && link.generation === 1 && scalar(link.token, /^weft_share_[a-f0-9]{64}$/) &&
    (link.snapshot === undefined || link.role === 'view' && timestamp(link.snapshot)) &&
    validSelection(link)

function validSelection(link: Record<string, unknown>) {
    const page = link.focus
    if (page === undefined) return link.lifetime === undefined
    if (!object(page)) return false
    // The initial single-page embed used a boolean on an immutable view.
    if (page.embed === true && page.only && link.snapshot !== undefined) page.embed = 'snapshot'
    if (!focusOf(page)) return false
    if (page.embed === 'edit' || page.embed === 'live') {
        return link.role === (page.embed === 'edit' ? 'edit' : 'view') && link.snapshot === undefined &&
            (page.only ? secret(link.lifetime) : link.lifetime === undefined)
    }
    return link.lifetime === undefined && (!(page.only || page.embed) || link.snapshot !== undefined)
}

// Pre-embed clients project the whole branch to every mutable audience.
// They must stop at the directory boundary, even on later syncs. The row
// returns to the original shape when the last such link and any scoped
// edits awaiting recovery are gone.
function directoryFormat(links: StoredLink[], retained?: RetainedKey[]) {
    return links.some(link => link.focus?.embed && link.snapshot === undefined) ||
        retained?.some(item => item.binding) ? 2 : 1
}
const encodeEntry = (entry: RecordV1) => encode({ ...entry, format: directoryFormat(entry.links, entry.retained) })
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
const random = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)))
const keyOf = ({ stream, key }: BranchKey) => ({ stream, key })
const bindingOf = (link: StoredLink) => link.focus?.only && link.lifetime
    ? { page: link.focus.id, lifetime: link.lifetime } : undefined
function retainedKey(item: unknown): RetainedKey {
    if (!object(item) || !address(item.stream) || !secret(item.key)) throw invalid()
    const key = { stream: item.stream, key: item.key }
    const binding = item.binding
    if (binding === undefined) return key
    if (!object(binding) || !pageId(binding.page) || !secret(binding.lifetime)) throw invalid()
    return { ...key, binding: { page: binding.page, lifetime: binding.lifetime } }
}
const newKey = () => ({ stream: random(16), key: random() })
const invalid = () => Error('Invalid branch directory')
const stale = () => Object.assign(Error('Refresh the selection'), { status: 412 })

function nameOf(value: string) {
    const name = value.trim().normalize('NFC')
    if (!name || name.length > 80 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name))
        throw Error('Invalid branch name')
    return name
}

function unique(records: RecordV1[], name: string, except?: string) {
    const key = name.toLowerCase()
    if (key === 'main' || records.some(row => row.stream !== except && row.name.toLowerCase() === key))
        throw Error('Branch name taken')
    return name
}

function readEntry(key: string, bytes?: Uint8Array): RecordV1 {
    if (!bytes) throw invalid()
    const row = JSON.parse(decode.decode(bytes))
    if (!object(row) || !address(row.stream) || key !== prefix + row.stream || !privateKey(row.key) ||
        typeof row.base !== 'string' || !row.base || typeof row.name !== 'string') throw invalid()
    // The first imported drafts predate lifecycle metadata, public links
    // and recent activity. Absent fields always default to private.
    const { format = 1, state = 'active', links = [], activity = [], retained = [], origin = 'main' } = row
    if (origin !== 'main' && origin !== 'branch' ||
        (state !== 'active' && state !== 'archived' && state !== 'merged') || !Array.isArray(links) ||
        links.length > 2 || state !== 'active' && links.length || !Array.isArray(activity) || activity.length > 32 ||
        !links.every(isLink) ||
        new Set(links.map(link => link.role)).size !== links.length ||
        !Array.isArray(retained) || retained.length > 4096 ||
        activity.some(item => !object(item) || !secret(item.id) || !events.some(kind => kind === item.kind) ||
            !timestamp(item.at))) throw invalid()
    const pending = retained.map(retainedKey)
    if (format !== directoryFormat(links, pending)) throw invalid()
    return {
        format: 1, state, name: nameOf(row.name), links, activity, ...(pending.length && { retained: pending }),
        key: row.key, stream: row.stream, base: row.base, origin,
    }
}

function summary(entry: RecordV1): BranchSummary {
    const preview = entry.links.find(link => link.role === 'view')
    const edit = entry.links.find(link => link.role === 'edit')
    return {
        id: entry.stream, name: entry.name, state: entry.state, links: entry.links.map(link => link.role),
        ...(preview?.snapshot !== undefined && { previewAt: preview.snapshot }),
        ...(preview?.focus?.only && { previewPage: preview.focus.number }),
        ...(preview?.focus?.embed && preview.focus.embed !== 'edit' && { viewEmbed: preview.focus.embed }),
        ...(edit?.focus?.embed === 'edit' && { editEmbed: true as const }),
        ...(edit?.focus?.only && { editPage: edit.focus.number }),
        ...(entry.retained?.length && { retained: entry.retained.length }),
        activity: entry.activity.map(event => ({ ...event })),
    }
}

function record(entry: RecordV1, kind: Event['kind'], id = random()) {
    const activity = [{ id, kind, at: Date.now() }, ...entry.activity].slice(0, 32)
    return { ...entry, activity }
}

function frozen(stream: Stream, version = stream.version()): Frozen {
    return { stream, version, tag: stream.tag, pin: stream.pin(version) }
}

function guard(sources: Frozen[], revoke: string[], requestId: string): Guard {
    const expected = sources.map(({ stream, tag, version }) => {
        if (stream.tag !== tag || stream.version() !== version) throw stale()
        return { stream: stream.scope, tag }
    })
    return { expected, revoke, requestId }
}

function displayedLink(selection: Selection, id: string | undefined, access: Role) {
    if (!id) return access === 'view' ? selection.preview : undefined
    const row = find(selection, id)
    return row.state === 'active' ? row.links.find(link => link.role === access) : undefined
}

function find(selection: Selection, id?: string) {
    const row = selection.records.find(entry => entry.stream === id)
    if (!row) throw stale()
    return row
}

async function request(stream: Stream, method: string, value?: unknown) {
    const result = await stream.request('/api/shares', {
        method, credentials: 'omit', redirect: 'error', cache: 'no-store',
        ...(value === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }),
    })
    if (!result.ok) throw Object.assign(Error('Could not check access'), { status: result.status })
    return result.json()
}

async function retry<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() }
    catch (error) {
        if (Number((error as { status?: number })?.status) < 500 || (error as Error)?.name === 'AbortError') throw error
        return operation()
    }
}

export class Branches {
    private reviews = new WeakMap<Review, Prepared>()
    private checkedMain?: string
    private mainLive: boolean | undefined

    constructor(private readonly log: BranchLog, private readonly print?: PagePrinter) {}

    get current() {
        return this.log.current.scope === this.log.main.scope ? undefined : this.log.current.scope
    }

    private async selection(local = false, signal?: AbortSignal): Promise<Selection> {
        const stream = this.log.catalogue
        if (local) await stream.local()
        else await stream.sync(signal)
        const catalogue = frozen(stream)
        const records: RecordV1[] = []
        const ids = new Set([this.log.main.scope, stream.scope])
        const keys = new Set<string>()
        let preview: StoredLink | undefined
        const register = (item: BranchKey) => {
            if (ids.has(item.stream)) throw invalid()
            ids.add(item.stream)
            for (const key of generations(item.key)) {
                if (keys.has(key)) throw invalid()
                keys.add(key)
            }
        }
        for (const key of stream.keys(catalogue.version)) {
            if (key === mainPreview) {
                const value = JSON.parse(decode.decode(await stream.read(catalogue.version, key)))
                if (!object(value) || !isLink(value.link) || value.link.role !== 'view' ||
                    value.format !== directoryFormat([value.link]) ||
                    value.link.snapshot === undefined && value.link.focus?.embed !== 'live')
                    throw invalid()
                preview = value.link
                register(preview)
                continue
            }
            if (!key.startsWith(prefix)) continue
            const row = readEntry(key, await stream.read(catalogue.version, key))
            for (const item of [row, ...row.links, ...row.retained ?? []]) register(item)
            records.push(row)
        }
        if (!local) this.mainLive = preview?.focus?.embed === 'live'
        return { catalogue, records, ...(preview && { preview }) }
    }

    async directory(local = false) {
        const { records, preview, catalogue } = await this.selection(local)
        const rows = records.map(summary).sort((a, b) => (b.activity[0]?.at ?? 0) - (a.activity[0]?.at ?? 0) ||
            a.name.localeCompare(b.name))
        return { rows, mainPreviewAt: preview?.snapshot, mainPreviewPage: preview?.focus?.only ? preview.focus.number : undefined,
            mainEmbed: preview?.focus?.embed, revision: catalogue.version }
    }

    async list(local = false) { return (await this.directory(local)).rows }

    // Resume a private browser outbox without switching the foreground
    // notebook, accepting public edits or publishing changes to a link.
    async resumePending(pending: ReadonlySet<string>, signal: AbortSignal) {
        if (!pending.size) return 0
        let unresolved = pending.size
        let upgrade: unknown
        const { records } = await this.selection(false, signal)
        for (const row of records) {
            if (row.state !== 'active' || !pending.has(row.stream)) continue
            signal.throwIfAborted()
            try {
                const draft = await this.log.open(keyOf(row), false)
                await draft.sync(signal)
                if (!(await draft.cache.pending()).length) unresolved--
            } catch (cause) {
                signal.throwIfAborted()
                if ((cause as { status?: number })?.status === 426) upgrade = cause
            }
        }
        if (upgrade) throw upgrade
        return unresolved
    }

    // Prepare the encrypted changes only. The new key records must be
    // committed with the root envelope, generation and grant closures in
    // one account transaction. Even an empty directory needs a read fence.
    async rotation(rotate: (stream: Stream, key: string) => Promise<string>) {
        const { catalogue, records, preview } = await this.selection()
        const sources = [catalogue]
        const streams: Stream[] = []
        const updates = new Map<string, Uint8Array | null>()
        const revoke: string[] = []
        const used = new Set(records.flatMap(row => [row, ...row.links, ...row.retained ?? []].flatMap(item => generations(item.key))))
        if (preview) {
            used.add(preview.key)
            revoke.push(preview.stream)
            updates.set(mainPreview, null)
        }
        for (const row of records) {
            const draft = await this.log.open(keyOf(row), false)
            await draft.sync()
            for (const link of row.links) {
                if (link.role === 'edit') {
                    try { sources.push(await this.checkLink(link, draft)) }
                    catch (cause) {
                        if ((cause as { sharing?: string })?.sharing !== 'edit') throw cause
                        throw Object.assign(Error('Open “' + row.name +
                            '” and revoke its edit link in Branches → Share before changing keys. Unverified edits will stay separate.'),
                            { pendingDocument: row.stream })
                    }
                }
                revoke.push(link.stream)
            }
            if (row.links.length) await draft.sync()
            const from = frozen(draft)
            const key = await rotate(draft, row.key)
            if (!privateKey(key) || !key.startsWith(row.key + '.') || key.length !== row.key.length + 129 ||
                used.has(key.slice(-64))) throw invalid()
            used.add(key.slice(-64))
            let next: RecordV1 = { ...row, key, links: [] }
            for (const link of row.links) next = record(next, link.role === 'view' ? 'revoked-view' : 'revoked-edit')
            updates.set(prefix + row.stream, encodeEntry(next))
            sources.push(from)
            streams.push(draft)
        }
        const { expected } = guard(sources, revoke, '')
        return { catalogue: catalogue.stream, version: catalogue.version, updates, streams, revoke, expected }
    }

    private async write(selection: Selection, row: RecordV1, sources: Frozen[] = [], revoke: string[] = []) {
        const id = row.activity[0]!.id
        await this.saveDirectory(selection, prefix + row.stream, encodeEntry(row), id, sources, revoke, ({ records }) =>
            records.some(entry => entry.stream === row.stream && entry.activity.some(event => event.id === id)))
    }

    private async saveDirectory(selection: Selection, key: string, value: Uint8Array | null, id: string,
        sources: Frozen[], revoke: string[], committed: (latest: Selection) => boolean) {
        const save = guard([selection.catalogue, ...sources], revoke, id)
        await retry(async () => {
            try {
                await this.log.catalogue.commit(new Map([[key, value]]), { kind: 'branch', guard: save })
            } catch (cause) {
                // A read following a guarded save can fail after the transaction
                // has committed. Confirm this exact event before retrying.
                const confirmed = await this.selection().then(committed, () => false)
                if (!confirmed) throw cause
            }
        })
    }

    async switch(id?: string, local = false) {
        let next = this.log.main
        if (id !== undefined) {
            const row = find(await this.selection(local), id)
            if (row.state !== 'active') throw stale()
            next = await this.log.open(keyOf(row), false, local)
        }
        if (!local) await next.sync()
        await this.log.switch(next)
    }

    async create(value: string | undefined, version?: string, directoryRevision?: string) {
        const previous = this.log.current
        const [selection] = await Promise.all([this.selection(), this.log.main.sync()])
        if (previous !== this.log.current ||
            directoryRevision !== undefined && selection.catalogue.version !== directoryRevision) throw stale()
        if (value === undefined) {
            const taken = new Set(selection.records.map(row => row.name.toLowerCase()))
            value = 'Shared edits'
            for (let suffix = 2; taken.has(value.toLowerCase()); suffix++) value = 'Shared edits ' + suffix
        }
        const name = unique(selection.records, nameOf(value))
        const from = frozen(this.log.main, version)
        const key = newKey()
        const stream = await this.log.open(key, false, 'fresh')
        await this.log.fork(stream, from)
        const row = record({
            ...key, format: 1, state: 'active', name, base: from.pin, activity: [], links: [],
        }, 'created')
        if (previous !== this.log.current) throw stale()
        await this.write(selection, row, [frozen(stream)])
        if (previous !== this.log.current) throw stale()
        await this.log.switch(stream, previous)
        return summary(row)
    }

    async rename(id: string, value: string) {
        const selection = await this.selection()
        const row = find(selection, id)
        const name = unique(selection.records, nameOf(value), id)
        if (row.name !== name) await this.write(selection, record({ ...row, name }, 'renamed'))
    }

    async restore(id: string) {
        const selection = await this.selection()
        const row = find(selection, id)
        if (row.state !== 'active') await this.write(selection, record({ ...row, state: 'active' }, 'restored'))
    }

    async archive(id: string) {
        const selection = await this.selection()
        const row = find(selection, id)
        if (row.state === 'active') {
            const sources = await this.collect(row)
            await this.write(selection, record({ ...row, state: 'archived', links: [] }, 'archived'),
                sources, row.links.map(link => link.stream))
        }
        if (id === this.current) await this.log.switch(this.log.main)
    }

    private async checkLink(link: StoredLink, branch: Stream, signal?: AbortSignal) {
        try {
            const shared = await this.log.open(keyOf(link), true)
            await shared.sync(signal)
            const input = frozen(shared)
            if (link.role === 'edit') await this.log.receive(shared, branch, bindingOf(link))
            return input
        } catch (cause) {
            const issue = cause as { status?: number; name?: string; sharing?: string } | null
            if (link.role !== 'edit' || issue?.sharing === 'edit' || issue?.status || signal?.aborted || cause instanceof TypeError ||
                issue?.name === 'AbortError' || issue?.name === 'TimeoutError') throw cause
            throw Object.assign(Error('Unverified public edits'), { sharing: 'edit' })
        }
    }

    private async collect(row: RecordV1, signal?: AbortSignal) {
        if (row.state !== 'active') throw stale()
        const branch = await this.log.open(keyOf(row), false)
        await branch.sync(signal)
        const shares: Frozen[] = []
        for (const link of row.links) shares.push(await this.checkLink(link, branch, signal))
        if (shares.length) await branch.sync(signal)
        return [frozen(branch), ...shares]
    }

    private async publish(source: Frozen, shared: Stream, link: StoredLink, signal: AbortSignal) {
        signal.throwIfAborted()
        const focus = link.focus?.embed ? link.focus : undefined
        if (focus?.only) {
            await source.stream.originals()
            if (source.stream.log.page_lifetime(focus.id) !== link.lifetime)
                throw Object.assign(Error('The shared page was replaced'), { sharing: 'page' })
        }
        await this.log.project(source, shared, undefined, focus, this.print)
        await shared.sync(signal)
    }

    // Main has no guest writer. Check its encrypted directory once per
    // changed tip, including after reopening the notebook on another device.
    async publishMain(signal: AbortSignal) {
        const main = this.log.main
        // A different owner session can create a live view after this
        // notebook opens. Cache the check for this save, not the session.
        if (this.current || this.checkedMain === main.version()) return
        try {
            const { preview } = await this.selection(false, signal)
            const source = frozen(main)
            if (preview?.focus?.embed === 'live') {
                const { stream } = await this.checkLink(preview, main, signal)
                await this.publish(source, stream, preview, signal)
            }
            this.checkedMain = source.version
        } catch (cause) {
            // A failed refresh must not look like a successful publication
            // or prevent the owner from saving their private edits.
            if (!this.mainLive || signal.aborted || (cause as { sharing?: string })?.sharing) throw cause
            throw Object.assign(Error('Could not update the view link', { cause }), { sharing: 'embed' })
        }
    }

    // An owner bridges independent audiences. Import first so a projection
    // cannot overwrite a guest edit that the owner has not observed.
    async exchange(signal: AbortSignal) {
        const id = this.current
        if (!id) return
        const entry = find(await this.selection(false, signal), id)
        const links = entry.links.filter(link => link.snapshot === undefined)
        if (entry.state !== 'active' || !links.length) return summary(entry)
        const [branch, ...shared] = await this.collect({ ...entry, links }, signal)
        for (const [i, audience] of shared.entries()) await this.publish(branch!, audience.stream, links[i]!, signal)
        return summary(entry)
    }

    async share(access: Role, version?: string, page?: ShareSelection, directoryRevision?: string) {
        if (page !== undefined && (!focusOf(page) || page.embed && (page.embed === 'edit') !== (access === 'edit') ||
            page.only && access === 'edit' && page.embed !== 'edit')) throw stale()
        const focus = page && { id: page.id, number: page.number, total: page.total, only: page.only,
            ...(page.embed && { embed: page.embed }) }
        const snapshot = access === 'view' && focus?.embed !== 'live'
        // Give a new editor their own private working branch. If publication
        // fails, the owner can fix the branch and retry without creating a second one.
        const created = access === 'edit' && !this.current ? await this.create(undefined, version, directoryRevision) : undefined
        const stream = this.log.current
        const id = this.current
        if (created && created.id !== id) throw stale()
        // Creating a branch reads back both guarded saves. Reuse those receipts.
        // For an existing draft check the owner directory before syncing it.
        const [selection] = await Promise.all([this.selection(!!created), !id && stream.sync()])
        if (!created && directoryRevision !== undefined && selection.catalogue.version !== directoryRevision) throw stale()
        const entry = id ? find(selection, id) : undefined
        if (!role(access) || (entry ? entry.state !== 'active' || entry.links.some(link => link.role === access)
            : access !== 'view' || selection.preview)) throw stale()
        // Never pull unseen guest edits into a fixed preview. The relay
        // checks the latest stream inventory while we read the selected version.
        if (id && !created) await stream.sync()
        if (stream !== this.log.current) throw stale()
        const source = frozen(stream)
        // An editor may have the last save's commitment while sync uses
        // the inventory tag for precisely the same set of saves.
        if (!created && !snapshot && focus?.embed && version && source.pin !== stream.pin(version)) throw stale()
        if (focus?.only && !snapshot) await stream.originals()
        const link: StoredLink = {
            ...newKey(), role: access, generation: 1, token: 'weft_share_' + random(),
            ...(snapshot && { snapshot: Date.now() }),
            ...(focus && { focus }),
            ...(focus?.only && !snapshot && { lifetime: stream.log.page_lifetime(focus.id) }),
        }
        const tokenHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(link.token))))
        const pending = random()
        try {
            const grant = await retry(() => request(this.log.main, 'POST', {
                stream: link.stream, role: access, tokenHash, pending, ...(snapshot && { snapshot: true }),
            }))
            if (grant.stream !== link.stream || grant.role !== access || grant.generation !== 1) throw invalid()
            const target = await this.log.open(keyOf(link), true, 'fresh')
            await this.log.project(source, target, snapshot ? version ?? source.version : undefined, focus, this.print)
            if (stream !== this.log.current) throw stale()
            const sources = [source, frozen(target)]
            if (entry) {
                const row = record({ ...entry, links: [...entry.links, link] }, `shared-${access}`, pending)
                await this.write(selection, row, sources)
            } else {
                await this.saveDirectory(selection, mainPreview, encode({ format: directoryFormat([link]), link }), pending, sources, [],
                    latest => latest.preview?.stream === link.stream)
                this.mainLive = focus?.embed === 'live'
                this.checkedMain = source.version
            }
        } catch (cause) {
            // Discard only a still-pending grant. A lost response must not
            // revoke a grant already attached to the encrypted directory.
            await retry(() => request(this.log.main, 'DELETE', { stream: link.stream, pending })).catch(() => {})
            throw cause
        }
        // The read-back can include a second tab's later revoke or replacement.
        // A successful commit alone does not mean this is still the shown link.
        const visible = displayedLink(await this.selection(true), id, access)
        if (stream !== this.log.current || visible?.stream !== link.stream || visible.token !== link.token ||
            visible.key !== link.key) throw stale()
        return link
    }

    // A second owner tab can replace a link in the same role while the
    // dialog is open. Bind disclosure and revocation to the displayed list.
    async link(access: Role, revision?: string) {
        const stream = this.log.current
        const { grants } = await request(this.log.main, 'POST', { list: true })
        // Read the owner directory last. Another browser may have revoked
        // the invitation while the grant list was in flight.
        const selection = await this.selection()
        if (stream !== this.log.current || revision !== undefined && revision !== selection.catalogue.version) throw stale()
        const key = displayedLink(selection, this.current, access)
        if (!key || !Array.isArray(grants) || !grants.some(grant => grant.stream === key.stream &&
            grant.role === key.role && grant.generation === key.generation)) throw stale()
        return key
    }

    async revoke(access: Role, revision?: string) {
        const selection = await this.selection()
        if (revision !== undefined && revision !== selection.catalogue.version) throw stale()
        if (!this.current) {
            if (access !== 'view') throw stale()
            if (!selection.preview) return
            const { stream } = selection.preview
            await retry(() => request(this.log.main, 'DELETE', { stream }))
            await this.saveDirectory(selection, mainPreview, null, random(), [], [], latest => latest.preview?.stream !== stream)
            this.mainLive = false
            return
        }
        const entry = find(selection, this.current)
        const link = entry.links.find(item => item.role === access)
        if (!link) return
        // Close access before attempting to interpret untrusted input. On
        // failure keep the encrypted association for a later recovery attempt.
        await retry(() => request(this.log.main, 'DELETE', { stream: link.stream }))
        const retained = [...entry.retained ?? []]
        if (access === 'edit') {
            const binding = bindingOf(link)
            const closed = { ...keyOf(link), ...(binding && { binding }) }
            try { await this.recover(entry, closed) }
            catch { retained.push(closed) }
        }
        const links = entry.links.filter(item => item !== link)
        await this.write(selection, record({ ...entry, links, retained }, `revoked-${access}`))
    }

    private async recover(entry: RecordV1, link: RetainedKey) {
        const shared = await this.log.open(keyOf(link), true)
        const branch = await this.log.open(keyOf(entry), false)
        await shared.sync()
        await branch.sync()
        await this.log.receive(shared, branch, link.binding)
        await branch.sync()
    }

    async retryEdits() {
        const selection = await this.selection()
        const entry = find(selection, this.current)
        if (entry.state !== 'active') throw stale()
        const retained: RetainedKey[] = []
        let separate: unknown
        for (const link of entry.retained ?? []) {
            try { await this.recover(entry, link) }
            catch (cause) {
                if ((cause as { paper?: boolean })?.paper) separate = cause
                retained.push(link)
            }
        }
        if (retained.length === entry.retained?.length)
            throw separate ?? Object.assign(Error('Unverified public edits'), { sharing: 'edit' })
        await this.write(selection, record({ ...entry, retained }, 'recovered'))
    }

    async review(action: Action): Promise<Review> {
        const selection = await this.selection()
        const entry = find(selection, this.current)
        const [branch, ...shared] = await this.collect(entry)
        const stream = this.log.main
        await stream.sync()
        const main = frozen(stream)
        const basis = entry.origin === 'branch' ? branch!.stream : stream
        const base = frozen(basis, await this.log.version(basis, entry.base))
        const plan: BranchPlan = { base, main, branch: branch!, pages: [] }
        const pages = plan.pages = await this.log.inspect(plan, action)
        const review = { action, pages: structuredClone(pages), branch: summary(entry) }
        this.reviews.set(review, {
            action, plan, sources: [selection.catalogue, main, branch!, ...shared],
            entry, requestId: random(),
        })
        return review
    }

    async preview(review: Review, page: string, side: 'main' | 'branch') {
        const chosen = this.reviews.get(review)
        if (!chosen?.plan.pages.some(item => item.id === page && item[side])) throw stale()
        return this.log.preview(chosen.plan[side], page)
    }

    async result(review: Review, page: string, choices: ReadonlyMap<string, Resolution['choice']>) {
        const prepared = this.reviews.get(review)
        if (!prepared || !prepared.plan.pages.some(item => item.id === page)) throw stale()
        const selected = prepared.plan.pages.flatMap(item => item.conflicts.flatMap(({ id, key, path }) => {
            const choice = choices.get(id)
            return choice ? [{ key, path, choice }] : []
        }))
        return this.log.result(prepared.plan, prepared.action, selected, page)
    }

    async apply(review: Review, choices: ReadonlyMap<string, Resolution['choice']>, confirmedPaper: ReadonlySet<string> = new Set()) {
        const prepared = this.reviews.get(review)
        if (!prepared || !prepared.plan.pages.length) throw stale()
        const { action, plan, entry, sources, requestId } = prepared
        const decisions = plan.pages.flatMap(page => page.conflicts.map(({ id, key, path }) => {
            const choice = choices.get(id)
            if (choice !== 'main' && choice !== 'branch') throw Error('Resolve each conflict')
            return { key, path, choice }
        }))
        if (choices.size !== decisions.length) throw stale()
        if (needsPage(plan.pages, choices)) throw Error('Keep at least one page')
        const backgrounds = plan.pages.filter(page => needsPaper(page, choices)).map(page => page.id)
        if (backgrounds.some(id => !confirmedPaper.has(id))) throw Error('Check annotations against the changed background')
        const signature = JSON.stringify([decisions, backgrounds])
        const merging = action === 'merge'
        const confirmed = async () => {
            const refreshed = await this.selection()
            return find(refreshed, entry.stream).activity.some(event => event.id === requestId)
        }
        if (prepared.submitted !== undefined) {
            if (prepared.submitted !== signature || !prepared.applied && !await confirmed()) throw stale()
            if (merging && this.current === entry.stream) await this.log.switch(this.log.main)
            return
        }
        if (this.current !== entry.stream) throw stale()
        for (const { stream } of sources) await stream.sync()
        const save = guard(sources, [], requestId)
        if (merging) save.revoke = entry.links.map(link => link.stream)
        // The exact selection incorporated by this operation becomes the
        // next common basis. A restored published branch can now distinguish
        // new work on Main from the edits it previously contributed.
        const next = merging ? record({ ...entry, state: 'merged', links: [], base: plan.branch.pin, origin: 'branch' }, 'merged', requestId)
            : record({ ...entry, base: plan.main.pin, origin: 'main' }, 'updated', requestId)
        save.finalize = { stream: this.log.catalogue, key: prefix + entry.stream, value: encodeEntry(next) }
        if (prepared.submitted !== undefined) throw stale()
        prepared.submitted = signature
        try {
            await this.log.include(plan, action, decisions, save)
        } catch (cause) {
            // Merge and metadata share one transaction. Its encrypted activity
            // marker proves success even when the response was lost.
            if (!await confirmed().catch(() => false)) throw cause
        }
        prepared.applied = true
        if (merging) await this.log.switch(this.log.main)
    }
}
