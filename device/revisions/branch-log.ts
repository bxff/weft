import { EditSet, document_pages } from '../target/revisions/weft_revisions.js'
import { randomKey, Stream, withBlobs } from './stream'
import type { BranchLog, BranchPlan, Frozen, Guard, Resolution } from './branches'
import { publicState, validateIncoming, validateSharedView } from './public-state'

type Journal = Awaited<ReturnType<BranchLog['preview']>>['journal']
type Action = 'merge' | 'update'
export type TemplateSource = {
    prepare(): Promise<void>
    current(): { revision: string | undefined; read: () => Promise<Uint8Array | undefined> }
}
const stale = () => Object.assign(Error('Review the latest changes'), { status: 412 })
const separate = () => Object.assign(Error('Guest edits need their original page and paper'), { sharing: 'edit', paper: true })
const snapshot = (stream: Stream, version = stream.version()): Frozen =>
    ({ stream, version, pin: stream.pin(version), tag: stream.tag })

function guarded(...inputs: Frozen[]): Guard {
    return {
        requestId: randomKey(), revoke: [], expected: inputs.map(({ stream, version, tag }) => {
            if (stream.version() !== version || stream.tag !== tag) throw stale()
            return { stream: stream.scope, tag }
        }),
    }
}

// The Rust log flattens inclusions and retains each writer's original
// priority. Fetch only the chunks required for the selected contributions.
async function imported(target: Stream, source: Frozen, guest = false) {
    const { stream, version } = source
    const ids = target.log.imported(stream.log, version, guest)
    const objects = await stream.objects(ids)
    const batch = new EditSet()
    try {
        withBlobs(objects, blobs => target.log.include(batch, stream.log, version, guest, blobs))
        return batch
    } catch (error) {
        batch.free()
        throw error
    }
}

const receive: BranchLog['receive'] = async (shared, branch, binding) => {
    const input = snapshot(shared), local = snapshot(branch)
    const projection = branch.log.last_projection(shared.log)
    if (!projection) throw Error('Missing owner publication')
    const updates = branch.log.guest_edits(shared.log, input.version)
    if (!updates.length) return
    if (binding) {
        // A delayed save (including a retry after revocation) must never
        // land on a replacement page that happens to use the same ID.
        await branch.originals()
        const content = await shared.read(projection, 'content')
        const pages = content && document_pages(content)
        if (pages?.length !== 1 || pages[0] !== binding.page ||
            branch.log.page_lifetime(binding.page) !== binding.lifetime) throw separate()
    }
    // Check every guest save against the view that produced it, including
    // edits later overwritten by other writers. Private History retains them.
    const assets = new Map<string, string>()
    for (const id of updates) {
        const checked = await validateIncoming(snapshot(shared, id), snapshot(shared, shared.log.before(id)))
        for (const [key, hash] of checked) assets.set(key, hash)
    }
    await validateIncoming(input, snapshot(shared, projection), { assets, local })
    const batch = await imported(branch, input, true)
    if (batch.is_empty()) {
        batch.free()
        throw separate()
    }
    const proposal = await branch.propose(batch, 'guest', local.version)
    // Validate the materialized combination before installing it. A link
    // might already be revoked, so only the recipient needs a write fence.
    const trial = await branch.simulate(proposal)
    let withheld: boolean
    try {
        if (trial.log.pending().some(key => !branch.log.pending().includes(key))) throw Error('Unresolved public edit')
        await validateIncoming(snapshot(trial), local, { assets, local, privateMerge: true })
        withheld = trial.log.guest_edits(shared.log, input.version).length > 0
    } finally { trial.close() }
    await branch.guarded(proposal, guarded(local))
    // Independent edits on the current paper are already safe in the
    // branch. Keep the link and its other receipts until explicitly resolved.
    if (withheld) throw separate()
}

export function ownerBranches(main: Stream, catalogue: Stream, current: () => Stream,
    activate: (stream: Stream, previous?: Stream) => Promise<void>,
    journal: (stream: Stream, version: string, page: string) => Promise<Journal>,
    open: BranchLog['open'], templates?: TemplateSource): BranchLog {
    if (main.connection.guest || main.connection.shared || catalogue.connection.guest ||
        catalogue.connection.shared || main.scope === catalogue.scope) throw Error('Owner access required')

    const authors = new WeakMap<BranchPlan, string>()
    const sent = new WeakMap<Stream, { branch: string; source: string; audience: string; templates: string | undefined }>()
    const allowed = new WeakSet([main])

    async function preview({ stream, version }: Frozen, page: string) {
        const view = await journal(stream, version, page)
        return { journal: view, read: (key: string, signal?: AbortSignal) => stream.read(version, key, signal) }
    }

    async function proposed(plan: BranchPlan, action: Action, choices: Resolution[], submit: boolean) {
        const [from, to] = action === 'merge' ? [plan.branch, plan.main] : [plan.main, plan.branch]
        await Promise.all([to.stream.originals(), from.stream.originals()])
        const batch = await imported(to.stream, from)
        if (choices.length) {
            try {
                // Compute explicit overrides on the automatic merge. A new
                // review gets its own author. Repainting a preview cannot
                // change the IDs ultimately included by this review.
                const author = authors.get(plan) ?? crypto.randomUUID()
                authors.set(plan, author)
                const automatic = await to.stream.simulate(to.stream.prepare(batch.copy(), action, to.version))
                try {
                    const { resolve } = await import('./branch-resolve')
                    await resolve(plan, snapshot(automatic), batch, choices, author)
                } finally { automatic.close() }
            } catch (error) {
                batch.free()
                throw error
            }
        }
        const proposal = submit ? await to.stream.propose(batch, action, to.version)
            : to.stream.prepare(batch, action, to.version)
        return { target: to.stream, proposal }
    }

    return {
        main, catalogue, get current() { return current() },
        async open(key, shared, local) {
            const next = await open(key, shared, local)
            if (next.scope !== key.stream || !!next.connection.shared !== shared || next.connection.guest ||
                next.scope === main.scope || next.scope === catalogue.scope) throw Error('Invalid branch scope')
            if (!shared) allowed.add(next)
            return next
        },
        async switch(stream, previous) {
            if (!allowed.has(stream)) throw Error('Private branch required')
            await activate(stream, previous)
        },
        async version(stream, pin) {
            await stream.originals()
            return stream.log.remember(pin)
        },
        async fork(target, from) {
            if (!allowed.has(target) || target === main || from.stream !== main) throw Error('Invalid branch')
            // The guarded fork checks the empty target tag on the relay and
            // confirms the exact save before the branch enters the directory.
            await main.originals()
            const fresh = snapshot(target)
            if (target.log.count()) throw stale()
            const proposal = target.prepare(main.log.fork(from.version), 'branch')
            await target.guarded(proposal, guarded(fresh))
            target.log.link(main.log)
        },
        preview,
        async inspect(plan, action) {
            const [from, to] = action === 'merge' ? [plan.branch, plan.main] : [plan.main, plan.branch]
            await Promise.all([to.stream.originals(), from.stream.originals()])
            const batch = await imported(to.stream, from)
            if (batch.is_empty()) {
                batch.free()
                return []
            }
            const trial = await to.stream.simulate(to.stream.prepare(batch, action, to.version))
            try {
                const { changes } = await import('./branch-review')
                return await changes(plan.base, plan.main, plan.branch, action, snapshot(trial))
            } finally { trial.close() }
        },
        async result(plan, action, choices, page) {
            const { target, proposal } = await proposed(plan, action, choices, false)
            const trial = await target.simulate(proposal)
            try {
                const input = snapshot(trial)
                const content = await trial.read(input.version, 'content')
                if (!content) throw Error('Missing notebook catalogue')
                if (!document_pages(content).includes(page)) {
                    trial.close()
                    return
                }
                return { ...await preview(input, page), dispose: () => trial.close() }
            } catch (error) {
                trial.close()
                throw error
            }
        },
        async include(plan, action, choices, guard) {
            const { target, proposal } = await proposed(plan, action, choices, true)
            await target.guarded(proposal, guard)
        },
        async project(source, shared, previewVersion, focus, print) {
            const branch = source.stream
            if (!shared.connection.shared || shared.connection.guest || !allowed.has(branch) ||
                (previewVersion === undefined ? branch === main && focus?.embed !== 'live' :
                    !previewVersion || shared.log.count() !== 0))
                throw Error('Invalid publication')
            const prior = sent.get(shared)
            const audience = snapshot(shared)
            await templates?.prepare()
            const paper = templates?.current()
            const unchanged = prior?.branch === branch.scope && prior.source === source.version && prior.templates === paper?.revision
            if (unchanged && prior.audience === audience.version) return
            if (branch.log.guest_edits(shared.log, audience.version).length) throw stale()
            // A second owner browser may have rendered the same templates
            // with a different PNG encoder. Do not republish in a loop.
            if (unchanged && branch.log.current_projection(shared.log)) {
                prior.audience = audience.version
                return
            }
            const selected = previewVersion === undefined ? source : snapshot(branch, previewVersion)
            const state = await publicState(selected, audience, paper?.read, previewVersion !== undefined, focus, print)
            const updates = new Map<string, Uint8Array | null>(state)
            for (const key of shared.keys(audience.version)) if (!state.has(key)) updates.set(key, null)
            const batch = (await shared.edits(updates, audience.version))()
            // A viewer need not learn about an unrelated private removal.
            // Editors may need a new receipt even when the pixels match.
            if (batch.is_empty() && (focus?.embed === 'live' || branch.log.current_projection(shared.log))) batch.free()
            else {
                // Authenticate every mutable publication, including a live
                // view. Only a verified owner projection can be refreshed.
                if (previewVersion === undefined) branch.log.projection(batch)
                const proposal = await shared.propose(batch, 'project', audience.version)
                const trial = await shared.simulate(proposal)
                try {
                    if (trial.log.pending().length) throw Error('Incomplete projection')
                    const version = trial.version()
                    await validateSharedView(trial, version)
                    const actual = await trial.read(version, 'content')
                    if (!actual || JSON.stringify(document_pages(actual)) !== JSON.stringify(document_pages(state.get('content')!)))
                        throw Error('Published pages are out of order')
                } finally { trial.close() }
                if (paper?.revision !== templates?.current().revision) throw stale()
                await shared.guarded(proposal, guarded(source, audience))
            }
            sent.set(shared, { branch: branch.scope, source: source.version, audience: shared.version(), templates: paper?.revision })
        },
        receive,
    }
}
