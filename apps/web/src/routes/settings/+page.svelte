<script lang="ts">
    import { onMount } from 'svelte'
    import { apiBase, connection, setCloudUrl, isSelfHosted, docsUrl, watchRelayChange, clerkPublishableKey } from '$lib/settings'
    import { libraryCacheScope } from '$lib/library-cache'
    import { clerkEnabled, currentUserLabel, ensureClerk, signIn, signOut } from '$lib/auth'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import AccountDataControls from '$lib/components/AccountDataControls.svelte'
    import CreemBilling from '$lib/components/CreemBilling.svelte'

    let selfHost = $state(false)
    let serverUrl = $state('')
    let userLabel = $state<string | null>(null)
    let saved = $state(false)
    const loadBillingPreview = import.meta.env.DEV && import.meta.env.PUBLIC_WEFT_BILLING_PREVIEW === '1'
        ? () => import('$lib/components/WeftPlusBilling.svelte')
        : undefined

    let seenLabel: string | null = null

    onMount(() => {
        selfHost = isSelfHosted()
        serverUrl = selfHost ? connection().cloudUrl : ''
        void refreshUser()
        if (clerkEnabled()) {
            void ensureClerk().then((clerk) =>
                clerk?.addListener(() => {
                    void onClerkChange()
                }),
            )
        }
    })

    async function refreshUser() {
        userLabel = await currentUserLabel()
        seenLabel = userLabel
    }

    // On an identity switch (login as a different user, no explicit sign-out) the
    // browser still holds the previous account's cached doc list + label and
    // paints from it, so purge those and reload. A token refresh (same label)
    // just updates; sign-out (label null) is handled by signOut().
    async function onClerkChange() {
        const label = await currentUserLabel()
        refreshSyncScope()
        if (seenLabel !== null && label !== null && label !== seenLabel) {
            try {
                localStorage.removeItem('weft-docs-cache')
                localStorage.removeItem('weft-user-label')
            } catch {
                // best-effort
            }
            location.reload()
            return
        }
        seenLabel = label
        userLabel = label
    }

    // File availability and usage are separate: the bytes recorded for a
    // document do not prove that the relay still has its source file.
    interface DocUsage {
        doc: string
        blobBytes: number
        opsBytes: number
        snapshotBytes: number
        totalBytes: number
    }
    interface ClassUsage {
        bytes: number
        limit: number
    }
    interface UsageBreakdown {
        docs: DocUsage[]
        created: ClassUsage
        sources: ClassUsage
        availableSources?: string[]
    }
    let usage = $state<UsageBreakdown | null>(null)
    let syncLoad = $state<'loading' | 'ready' | 'error'>('loading')
    let syncLoadAttempt = $state(0)
    let reports = $state<{ tag: string; message: string; source: string }[]>([])
    // Selective sync: docs/folders kept off the cloud.
    let allDocs = $state<{ id: string; name: string; type: string; parent?: string }[]>([])
    let excluded = $state<Set<string>>(new Set())
    let exclusionsBusy = $state(false)
    let exclusionSaveFailed = $state(false)
    interface SyncContext {
        relay: string
        scope: string | null
        controller: AbortController
    }
    let syncContext: SyncContext | undefined

    function syncContextCurrent({ relay, scope, controller }: SyncContext): boolean {
        return !controller.signal.aborted && relay === apiBase() && scope === libraryCacheScope()
    }

    function refreshSyncScope() {
        if (!syncContext || syncContext.controller.signal.aborted || syncContextCurrent(syncContext)) return
        syncContext.controller.abort()
        syncLoadAttempt++
    }

    // tree shape + per-doc sizes for the selective-sync list
    const parentsOf = $derived(new Map(allDocs.map((d) => [d.id, d.parent])))
    const childrenOf = $derived.by(() => {
        const m = new Map<string, typeof allDocs>()
        for (const d of allDocs) {
            const p = d.parent && parentsOf.has(d.parent) ? d.parent : ''
            const list = m.get(p) ?? []
            list.push(d)
            m.set(p, list)
        }
        for (const list of m.values())
            list.sort(
                (a, b) =>
                    (a.type === 'folder' ? 0 : 1) - (b.type === 'folder' ? 0 : 1) ||
                    a.name.localeCompare(b.name),
            )
        return m
    })
    const sizeOf = $derived(
        new Map((usage?.docs ?? []).map((d) => [d.doc, d.totalBytes])),
    )
    const availableSources = $derived(
        Array.isArray(usage?.availableSources) ? new Set(usage.availableSources) : null,
    )
    function exclusionLabel(id: string): string | null {
        if (excluded.has(id)) return 'Excluded from sync'
        if (!excluded.size) return null
        const seen = new Set([id])
        let parent = parentsOf.get(id)
        while (parent && parent !== 'trash' && !seen.has(parent)) {
            if (excluded.has(parent)) return 'Excluded by folder'
            seen.add(parent)
            parent = parentsOf.get(parent)
        }
        return null
    }
    const selectedPdfs = $derived(allDocs.filter(d => d.type === 'pdf' && !exclusionLabel(d.id)))
    const availablePdfs = $derived(selectedPdfs.filter(d => availableSources?.has(d.id)).length)
    function sourceLabel(d: { id: string; type: string }): string | null {
        if (d.type !== 'pdf' && d.type !== 'epub') return null
        const kind = d.type === 'pdf' ? 'PDF' : 'Preview'
        if (!availableSources) return `${kind} status unknown`
        return `${kind} ${availableSources.has(d.id) ? 'available' : 'unavailable'}`
    }
    // folders show the total of everything inside them
    function treeSize(id: string): number {
        let n = sizeOf.get(id) ?? 0
        for (const c of childrenOf.get(id) ?? []) n += treeSize(c.id)
        return n
    }
    // a folder whose subtree is only partly synced shows an indeterminate checkbox
    function partiallyExcluded(id: string): boolean {
        if (excluded.has(id)) return false
        const kids = childrenOf.get(id) ?? []
        return kids.some(
            (k) => excluded.has(k.id) || (k.type === 'folder' && partiallyExcluded(k.id)),
        )
    }
    // folders start collapsed so the tree stays small; click the chevron
    let expanded = $state<Set<string>>(new Set())
    function toggleExpanded(id: string) {
        const next = new Set(expanded)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        expanded = next
    }
    async function toggleExcluded(event: MouseEvent, id: string) {
        // Show the last acknowledged preference, not the browser's default toggle.
        event.preventDefault()
        const context = syncContext
        if (exclusionsBusy || syncLoad !== 'ready' || !context?.scope || !syncContextCurrent(context)) return
        const next = new Set(excluded)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        exclusionsBusy = true
        exclusionSaveFailed = false
        try {
            const { authHeaders } = await import('$lib/authedAsset')
            const headers = await authHeaders(context.relay)
            if (!syncContextCurrent(context)) return
            const r = await fetch(`${context.relay}/api/sync-exclusions`, {
                method: 'PUT',
                headers: { ...headers, 'content-type': 'application/json' },
                body: JSON.stringify({ docs: [...next] }),
                signal: AbortSignal.any([context.controller.signal, AbortSignal.timeout(15_000)]),
            })
            const receipt = r.ok ? (await r.json()) as { ok?: unknown } | null : null
            if (receipt?.ok !== true) throw new Error('Save failed')
            if (syncContextCurrent(context)) excluded = next
        } catch {
            if (syncContextCurrent(context)) exclusionSaveFailed = true
        } finally {
            if (syncContextCurrent(context)) exclusionsBusy = false
            else refreshSyncScope()
        }
    }
    const storageFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
    const formatSize = (bytes: number) => bytes >= 1024 ** 3
        ? `${storageFormat.format(bytes / 1024 ** 3)} GB`
        : `${storageFormat.format(bytes / 1024 ** 2)} MB`

    $effect(() => {
        if (!userLabel) return
        syncLoadAttempt
        const controller = new AbortController()
        const context = { relay: apiBase(), scope: libraryCacheScope(), controller }
        syncContext = context
        watchRelayChange(refreshSyncScope, controller.signal)
        window.addEventListener('storage', refreshSyncScope, { signal: controller.signal })
        void loadSyncSettings(context)
        return () => {
            controller.abort()
            syncContext = undefined
        }
    })

    async function loadSyncSettings(context: SyncContext) {
        syncLoad = 'loading'
        usage = null
        reports = []
        exclusionsBusy = false
        exclusionSaveFailed = false
        const { relay, controller: { signal } } = context
        try {
            const { authHeaders } = await import('$lib/authedAsset')
            const headers = await authHeaders(relay)
            // A cold Clerk session can establish its scope during this token read.
            if (!syncContextCurrent(context)) return refreshSyncScope()
            if (!context.scope) throw new Error('No active sync session')
            async function request<T>(path: string): Promise<T> {
                const response = await fetch(relay + path, {
                    headers,
                    cache: 'no-store',
                    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
                })
                if (!response.ok) throw new Error(`Sync settings request failed (${response.status})`)
                return await response.json() as T
            }

            // Sizes and device reports are useful even on their own. Neither
            // should block the notebook/exclusion controls.
            function optional<T>(path: string, apply: (body: T) => void) {
                void request<T>(path).then(body => {
                    if (syncContextCurrent(context)) apply(body)
                }).catch(() => {})
            }
            optional<UsageBreakdown>('/api/usage/breakdown?include=source-availability', body => {
                usage = body
            })
            optional<{ reports: typeof reports }>('/api/telemetry/failures', body => { reports = body.reports ?? [] })

            const [{ documents }, exclusions] = await Promise.all([
                request<{ documents: typeof allDocs }>('/api/documents'),
                request<{
                    docs: string[]
                    info?: { id: string; name: string | null; type: string | null; parent: string | null }[]
                }>('/api/sync-exclusions'),
            ])
            if (!syncContextCurrent(context)) return refreshSyncScope()

            // Excluded documents disappear from the cloud list, but users
            // still need their remembered rows to enable sync again.
            const have = new Set(documents.map(d => d.id))
            const remembered = (exclusions.info ?? []).filter(d => !have.has(d.id)).map(d => ({
                id: d.id,
                name: d.name ?? '(excluded)',
                type: d.type ?? 'notebook',
                parent: d.parent ?? '',
            }))
            if (!Array.isArray(exclusions.docs) || exclusions.docs.some(id => typeof id !== 'string')) {
                throw new Error('Invalid sync exclusion list')
            }
            const nextExcluded = new Set(exclusions.docs)
            allDocs = [...documents, ...remembered]
            excluded = nextExcluded
            syncLoad = 'ready'
        } catch {
            if (syncContextCurrent(context)) syncLoad = 'error'
            else refreshSyncScope()
        }
    }

    function save() {
        // empty override = use the hosted default; a URL = self-host
        setCloudUrl(selfHost ? serverUrl : '')
        saved = true
        // transport singleton is constructed from settings at startup
        setTimeout(() => location.reload(), 300)
    }
</script>

<div class="mx-auto grid min-h-screen max-w-[1280px] grid-cols-1 grid-rows-[min-content_auto_min-content] gap-4 p-4">
    <SiteHeader />

  <main class="settings">
    <h1>Settings</h1>

    <section class="settings-section" aria-labelledby="account-heading">
        <h2 id="account-heading">Account</h2>
        {#if clerkEnabled()}
            {#if userLabel}
                <div class="setting-row compact-row">
                    <div>
                        <h3 class="setting-label">Signed in as</h3>
                        <p class="setting-detail [overflow-wrap:anywhere]">{userLabel}</p>
                    </div>
                    <button type="button" class="setting-action" onclick={() => void signOut().then(refreshUser)}>
                        Sign out
                    </button>
                </div>
                {#if loadBillingPreview && clerkPublishableKey().startsWith('pk_test_')}
                    {#await loadBillingPreview() then { default: BillingPreview }}
                        <BillingPreview />
                    {/await}
                {:else}
                    <CreemBilling onPlanChange={() => { syncLoadAttempt++ }} />
                {/if}
                <AccountDataControls />
            {:else}
                <div class="setting-row">
                    <p class="setting-detail">Sign in to sync your reMarkable notebooks and open them in any browser.</p>
                    <button type="button" class="setting-action" onclick={() => void signIn()}>Sign in with Google</button>
                </div>
            {/if}
        {:else}
            <!-- Self-host: shared-password session (no Clerk). -->
            {#if userLabel}
                <div class="setting-row">
                    <p class="setting-detail">Signed in to your self-hosted server.</p>
                    <button type="button" class="setting-action" onclick={() => void signOut().then(refreshUser)}>Sign out</button>
                </div>
            {:else}
                <div class="setting-row">
                    <p class="setting-detail">Log in with the shared password set on your Weft server.</p>
                    <a href="/login" class="setting-action">Log in</a>
                </div>
            {/if}
        {/if}
    </section>

    <section class="settings-section" aria-labelledby="tablet-heading">
        <h2 id="tablet-heading">Your tablet</h2>
        <div class="setting-row compact-row">
            <div>
                <h3 class="setting-label">Pair a tablet</h3>
                <p class="setting-detail">Sync your reMarkable notebooks with Weft.</p>
            </div>
            <a href="/install" class="setting-action">View setup</a>
        </div>
        <div class="setting-row compact-row">
            <div>
                <h3 class="setting-label">Paired devices</h3>
                <p class="setting-detail">View tablets or revoke access.</p>
            </div>
            <a href="/settings/keys" class="setting-action">Manage devices</a>
        </div>
    </section>

    <!-- Signed-out users have no storage or sync settings. -->
    {#if connection().mode === 'cloud' && userLabel}
        <section class="settings-section" aria-labelledby="storage-heading" data-testid="storage-section">
            <h2 id="storage-heading">Storage &amp; sync</h2>
            {#if syncLoad === 'ready' && usage?.sources}
                {@const { bytes, limit } = usage.sources}
                <div class="storage-usage" data-testid="storage-meters">
                    <div class="storage-label">
                        <h3 class="setting-label">PDFs &amp; books</h3>
                        <p class="setting-detail">
                            {formatSize(bytes)}{limit > 0 ? ` of ${formatSize(limit)} used` : ' used (no limit)'}
                        </p>
                    </div>
                    {#if limit > 0}
                        <progress aria-label="PDFs and books storage used" max={limit} value={Math.min(bytes, limit)}></progress>
                    {/if}
                    <p class="setting-detail">Weft may remove older files from the server to make room.</p>
                </div>
            {/if}
            <div class="setting-row sync-row">
                <div>
                    <h3 class="setting-label">Sync selection</h3>
                    <p class="setting-detail">Uncheck a notebook or folder to stop syncing it. Existing server copies stay.</p>
                    {#if syncLoad === 'ready' && availableSources && selectedPdfs.length}
                        <p class="setting-detail" data-testid="pdf-availability-summary">
                            {availablePdfs} of {selectedPdfs.length} selected PDFs available on the web
                        </p>
                    {/if}
                </div>
                {#if syncLoad !== 'error'}
                    <button class="setting-action" type="button"
                        disabled={syncLoad === 'loading' || exclusionsBusy} onclick={() => syncLoadAttempt++}>
                        {syncLoad === 'loading' ? 'Checking…' : 'Check again'}
                    </button>
                {/if}
            </div>
            {#snippet syncNode(items: typeof allDocs, depth: number)}
                {#each items as d (d.id)}
                    {@const source = sourceLabel(d)}
                    {@const exclusion = source ? exclusionLabel(d.id) : null}
                    <div
                        class="flex items-baseline gap-2 py-0.5"
                        style={`padding-left: ${depth * 18}px`}
                    >
                        {#if d.type === 'folder' && childrenOf.get(d.id)?.length}
                            <button
                                class="w-4 shrink-0 cursor-pointer text-left"
                                style="color: var(--gray-6); background: none; border: none; padding: 0"
                                onclick={() => toggleExpanded(d.id)}
                                data-testid={`sync-expand-${d.id}`}
                            >
                                {expanded.has(d.id) ? '▾' : '▸'}
                            </button>
                        {:else}
                            <span class="w-4 shrink-0"></span>
                        {/if}
                        <label class="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2">
                            <input
                                type="checkbox"
                                checked={!excluded.has(d.id)}
                                indeterminate={d.type === 'folder' && partiallyExcluded(d.id)}
                                disabled={exclusionsBusy}
                                onclick={(event) => void toggleExcluded(event, d.id)}
                                class="accent-[var(--blue)]"
                                data-testid={`sync-toggle-${d.id}`}
                            />
                            <span class="min-w-0 [overflow-wrap:anywhere]">
                                {d.type === 'folder' ? `${d.name}/` : d.name}
                            </span>
                            {#if source}
                                <span class="ml-auto flex flex-wrap justify-end gap-x-2 gap-y-0.5 text-[11px]" style="color: var(--gray-7)">
                                    <span data-testid={`residency-chip-${d.id}`}>{source}</span>
                                    {#if exclusion}
                                        <span data-testid={`source-exclusion-${d.id}`}>{exclusion}</span>
                                    {/if}
                                </span>
                            {/if}
                            {#if treeSize(d.id) > 0}
                                <span
                                    class="shrink-0 {source ? '' : 'ml-auto'}"
                                    style="color: var(--gray-6); font-size: 11px"
                                >
                                    {formatSize(treeSize(d.id))}
                                </span>
                            {/if}
                        </label>
                    </div>
                    {#if d.type === 'folder' && expanded.has(d.id) && childrenOf.get(d.id)?.length}
                        {@render syncNode(childrenOf.get(d.id)!, depth + 1)}
                    {/if}
                {/each}
            {/snippet}
            <div
                class="flex max-h-96 flex-col overflow-y-auto text-[13px]"
                style="color: var(--gray-b)"
            >
                {#if syncLoad === 'loading'}
                    <span role="status" style="color: var(--gray-6)">Loading notebooks…</span>
                {:else if syncLoad === 'error'}
                    <p role="alert" style="color: var(--red)">
                        Could not load your sync settings. Check your connection and try again.
                    </p>
                    <button class="wf-link mt-2 self-start cursor-pointer" onclick={() => syncLoadAttempt++}>
                        Retry
                    </button>
                {:else if allDocs.length === 0}
                    <span role="status" style="color: var(--gray-6)">No notebooks or folders to manage yet.</span>
                {:else}
                    {@render syncNode(childrenOf.get('') ?? [], 0)}
                {/if}
            </div>
            {#if syncLoad === 'ready' && allDocs.length > 0}
                <p class="setting-detail mt-2">
                    Availability reflects the last server check. EPUBs use converted previews. Sizes include edit history.
                </p>
            {/if}
            {#if exclusionSaveFailed}
                <p role="alert" class="mt-3 text-[13px]" style="color: var(--red)">
                    Could not confirm the sync change. Try again.
                </p>
            {/if}
            {#if reports.length > 0}
                <p class="mt-5 text-[13px]" style="color: var(--yellow)" data-testid="sync-reports">
                    {reports.length} sync issue{reports.length === 1 ? '' : 's'} reported by your
                    devices. Most recent: “{reports[0]!.tag}: {reports[0]!.message}”
                </p>
            {/if}
        </section>
    {/if}

    <section class="settings-section" aria-labelledby="developer-heading">
        <h2 id="developer-heading">Developer</h2>
        <div class="setting-row">
            <p class="setting-detail">Build apps that use your notes with the <a href={docsUrl()} class="wf-link">Weft API</a>.</p>
            <a href="/settings/keys" class="setting-action" data-testid="manage-keys">API keys</a>
        </div>
    </section>

    <section class="settings-section" aria-labelledby="server-heading">
        <h2 id="server-heading">Server</h2>
        <p class="setting-detail mt-2">Use Weft’s hosted service or connect to your own server.</p>

        <div class="mt-5 space-y-3">
            <label class="flex items-start gap-3">
                <input type="radio" bind:group={selfHost} value={false} class="mt-1 accent-[var(--blue)]" />
                <span class="text-[14px]" style="color: var(--gray-b)">Hosted weft cloud (default)</span>
            </label>
            <label class="flex items-start gap-3">
                <input type="radio" bind:group={selfHost} value={true} class="mt-1 accent-[var(--blue)]" />
                <span class="flex-1">
                    <span class="text-[14px]" style="color: var(--gray-b)">Self-hosted server</span>
                    {#if selfHost}
                        <input
                            type="url"
                            bind:value={serverUrl}
                            placeholder="https://your-weft-server.example"
                            class="mt-2 w-full border px-3 py-2 text-sm outline-none focus:border-[var(--blue)]"
                            style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b)"
                            data-testid="cloud-url"
                        />
                    {/if}
                </span>
            </label>
        </div>

        <button type="button" onclick={save} class="setting-action mt-5" data-testid="save-connection">
            {saved ? 'Saved, reloading…' : 'Save & reload'}
        </button>
    </section>
  </main>

  <SiteFooter />
</div>

<style>
    .settings {
        width: 100%;
        max-width: 45rem;
        margin-inline: auto;
        padding-top: clamp(1.25rem, 3vw, 2.625rem);
    }

    h1 {
        margin-bottom: 1.75rem;
        color: var(--gray-f);
        font-size: 2rem;
        line-height: 1.2;
    }

    h2 {
        color: var(--gray-e);
        font-size: 1.125rem;
        font-weight: 600;
        line-height: 1.4;
    }

    .settings-section + .settings-section {
        margin-top: 1.375rem;
        padding-top: 1.5rem;
        border-top: 1px solid var(--gray-2);
    }

    .settings-section :global(.setting-row) {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: center;
        gap: .5rem 1rem;
        padding-block: .75rem;
    }

    .settings-section :global(.setting-row + .setting-row),
    .storage-usage + .sync-row {
        border-top: 1px solid var(--gray-2);
    }

    .settings-section :global(.setting-label) {
        color: var(--gray-e);
        font-size: .875rem;
        font-weight: 500;
    }

    .settings-section :global(.setting-detail) {
        max-width: 66ch;
        color: var(--gray-9);
        font-size: .8125rem;
        line-height: 1.55;
    }

    .settings-section :global(.setting-label + .setting-detail) {
        margin-top: .2rem;
    }

    .settings-section :global(.setting-action) {
        justify-self: start;
        padding: .35rem .65rem;
        border: 1px solid var(--gray-3);
        border-radius: .3rem;
        background: var(--gray-1);
        color: var(--gray-e);
        font-size: .8125rem;
        line-height: 1.4;
        text-align: center;
        cursor: pointer;
    }

    .settings-section :global(.setting-action:hover:not(:disabled)) {
        border-color: var(--gray-5);
        background: var(--gray-2);
    }

    .settings-section :global(.setting-action:focus-visible) {
        outline: 2px solid var(--blue);
        outline-offset: 2px;
    }

    .settings-section :global(.setting-action:disabled) {
        opacity: .55;
        cursor: default;
    }

    .storage-usage {
        display: grid;
        gap: .5rem;
        padding-block: .75rem;
    }

    .storage-label {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        justify-content: space-between;
        gap: .15rem 1rem;
    }

    progress {
        width: 100%;
        height: .3125rem;
        appearance: none;
        border: 0;
        border-radius: 1rem;
        background: var(--gray-2);
        color: var(--blue);
    }

    progress::-webkit-progress-bar { border-radius: inherit; background: var(--gray-2); }
    progress::-webkit-progress-value { border-radius: inherit; background: var(--blue); }
    progress::-moz-progress-bar { border-radius: inherit; background: var(--blue); }

    @media (max-width: 28rem) {
        .settings-section :global(.setting-row:not(.compact-row)) {
            grid-template-columns: minmax(0, 1fr);
        }
    }

    @media (max-width: 22rem) {
        .settings-section :global(.compact-row) {
            grid-template-columns: minmax(0, 1fr);
        }
    }
</style>
