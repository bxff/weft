<script lang="ts">
    import { tick } from 'svelte'
    import { syncUpdate } from '../../../../../device/revisions/offline'
    import { Archive, ArrowLeft, Check, ChevronDown, GitBranch, History, Pencil, Plus, RefreshCw, Share2, X } from '@lucide/svelte'
    import type { Branches, BranchSummary, Review, Resolution, ShareKey } from '../../../../../device/revisions/branches'
    import { shareUrl } from './link'
    import BranchReview from './BranchReview.svelte'

    let { current, disabled, local, version, relay, perform, changed, templates }: {
        current: BranchSummary | undefined
        disabled: boolean
        local: boolean
        version: string | undefined
        relay: string
        perform: (work: (manager: Branches) => Promise<void>) => Promise<void>
        changed: (open: boolean) => void
        templates: () => Promise<Uint8Array | undefined>
    } = $props()

    type Role = ShareKey['role']
    type Screen = 'list' | 'create' | 'rename' | 'archive' | 'activity' | 'share' | 'review'
    const descriptions = {
        created: 'Created from Main', renamed: 'Renamed', archived: 'Archived', restored: 'Restored',
        updated: 'Updated from Main', merged: 'Merged into Main', 'shared-view': 'Enabled view link',
        recovered: 'Recovered edits from a revoked link',
        'shared-edit': 'Enabled edit link', 'revoked-view': 'Revoked view link', 'revoked-edit': 'Revoked edit link',
    }
    let dialog: HTMLDialogElement
    let manager = $state.raw<Branches>()
    let rows = $state.raw<BranchSummary[]>([])
    const archived = $derived(rows.filter(row => row.state !== 'active'))
    const active = $derived(rows.find(row => row.id === current?.id))
    let selected = $state.raw<BranchSummary>()
    let screen = $state<Screen>('list')
    let working = $state(false)
    let error = $state('')
    let stale = $state(false)
    let name = $state('')
    let field = $state<HTMLInputElement>()
    let review = $state.raw<Review>()
    let link = $state.raw<{ access: Role; url: string }>()
    let linkField = $state<HTMLInputElement>()
    let copied = $state(false)
    let revoking = $state<Role>()
    const title = $derived(screen === 'create' ? 'Create branch' : screen === 'rename' ? 'Rename branch'
        : screen === 'archive' ? 'Archive branch?' : screen === 'activity' ? 'Recent activity'
        : screen === 'share' ? 'Share branch' : screen === 'review' ?
            (review?.action === 'merge' ? 'Review changes' : 'Update from Main') : 'Branches')

    function show(next: Screen, row?: BranchSummary) {
        screen = next
        selected = row
        name = row?.name ?? ''
        error = ''
        stale = copied = false
        link = revoking = undefined
        if (next !== 'review') review = undefined
        if (next === 'create' || next === 'rename') void tick().then(() => {
            field?.focus()
            field?.select()
        })
    }

    function explain(cause: unknown) {
        const status = (cause as { status?: number })?.status
        stale = status === 412
        if (status === 426) return syncUpdate
        const sharing = (cause as { sharing?: string })?.sharing
        if (sharing === 'source') return 'Sharing requires a notebook or a PDF with all original pages visible. Hidden layers, attachments, scripts and EPUB files aren’t supported.'
        if (sharing === 'ink') return 'A page contains hidden layers or unsupported ink. Make the layers visible before sharing.'
        if (sharing === 'image') return 'A linked photo is missing or can’t be displayed. Check the photos on this branch.'
        if (sharing === 'shape') return 'A shape can’t be shared safely. Check for external links and unsupported formatting.'
        if ((cause as { paper?: boolean })?.paper) return active?.links.includes('edit')
            ? 'A guest edited an earlier page or PDF. Revoke the edit link in Share to keep those edits separate and continue.'
            : 'These edits need the original pages and backgrounds. Restore them before retrying.'
        if (sharing === 'edit') return 'A public edit could not be verified. Revoke the edit link in Share to keep that edit separate and continue.'
        if (cause instanceof Error) {
            if (cause.message === 'Invalid branch name') return 'Enter a branch name up to 80 characters.'
            if (cause.message === 'Branch name taken') return 'Choose a different name. Check archived branches too.'
            if (cause.message === 'Resolve each conflict') return 'Choose which changes to keep on each page.'
        }
        if (stale) return 'The notebook, branch or link changed. Check the latest version and try again.'
        if (status === 507) return 'There isn’t enough storage for this change.'
        if (status === 429) return 'The sharing limit has been reached. Revoke unused links or try again later.'
        if (status === 401 || status === 403) return 'Access changed. Reopen the notebook to check your permissions.'
        if (!navigator.onLine) return 'Reconnect to make this change.'
        return 'Couldn’t confirm this change. Check your connection and reopen Branches to see the latest state.'
    }

    async function execute(work: (manager: Branches) => Promise<void>, close = false) {
        if (working) return
        working = true
        error = ''
        try {
            await perform(async branches => {
                manager = branches
                await work(branches)
                rows = await branches.list(true)
            })
            if (close) dialog.close()
            else if (field) await tick().then(() => field?.focus())
        } catch (cause) { error = explain(cause) }
        finally { working = false }
    }

    function open() {
        rows = []
        show(version ? 'create' : 'list')
        dialog.showModal()
        changed(true)
        void execute(async branches => { rows = await branches.list(local) })
    }

    function nameBranch() {
        void execute(async branches => {
            if (selected) await branches.rename(selected.id, name)
            else await branches.create(name, version)
            show('list')
        }, !selected)
    }

    function compare(action: Review['action']) {
        void execute(async branches => {
            const next = await branches.review(action)
            show('review')
            review = next
        })
    }

    function submit(choices: ReadonlyMap<string, Resolution['choice']>, confirmedPaper: ReadonlySet<string>) {
        const confirmed = review!
        void execute(branches => branches.apply(confirmed, choices, confirmedPaper), true)
    }

    function disclose(access: Role, create: boolean) {
        revoking = link = undefined
        copied = false
        void execute(async branches => {
            const invitation = create ? await branches.share(access) : await branches.link(access)
            link = { access, url: shareUrl(invitation, relay) }
            await tick()
            linkField?.select()
        })
    }

    async function copy() {
        if (!link) return
        error = ''
        try {
            await navigator.clipboard.writeText(link.url)
            copied = true
        } catch {
            linkField?.select()
            error = 'Select and copy the link above.'
        }
    }
</script>

<button class="wf-path-button trigger" class:branch={!!current} disabled={disabled || working}
    aria-haspopup="dialog" aria-label={version ? 'Create branch from this version' : 'Branches'}
    title={current?.name ?? 'Main'} onclick={open}>
    <GitBranch size={15} aria-hidden="true" />
    <span>{version ? 'Create branch' : current?.name ?? 'Main'}</span>
    {#if !version}<ChevronDown size={13} aria-hidden="true" class="max-sm:hidden" />{/if}
</button>

<dialog bind:this={dialog} class="wf-dialog" class:wide={screen === 'review' && !!review?.pages.length}
    aria-label={title} aria-busy={working} oncancel={event => { if (working) event.preventDefault() }}
    onclose={() => { show('list'); changed(false) }}>
    <header>
        {#if screen !== 'list' && !version}
            <button class="wf-editor-icon" aria-label="Back to branches" disabled={working} onclick={() => show('list')}>
                <ArrowLeft size={17} />
            </button>
        {/if}
        <h2>{title}</h2>
        <button class="wf-editor-icon" aria-label="Close branches" disabled={working} onclick={() => dialog.close()}>
            <X size={17} />
        </button>
    </header>

    {#if screen === 'create' || screen === 'rename'}
        {#if screen === 'create'}
            <p>Start from {version ? 'the selected version of Main' : 'Main'}. Branch edits stay off your tablet until you merge.</p>
        {/if}
        <form onsubmit={event => { event.preventDefault(); nameBranch() }}>
            <label for="branch-name">Branch name</label>
            <input id="branch-name" class="wf-dialog-input" maxlength="80" autocomplete="off"
                bind:this={field} bind:value={name} readonly={working} required />
            <div class="wf-dialog-actions">
                <button class="wf-dialog-button primary" disabled={working || local || !name.trim()}>
                    {selected ? 'Save name' : 'Create branch'}
                </button>
            </div>
        </form>
    {:else if screen === 'archive' && selected}
        {@const branch = selected}
        <p>Keep the edits in <strong>{branch.name}</strong> for later. You can restore the branch at any time.</p>
        {#if branch.links.length}<p class="mt-2">All public links will close. Restoring this branch keeps them closed.</p>{/if}
        <div class="wf-dialog-actions">
            <button class="wf-dialog-button primary" disabled={working || local} onclick={() => execute(async branches => {
                await branches.archive(branch.id)
                show('list')
            })}>Archive branch</button>
        </div>
    {:else if screen === 'activity' && selected}
        <h3>{selected.name}</h3>
        {#each selected.activity as event (event.id)}
            <div class="entry">{descriptions[event.kind]}
                <time datetime={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleString()}</time>
            </div>
        {:else}
            <p>No recent activity.</p>
        {/each}
    {:else if screen === 'share' && active}
        <h3>{active.name}</h3>
        <p>Anyone with a link can see all pages and future edits. They can download original photos and PDFs,
            including embedded file information. Main and earlier private history stay private.</p>
        <p class="mt-2">Notebook templates are shared as images and may be scaled. Unavailable templates appear as blank paper. Page names stay private.</p>
        {#if active.retained}
            <p class="mt-3" role="alert">A revoked link has edits that couldn’t be verified or synced.
                They’re saved separately and won’t be merged. Retry with the original pages and backgrounds.</p>
            <button class="wf-dialog-button mt-2" disabled={working || local}
                onclick={() => execute(branches => branches.retryEdits())}>Retry saved edits</button>
        {/if}
        {#each ['view', 'edit'] as type}
            {@const access = type === 'view' ? 'view' : 'edit'}
            {@const enabled = active.links.includes(access)}
            <section>
                <h4>{access === 'view' ? 'View only' : 'Can edit'}</h4>
                <p>{access === 'view' ? 'Readers can view and copy the shared pages.'
                    : 'Editors can draw, erase and change existing pages. Edits use up to 64 MiB of your storage.'}</p>
                {#if revoking === 'edit' && access === 'edit'}
                    <p class="mt-2" role="alert">Editors who are offline won’t be able to send their unsynced edits after you revoke this link.</p>
                {/if}
                <div class="actions">
                    <button class="wf-dialog-button" disabled={working || local} onclick={() => disclose(access, !enabled)}>
                        {enabled ? 'Show' : 'Create'} {access} link
                    </button>
                    {#if enabled}
                        {#if revoking === access}
                            <button class="wf-dialog-button wf-dialog-button--confirm" disabled={working || local}
                                onclick={() => execute(async branches => {
                                    await branches.revoke(access)
                                    revoking = undefined
                                })}>Confirm revoke</button>
                        {:else}
                            <button class="wf-path-button" disabled={working || local}
                                onclick={() => { link = undefined; revoking = access }}>Revoke {access} link</button>
                        {/if}
                    {/if}
                </div>
                {#if link?.access === access}
                    <div class="actions">
                        <input class="wf-dialog-input" bind:this={linkField} readonly value={link.url}
                            aria-label={access === 'view' ? 'View link' : 'Edit link'} autocomplete="off"
                            spellcheck="false" onfocus={event => event.currentTarget.select()} />
                        <button class="wf-dialog-button primary" onclick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
                    </div>
                {/if}
            </section>
        {/each}
        <p class="fine">Updates sync between links while an owner has this branch open.
            Revoking a link stops future access. People can keep copies they already received.</p>
    {:else if screen === 'review' && review && manager}
        {#key review}
            <BranchReview {manager} {review} {templates} {submit} {stale} busy={working || local}
                refresh={() => compare(review!.action)} />
        {/key}
    {:else}
        <button class="new" disabled={working || local} onclick={() => show('create')}>
            <Plus size={16} /> Create branch
        </button>
        <div class="entry">
            <button class="choice" aria-current={!current ? 'true' : undefined} disabled={working || !current}
                onclick={() => execute(branches => branches.switch(undefined, local), true)}>
                {#if !current}<Check size={15} />{:else}<span></span>{/if}
                <strong>Main</strong>
            </button>
            <small>Syncs to tablet</small>
        </div>
        {#each rows.filter(row => row.state === 'active') as row (row.id)}
            {@const here = current?.id === row.id}
            <div class="entry" class:here>
                <button class="choice" disabled={here || working} aria-current={here ? 'true' : undefined}
                    onclick={() => execute(branches => branches.switch(row.id, local), true)}>
                    {#if here}<Check size={15} />{:else}<GitBranch size={15} />{/if}
                    <span>{row.name}</span>
                    {#if row.links.length}<Share2 size={13} aria-label="Shared" />{/if}
                </button>
                <button class="wf-editor-icon" aria-label={'Activity for ' + row.name} title="Activity"
                    disabled={working} onclick={() => show('activity', row)}><History size={15} /></button>
                <button class="wf-editor-icon" aria-label={'Rename ' + row.name} title="Rename branch"
                    disabled={working || local} onclick={() => show('rename', row)}><Pencil size={15} /></button>
                <button class="wf-editor-icon" aria-label={'Archive ' + row.name} title="Archive branch"
                    disabled={working || local} onclick={() => show('archive', row)}><Archive size={15} /></button>
            </div>
            {#if here}
                {#if row.retained}
                    <p class="mt-2">Some guest edits are saved separately. Open Share to retry.</p>
                {/if}
                <div class="actions commands">
                    <button class="wf-dialog-button" disabled={working || local} onclick={() => compare('update')}>
                        <RefreshCw size={14} />Update from Main
                    </button>
                    <button class="wf-dialog-button" disabled={working || local} onclick={() => show('share')}>
                        <Share2 size={14} />Share
                    </button>
                    <button class="wf-dialog-button primary" disabled={working || local} onclick={() => compare('merge')}>
                        Review changes
                    </button>
                </div>
            {/if}
        {/each}
        {#if archived.length}
            <details>
                <summary>Archived branches ({archived.length})</summary>
                {#each archived as row (row.id)}
                    <div class="entry">
                        <span class="min-w-0 flex-1 truncate">{row.name}</span>
                        {#if row.state === 'merged'}<small>Merged</small>{/if}
                        <button class="wf-editor-icon" aria-label={'Activity for ' + row.name} title="Activity"
                            disabled={working} onclick={() => show('activity', row)}><History size={15} /></button>
                        <button class="wf-path-button" disabled={working || local} aria-label={'Restore ' + row.name}
                            onclick={() => execute(branches => branches.restore(row.id))}>Restore</button>
                    </div>
                {/each}
            </details>
        {/if}
    {/if}
    {#if local}<p class="fine">Reconnect to manage branches and public links.</p>{/if}
    {#if error}<p class="mt-3 text-red" role="alert">{error}</p>
    {:else if working}<p class="mt-3" role="status">Checking changes…</p>{/if}
</dialog>

<style>
    .trigger, .actions, .entry, .choice, .new, header, .wf-dialog-button {
        display: flex; gap: 0.45rem; align-items: center;
    }
    .trigger { flex: 0 1 auto; min-width: 2rem; max-width: 10rem; color: var(--gray-9); }
    .trigger.branch, .here, .new { color: var(--blue); }
    .trigger span, .choice span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .trigger :global(svg), .choice :global(svg), .choice span:empty { width: 15px; flex: none; }
    dialog { width: min(31rem, calc(100% - 1.5rem)); background: var(--wf-editor-background); }
    dialog.wide { width: min(72rem, calc(100% - 1.5rem)); }
    header { margin: -0.25rem -0.35rem 1rem; }
    h2 { flex: 1; color: var(--gray-f); font-size: 1rem; font-weight: 600; margin-left: 0.35rem; }
    h3 { overflow-wrap: anywhere; }
    h4 { color: var(--gray-f); font-weight: 600; margin-bottom: 0.25rem; }
    section, details { margin-top: 1rem; padding-block: 1rem 0.2rem; border-top: 1px solid var(--gray-3); }
    .entry { justify-content: space-between; min-height: 2.5rem; }
    .choice, .new { min-width: 0; flex: 1; padding: 0.55rem 0.45rem; border-radius: 6px; text-align: left; }
    .new { width: 100%; }
    .choice:enabled:hover, .new:enabled:hover { background: var(--gray-2); }
    .actions { flex-wrap: wrap; margin-top: 0.7rem; }
    .actions input { flex: 1; min-width: 8rem; margin: 0; }
    .commands { margin: 0.35rem 0 0.8rem 0.4rem; }
    button:enabled, summary { cursor: pointer; }
    summary { margin-bottom: 0.55rem; }
    small, time, .fine { color: var(--gray-8); font-size: 0.8rem; }
    .fine { margin-top: 1rem; }
    button.primary { background: var(--gray-f); color: var(--gray-0); }
    button.primary:enabled:hover { background: var(--gray-c); }
    @media (max-width: 640px) {
        .trigger { width: 2rem; flex: none; }
        .trigger span { display: none; }
        dialog { padding: 1rem; }
    }
</style>
