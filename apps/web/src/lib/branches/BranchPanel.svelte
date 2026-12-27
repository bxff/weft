<script lang="ts">
    import { tick } from 'svelte'
    import { syncUpdate } from '../../../../../device/revisions/offline'
    import { Archive, ArrowLeft, Check, ChevronDown, Eye, GitBranch, History, Pencil, Plus, RefreshCw, Share2, X } from '@lucide/svelte'
    import type { Branches, BranchSummary, Review, Resolution, ShareKey } from '../../../../../device/revisions/branches'
    import { shareLinks } from './link'
    import BranchReview from './BranchReview.svelte'

    let { current, displayed, pages, index, paper, disabled, local, version, relay, perform, changed, templates }: {
        current: BranchSummary | undefined
        displayed: string
        pages: string[]
        index: number
        paper: 'pdf' | 'epub' | undefined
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
    let opened = $state(false)
    let manager = $state.raw<Branches>()
    let rows = $state.raw<BranchSummary[]>([])
    let directoryRevision = ''
    let loaded = $state(false)
    let mainPreviewAt = $state<number>()
    let mainPreviewPage = $state<number>()
    let scope = $state<'all' | 'page' | 'embed'>('all')
    const multiple = $derived(pages.length > 1)
    const archived = $derived(rows.filter(row => row.state !== 'active'))
    const active = $derived(rows.find(row => row.id === current?.id))
    const available = $derived(rows.filter(row => row.state === 'active'))
    const previewAt = $derived(current ? active?.previewAt : mainPreviewAt)
    const previewPage = $derived(current ? active?.previewPage : mainPreviewPage)
    let selected = $state.raw<BranchSummary>()
    let screen = $state<Screen>('list')
    let working = $state(false)
    let error = $state('')
    let stale = $state(false)
    let name = $state('')
    let field = $state<HTMLInputElement>()
    let review = $state.raw<Review>()
    let link = $state.raw<{ access: Role; url: string; embed?: string }>()
    let linkField = $state<HTMLInputElement>()
    let embedField = $state<HTMLInputElement>()
    let copied = $state<'url' | 'embed'>()
    let revoking = $state<Role>()
    const title = $derived(screen === 'create' ? 'Create branch' : screen === 'rename' ? 'Rename branch'
        : screen === 'archive' ? 'Archive branch?' : screen === 'activity' ? 'Recent activity'
        : screen === 'share' ? 'Share notebook' : screen === 'review' ?
            (review?.action === 'merge' ? 'Review changes' : 'Update from Main') : 'Branches')

    function show(next: Screen, row?: BranchSummary) {
        screen = next
        scope = 'all'
        selected = row
        name = row?.name ?? ''
        error = ''
        stale = false
        copied = undefined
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
        if (sharing === 'source') return 'Check that all original pages are visible. Weft can’t share a PDF with layers, attachments or scripts.'
        if (sharing === 'ink') return 'A page contains hidden layers or ink this link can’t share. Check layer visibility or choose another version.'
        if (sharing === 'recovered') return 'A restored page has shapes that can’t be included safely in a preview. Choose another version to share.'
        if ((cause instanceof Error ? cause.message : cause) === 'Branch predates a restored page')
            return 'This branch and Main use different versions of a restored page. Your edits are saved. Start a new branch from Main.'
        if (sharing === 'image') return 'A linked photo is missing or can’t be displayed. Check the photos on this branch.'
        if (sharing === 'embed') return 'Weft couldn’t print this page in full. Check its length, images and template before trying again.'
        if (sharing === 'opacity') return 'Weft can’t embed pages with transparent shapes or groups. Choose another page or version.'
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

    async function execute(work?: (manager: Branches) => Promise<void>, close = false) {
        if (working) return
        working = true
        error = ''
        try {
            await perform(async branches => {
                manager = branches
                // An edit invitation can fail after its private branch has
                // been created. Keep that branch selected for a safe retry.
                try { await work?.(branches) }
                finally {
                    const directory = await branches.directory(!!work || local)
                    rows = directory.rows
                    directoryRevision = directory.revision
                    mainPreviewAt = directory.mainPreviewAt
                    mainPreviewPage = directory.mainPreviewPage
                    loaded = true
                }
            })
            if (close) dialog.close()
            else if (field) await tick().then(() => field?.focus())
        } catch (cause) { error = explain(cause) }
        finally { working = false }
    }

    function open(share = false) {
        loaded = false
        rows = []
        show(share ? 'share' : version ? 'create' : 'list')
        dialog.showModal()
        opened = true
        changed(true)
        void execute()
    }

    function chooseSource(select: HTMLSelectElement) {
        const next = select.value || undefined
        select.value = current?.id ?? ''
        if (next === current?.id) return
        show('share')
        void execute(branches => branches.switch(next))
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
        copied = undefined
        const embed = create && access === 'view' && scope === 'embed'
        const focus = { id: pages[index]!, number: index + 1, total: pages.length, only: access === 'view' && scope !== 'all' }
        void execute(async branches => {
            const selection = embed ? { ...focus, print: (await import('../cover-render')).printNotebookPage } : focus
            const invitation = create ? await branches.share(access, displayed, selection, directoryRevision)
                : await branches.link(access, directoryRevision)
            link = { access, ...shareLinks(invitation, relay) }
            await tick()
            const field = embedField ?? linkField
            field?.select()
        })
    }

    async function copy(kind: 'url' | 'embed') {
        if (!link?.[kind]) return
        error = ''
        const invitation = link
        try {
            await navigator.clipboard.writeText(link[kind])
            if (link === invitation) copied = kind
        } catch {
            if (link !== invitation) return
            const field = kind === 'embed' ? embedField : linkField
            field?.select()
            error = kind === 'embed' ? 'Select and copy the embed code above.' : 'Select and copy the link above.'
        }
    }
</script>

<button class="wf-path-button trigger" class:branch={!!current} disabled={disabled || working}
    aria-haspopup="dialog" aria-label={version ? 'Create branch from this version' : 'Branches'}
    title={current?.name ?? 'Main'} onclick={() => open()}>
    <GitBranch size={15} aria-hidden="true" />
    <span>{version ? 'Create branch' : current?.name ?? 'Main'}</span>
    {#if !version}<ChevronDown size={13} aria-hidden="true" class="max-sm:hidden" />{/if}
</button>
{#if !current || current.state === 'active'}
    <button class="wf-path-button trigger share-trigger" aria-haspopup="dialog" aria-label="Share" aria-hidden={opened}
        title={local ? 'Reconnect to share' : 'Share notebook'} disabled={disabled || working || local} onclick={() => open(true)}>
        <Share2 size={15} aria-hidden="true" /><span>Share</span>
    </button>
{/if}

<dialog bind:this={dialog} class="wf-dialog" class:wide={screen === 'review' && !!review?.pages.length}
    aria-label={title} aria-busy={working} oncancel={event => { if (working) event.preventDefault() }}
    onclose={() => { opened = false; show('list'); changed(false) }}>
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
        {#if branch.links.length}<p class="mt-2">Links to this branch will close. Restoring it keeps them closed.</p>{/if}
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
    {:else if screen === 'share'}
      {#if loaded && (!current || active?.state === 'active')}
        <div class="source">
            {#if version}
                <span>Selected version of Main</span>
            {:else if available.length}
                <label for="share-source">Share from</label>
                <select class="wf-dialog-input" id="share-source" value={current?.id ?? ''} disabled={working || local}
                    onchange={event => chooseSource(event.currentTarget)}>
                    <option value="">Main</option>
                    {#each available as row (row.id)}
                        <option value={row.id}>{row.name}</option>
                    {/each}
                </select>
            {:else}
                <GitBranch size={15} aria-hidden="true" /> Main
            {/if}
        </div>
        <p>No account or password required.</p>
        {#if active?.retained}
            <p class="mt-3" role="alert">A revoked link has edits that couldn’t be verified or synced.
                They’re saved separately and won’t be merged. Retry with the original pages and backgrounds.</p>
            <button class="wf-dialog-button mt-2" disabled={working || local}
                onclick={() => execute(branches => branches.retryEdits())}>Retry saved edits</button>
        {/if}
        {#each ['view', 'edit'] as type}
            {@const access = type === 'view' ? 'view' : 'edit'}
            {@const enabled = active ? active.links.includes(access) : access === 'view' && mainPreviewAt !== undefined}
            <section>
                <h4>{#if access === 'view'}<Eye size={16} /> View only{:else}<Pencil size={15} /> Can edit{/if}</h4>
                {#if access === 'view'}
                    {#if previewAt !== undefined}
                        <p>{previewPage ? 'Page ' + previewPage + ' only' : 'All pages'} · Preview created
                            <time datetime={new Date(previewAt).toISOString()}>{new Date(previewAt).toLocaleString()}</time>.
                            Revoke this link to share a different preview.</p>
                    {:else if enabled}
                        <p>This older link includes future edits. Revoke it to share a fixed preview.</p>
                    {:else}
                        {#if multiple || !paper}
                            <fieldset class="scope" disabled={working || local}>
                                <legend class="sr-only">Pages in the preview</legend>
                                <label><input type="radio" bind:group={scope} value="all" /> {multiple ? 'All pages' : 'Page link'}</label>
                                {#if multiple}
                                    <label><input type="radio" bind:group={scope} value="page" /> This page only</label>
                                {/if}
                                {#if !paper}
                                    <label><input type="radio" bind:group={scope} value="embed" /> Embed this page</label>
                                {/if}
                            </fieldset>
                        {/if}
                        {#if scope === 'embed'}
                            <p>Share a fixed picture of page {index + 1} only. The host and anyone who can read the code get the link and its key.</p>
                        {:else if multiple}
                            <p>{scope === 'page' ? 'Page ' + (index + 1) + ' only.' : 'Opens on page ' + (index + 1) + '.'}
                                Later edits stay private.</p>
                        {:else}
                            <p>Share a preview of this version. Later edits stay private.</p>
                        {/if}
                    {/if}
                {:else}
                    <p>{active ? 'Editors can change every page in this branch.' : 'Weft creates a branch with all pages.'}
                        You choose what to merge into Main.</p>
                {/if}
                {#if revoking === 'edit' && access === 'edit'}
                    <p class="mt-2" role="alert">Editors who are offline won’t be able to send their unsynced edits after you revoke this link.</p>
                {/if}
                <div class="actions">
                    {#if link?.access !== access}
                        <button class="wf-dialog-button" disabled={working || local} onclick={() => disclose(access, !enabled)}>
                            {#if access === 'view' && !enabled && scope === 'embed'}Create embed{:else}{enabled ? 'Show' : 'Create'} {access} link{/if}
                        </button>
                    {:else}
                        <input class="wf-dialog-input" bind:this={linkField} readonly value={link.url}
                            aria-label={access === 'view' ? 'View link' : 'Edit link'} autocomplete="off"
                            spellcheck="false" onfocus={event => event.currentTarget.select()} />
                        <button class="wf-dialog-button" class:primary={!link.embed} disabled={working} onclick={() => copy('url')}>{copied === 'url' ? 'Copied' : 'Copy link'}</button>
                    {/if}
                    {#if enabled}
                        {#if revoking === access}
                            <button class="wf-dialog-button wf-dialog-button--confirm" disabled={working || local}
                                onclick={() => execute(async branches => {
                                    revoking = undefined
                                    await branches.revoke(access, directoryRevision)
                                })}>Confirm revoke</button>
                        {:else}
                            <button class="wf-path-button" disabled={working || local}
                                onclick={() => { link = undefined; revoking = access }}>Revoke {access} link</button>
                        {/if}
                    {/if}
                </div>
                {#if access === 'view' && link?.embed}
                    <p class="fine">Paste this HTML between blank lines in Braid. The host and anyone with the code can view and save the page. Revoking the link won’t erase saved copies.</p>
                    <div class="actions">
                        <input class="wf-dialog-input" bind:this={embedField} readonly value={link.embed}
                            aria-label="Embed code" autocomplete="off" spellcheck="false" onfocus={event => event.currentTarget.select()} />
                        <button class="wf-dialog-button primary" disabled={working} onclick={() => copy('embed')}>{copied === 'embed' ? 'Copied' : 'Copy embed'}</button>
                    </div>
                {/if}
                {#if access === 'edit' && enabled}
                    <div class="actions">
                        <button class="wf-link" disabled={working || local} onclick={() => compare('update')}>Update from Main</button>
                        <button class="wf-link" disabled={working || local} onclick={() => compare('merge')}>Review changes</button>
                    </div>
                {/if}
            </section>
        {/each}
        {#if paper}
            <p class="fine">A one-page preview uses a picture of the page. Sharing all pages includes the PDF.
                {#if paper === 'epub'}The original EPUB stays private.{/if}</p>
        {/if}
        <details class="fine">
            <summary>More about public links</summary>
            <p>Ordinary links can include photos and their metadata. An embed contains only a picture of the page.
                Guests can’t see page names or your private history.</p>
            <p class="mt-2">Ordinary links show blank paper for unavailable templates. Editors can draw and erase on existing pages,
                using up to 64 MiB of your storage. Open their branch to sync edits.</p>
            <p class="mt-2">Revoking a link stops future access. People can keep copies they already received.</p>
        </details>
      {:else if loaded}
        <p role="alert">This branch is no longer active. Return to Branches to choose another.</p>
      {/if}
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
            {#if !current}
                <button class="wf-dialog-button" disabled={working || local || !loaded} onclick={() => show('share')}>
                    <Share2 size={14} />Share
                </button>
            {:else}<small>Syncs to tablet</small>{/if}
        </div>
        {#each available as row (row.id)}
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
    .trigger, .actions, .entry, .choice, .new, header, .wf-dialog-button, h4, .source {
        display: flex; gap: 0.45rem; align-items: center;
    }
    .trigger { flex: 0 1 auto; min-width: 2rem; max-width: 10rem; color: var(--gray-9); }
    .share-trigger { flex: none; color: var(--gray-f); }
    .trigger.branch, .here, .new { color: var(--blue); }
    .trigger span, .choice span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .trigger :global(svg), .choice :global(svg), .choice span:empty { width: 15px; flex: none; }
    dialog { width: min(31rem, calc(100% - 1.5rem)); background: var(--wf-editor-background); }
    dialog.wide { width: min(72rem, calc(100% - 1.5rem)); }
    header { margin: -0.25rem -0.35rem 1rem; }
    h2 { flex: 1; color: var(--gray-f); font-size: 1rem; font-weight: 600; margin-left: 0.35rem; }
    h3 { overflow-wrap: anywhere; }
    h4 { color: var(--gray-f); font-weight: 600; margin-bottom: 0.25rem; }
    .source { color: var(--gray-f); margin-bottom: 0.6rem; }
    .scope { display: flex; flex-wrap: wrap; gap: 0 1.25rem; margin: 0.1rem 0 0.35rem; }
    .scope label { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2rem; color: var(--gray-f); cursor: pointer; }
    .scope input { width: 1rem; height: 1rem; margin: 0; cursor: pointer; accent-color: var(--blue); }
    .source label { white-space: nowrap; }
    .source select { flex: 1; min-width: 0; margin: 0; background: var(--wf-editor-background); }
    section, details { margin-top: 1rem; padding-block: 1rem 0.2rem; border-top: 1px solid var(--gray-3); }
    .entry { justify-content: space-between; min-height: 2.5rem; }
    .choice, .new { min-width: 0; flex: 1; padding: 0.55rem 0.45rem; border-radius: 6px; text-align: left; }
    .new { width: 100%; }
    .choice:enabled:hover, .new:enabled:hover { background: var(--gray-2); }
    .actions { flex-wrap: wrap; margin-top: 0.7rem; }
    .actions input { flex: 1 0 8rem; min-width: 8rem; margin: 0; }
    .actions .wf-link + .wf-link { margin-left: 0.55rem; }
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
    @media (max-width: 399px) {
        .trigger { min-width: 28px; width: 28px; padding: 0; justify-content: center; }
    }
</style>
